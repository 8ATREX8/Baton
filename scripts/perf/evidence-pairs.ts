// Run only with an explicit exact-model allowlist and --live. The default is a no-request preflight.
import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { promisify, parseArgs } from 'node:util'
import { setTimeout as pause } from 'node:timers/promises'
import { ConnectionRegistry } from '../../src/main/connections'
import { JobManager } from '../../src/main/jobManager'
import { SettingsStore } from '../../src/main/settings'
import { BatonDatabase } from '../../src/main/storage/database'
import { parseOctathlon } from '../../src/main/octathlon'
import { AvailabilityStore } from '../../src/main/core/quota'
import { classifyFailure } from '../../src/main/core/agents/failure'
import { createEvidenceRouter } from '../../src/main/core/evidenceRoute'
import { calls, providerOf } from '../../src/main/core/stats'
import { outcome } from '../../src/main/core/routingHistory'
import { billingKind } from '../../src/shared/billing'
import { permissionSupport } from '../../src/shared/permissionMode'
import { capabilityRoutes } from '../../src/shared/octathlonRouting'
import { fixtureCheckSource } from './evidence-fixture-check'
import type { JobInfo, ModelConnection, ModelRef, PlannedSubtask, TaskEvent } from '../../src/shared/types'

export const cases = {
  small:{
    difficulty:2,type:'simple_edit',files:{'clamp.cjs':'module.exports = (n, lo, hi) => n\n'},
    expected:{'clamp.cjs':"const fn=require('./clamp.cjs');eq(fn(-2,0,5),0);eq(fn(8,0,5),5);eq(fn(3,0,5),3)"},
    prompt:'只改 clamp.cjs，使导出的 clamp(n, lo, hi) 返回包含端点的区间内的数。一个 simple_edit / 难度 2 步骤；修改文件只有 clamp.cjs。'
  },
  multi:{
    difficulty:3,type:'feature',capability:'system',files:{
      'total.cjs':'module.exports = () => 0\n','labels.cjs':'module.exports = () => []\n'},
    expected:{'total.cjs':"const fn=require('./total.cjs');eq(fn([2,3,-1]),5);eq(fn([]),0)",
      'labels.cjs':"const fn=require('./labels.cjs');eq(fn([' a ',' ',' b ']),['a','b']);eq(fn([]),[])"},
    prompt:'只改 total.cjs、labels.cjs。total(numbers) 求非负数之和；labels(strings) 对每项 trim 后去空项，顺序不变。两个文件是两个彼此独立的 feature / 难度 3 / capability system 步骤。不要加依赖。'
  },
  cross:{
    difficulty:4,type:'refactor',capability:'system',files:{
      'normalize.cjs':'module.exports = s => ({text: s})\n',
      'render.cjs':"const normalize=require('./normalize.cjs');module.exports=s=>normalize(s).text\n"},
    expected:{'normalize.cjs':"const fn=require('./normalize.cjs');eq(fn(' a  b '),{text:'a b',words:['a','b']});eq(fn('  '),{text:'',words:[]})",
      'render.cjs':"const fn=require('./render.cjs');eq(fn(' a  b '),'2: a b');eq(fn('  '),'0: ')"},
    prompt:'只改 normalize.cjs 和 render.cjs。normalize 先白空格切词并返回 {text: 单空格拼接, words: 字符串数组}，空白返回空 text 和空数组；render 调用上述接口，返回「词数: 文本」（ASCII 冒号和一个空格，空白返回 "0: "）。拆成 normalize 与依赖它的 render 两个 refactor / 难度 4 / capability system 步骤。接口写进源码验收，不以口头交接为准。'
  }
} as const
type Name = keyof typeof cases
type Arm = 'A' | 'B'
const run = promisify(execFile)
const active = new Set(['queued','planning','running'])

function fixtureTask(name:Name):PlannedSubtask {
  const c=cases[name]
  return {key:name,title:name,prompt:c.prompt,acceptance:'node check.cjs',dependsOn:[],
    type:c.type,difficulty:c.difficulty,...('capability' in c && {capability:c.capability})}
}
function withTwoModels(registry:ConnectionRegistry, refs:ModelRef[]) {
  return refs.map((ref):ModelConnection => {
    const c=registry.get(ref.agent), option=registry.dispatchOptions()[ref.agent]?.find(o=>o.id===ref.model)
    if (!c || !option || !(c.protocol === 'codex-cli' || c.protocol === 'antigravity-cli') ||
        billingKind(c) !== 'subscription') throw new Error('仅允许明示选择且已加入派单池的订阅 CLI 模型')
    if (c.args?.length) throw new Error('此比较脚本不接收带附加 CLI 参数的连接')
    const m=c.models.find(o=>o.id===ref.model)
    if (!m || !option.reasoning) throw new Error('必须选定一个已启用的具体推理档')
    const {id,name,provider,protocol,executable,tierCount,canFallback}=c
    return {id,name,provider,protocol,executable,tierCount,canFallback,billing:'subscription',maxParallel:1,
      models:[{...m,dispatchable:true}],defaultReasoning:{[option.reasoning.model]:m.id}}
  })
}
const usageKeys = ['inputTokens','cacheReadTokens','outputTokens'] as const
function resultOf(job:JobInfo,name:Name,arm:Arm,pair:number,totalMs:number,hostPassed:boolean) {
  const tokens = new Map<string,{calls:number;noncached:number[];cache:number[];output:number[]}>()
  const phaseMs:Record<string,number> = {}
  let quota = Boolean(job.planQuota)
  for(const call of calls(job)) {
    quota ||= Boolean(call.quota)
    if (call.startedAt == null && call.usage == null) continue
    const provider=providerOf(job,call.ref), u=call.usage
    const row=tokens.get(provider) ?? {calls:0,noncached:[],cache:[],output:[]}
    row.calls++
    const [input,cache,output]=usageKeys.map(k=>u?.[k])
    if(input !== undefined && cache !== undefined && cache <= input) row.noncached.push(input-cache)
    if(cache !== undefined) row.cache.push(cache)
    if(output !== undefined) row.output.push(output)
    tokens.set(provider,row)
    if(call.finishedAt !== undefined && call.startedAt !== undefined && call.finishedAt >= call.startedAt)
      phaseMs[call.role]=(phaseMs[call.role] ?? 0)+call.finishedAt-call.startedAt
  }
  const report = (numbers:number[],n:number) => ({value:numbers.length===n ? numbers.reduce((a,b)=>a+b,0) : null,covered:numbers.length})
  const expected=Object.keys(cases[name].files)
  const passed=hostPassed && job.finalReview?.verdict==='pass'
  const firstPass=passed && job.subtasks.length===expected.length && job.subtasks.every(t=>t.attempts.length===1 && outcome(t.attempts[0])==='passed')
  const providerUsage=Object.fromEntries([...tokens].map(([provider,r])=>[provider,{calls:r.calls,noncached:report(r.noncached,r.calls),
    cache:report(r.cache,r.calls),output:report(r.output,r.calls)}]))
  return {name,arm,pair,totalMs,phaseMs,firstPass,passed,hostPassed,quota,status:job.status,finalVerdict:job.finalReview?.verdict,
    reason:job.failureCode ?? job.subtasks.find(t=>t.status==='failed')?.attempts.at(-1)?.failureCode ??
      (passed ? null : hostPassed ? 'final-review-'+(job.finalReview?.verdict ?? 'missing') : 'host-or-plan'),
    routes:{plan:job.planRef?.model,execute:job.subtasks.map(t=>t.attempts.map(a=>a.ref.model)),
      review:job.subtasks.flatMap(t=>t.attempts.flatMap(a=>a.reviews?.map(r=>r.ref.model) ?? [])),finalReview:job.finalReview?.ref.model},
    providerUsage,actualUsd:null}
}
type Result=ReturnType<typeof resultOf>

export async function main() {
  const {values}=parseArgs({options:{profile:{type:'string'},'oct-cache':{type:'string'},model:{type:'string',multiple:true},
    live:{type:'boolean'},pairs:{type:'string'}}})
  const pairs=Number(values.pairs ?? 2)
  if (!values.profile || !values['oct-cache'] || values.model?.length!==2 || !Number.isInteger(pairs) || pairs<1 || pairs>2)
    throw new Error('用法：tsx scripts/perf/evidence-pairs.ts --profile <dir> --oct-cache <file> --model <connection>=<exact option> --model … [--live] [--pairs 1–2]')
  const refs=values.model.map(s=>{
    const sep=s.indexOf('=')
    if(sep<1 || sep===s.length-1) throw new Error('Model format: connection=exact-option')
    return {agent:s.slice(0,sep),model:s.slice(sep+1)}
  })
  if (refs[0].agent===refs[1].agent) throw new Error('两条连接必须独立')
  const denied=async()=>{throw new Error('对照脚本不读取 API 凭证')}
  const source=new ConnectionRegistry(values.profile,denied)
  const limited=withTwoModels(source,refs)
  if (limited[0].provider===limited[1].provider) throw new Error('交叉样本需要不同的供应商')
  const cache=JSON.parse(readFileSync(values['oct-cache'],'utf8'))
  const snapshot=parseOctathlon(cache.data,cache.sha)
  // Bind the comparison once. The current user profile can change during the batch without changing either arm.
  const parent=resolve('.tmp-test')
  mkdirSync(parent,{recursive:true})
  const root=mkdtempSync(join(parent,'evidence-pairs-'))
  const setup=join(root,'preflight')
  mkdirSync(setup)
  const probeRegistry=new ConnectionRegistry(setup,denied)
  for (const c of probeRegistry.list()) probeRegistry.delete(c.id)
  for (const c of limited) probeRegistry.save(c)
  const probeCatalog=probeRegistry.dispatchOptions()
  const sampleSettings=new SettingsStore(setup,probeRegistry)
  const base=sampleSettings.strategy('balanced')
  const now=Date.now(), candidate=createEvidenceRouter(base,probeCatalog,snapshot,[],now)
  const read=(r:ModelRef)=>permissionSupport(probeCatalog[r.agent]?.find(m=>m.id===r.model)?.protocol,'plan').execution==='readonly'
  const plan=candidate.route({role:'planner'},{allowed:read})
  const diagnostics=[]
  for(const name of Object.keys(cases) as Name[]) {
    const t=fixtureTask(name), execution=candidate.route({role:'executor',task:t})
    const provider=(r:ModelRef)=>limited.find(c=>c.id===r.agent)!.provider
    const chosen=execution.ladder[0]
    const review=candidate.route({role:'reviewer',task:t,...(chosen && name==='cross' && {excludeProviders:new Set([provider(chosen)])})},
      {allowed:read})
    const seats=refs.filter(r=>candidate.route({role:'reviewer',task:t,excludeProviders:new Set(limited.map(c=>c.provider).filter(p=>p!==provider(r)))},
      {allowed:read}).ladder.some(found=>found.model===r.model&&found.agent===r.agent))
    diagnostics.push({name,plan:plan.reason,execute:execution.reason,review:review.reason,reviewSeats:seats.length})
  }
  console.log(JSON.stringify({profile:false,live:!!values.live,policy:candidate.version,snapshot:snapshot.sha,diagnostics}))
  if(!values.live) return
  if(diagnostics.some(d=>d.plan!=='ranked'||d.execute!=='ranked'||d.review!=='ranked'||d.reviewSeats!==2))
    throw new Error('存在不合格席位，未发送任何模型请求')
  const reportPath=join(root,'report.json')
  const results:Result[]=[]
  let stop:string|undefined
  const save=()=>{writeFileSync(reportPath+'.tmp',JSON.stringify({snapshot:snapshot.sha,policy:candidate.version,comparison:'dynamic-job-manager',results,stop},null,2));renameSync(reportPath+'.tmp',reportPath)}
  console.log('checkpoint '+reportPath);save()
  for(const name of Object.keys(cases) as Name[]) {
    const consecutive:Partial<Record<Arm,{reason:string|null;n:number}>>={}
    for(let pair=1;pair<=pairs;pair++) {
      for(const arm of pair%2 ? ['A','B'] as const : ['B','A'] as const) {
        const result=await execute(name,arm,pair)
        results.push(result)
        const past=consecutive[arm]
        consecutive[arm]={reason:result.reason,n:result.passed ? 0 : past?.reason===result.reason ? past.n+1 : 1}
        if(result.quota) stop='quota-or-rate-limit'
        else if(consecutive[arm].n>=2) stop='repeat-case-failure'
        save()
        console.log(JSON.stringify(result))
        if(stop) return
      }
    }
  }

  async function execute(name:Name,arm:Arm,pair:number) {
    const fixture=cases[name], dir=join(root,name+'-'+pair+'-'+arm), project=join(dir,'repo'), state=join(dir,'state')
    mkdirSync(project,{recursive:true});mkdirSync(state)
    const git=(...args:string[])=>run('git',args,{cwd:project,windowsHide:true})
    await git('init','-q','-b','main')
    await git('config','user.name','Baton Trial')
    await git('config','user.email','baton@local.invalid')
    for(const [path,text] of Object.entries(fixture.files)) writeFileSync(join(project,path),text)
    writeFileSync(join(project,'check.cjs'),fixtureCheckSource(fixture.files,fixture.expected))
    await git('add','.');await git('commit','-qm','Pinned synthetic fixture')
    const registry=new ConnectionRegistry(state,denied)
    for(const c of registry.list()) registry.delete(c.id)
    for(const c of limited) registry.save(c)
    const settings=new SettingsStore(state,registry)
    settings.save({...settings.get(),activeStrategyId:'balanced',avoidClaudeOverage:true,reviewMode:'cross',finalReview:true,
      maxParallel:1,repos:{[project]:{checkCommand:'node check.cjs',linkNodeModules:false,injectProjectRules:false}}})
    const db=new BatonDatabase(state)
    let manager:JobManager|undefined,id:string|undefined,quota=false
    const limits=new AvailabilityStore(state,()=>settings.get(),()=>0,undefined,Date.now,()=>registry.quotaConnections(),undefined,db)
    function event(row:TaskEvent) {
      const e=row.event
      const failure=e.kind==='error' ? classifyFailure(e.message).kind : undefined
      if(e.kind==='limit' && e.status==='rejected' || failure==='quota' || failure==='rate-limit') {
        quota=true
        setImmediate(()=>{if(manager&&id&&active.has(manager.list().find(j=>j.id===id)!.status)) manager.cancel(id)})
      }
    }
    manager=new JobManager(state,settings,event,()=>{},limits,registry,
      arm==='A' ? async (s,agents)=>capabilityRoutes(s,registry.dispatchOptions(),snapshot,agents&&new Set(agents)) : undefined,
      undefined,db,undefined,false,undefined,
      arm==='B' ? (strategy,catalog,history,at)=>createEvidenceRouter(strategy,catalog,snapshot,history,at) : undefined)
    const started=Date.now(), deadline=started+7*60_000
    console.log('start '+name+' '+arm+' #'+pair)
    try {
      const job=await manager.run({repoPath:project,mode:'auto',permissionMode:'auto',strategyId:'balanced',deadlineAt:deadline,
        prompt:fixture.prompt+' 不要改现有 check.cjs。宿主在子任务后做部分检查，在全单后做完整检查。'})
      id=job.id
      if(quota) manager.cancel(id)
      let current=job
      while(active.has(current.status) && Date.now()<=deadline) {
        await pause(200)
        current=manager.list().find(j=>j.id===id)!
      }
      if(active.has(current.status)) {
        manager.cancel(id)
        for(let i=0;i<50&&active.has(current.status);i++){
          await pause(200)
          current=manager.list().find(j=>j.id===id)!
        }
        if(active.has(current.status)) throw new Error('超时任务未能完全退出，停止批次')
      }
      let hostPassed=false
      if(current.status==='review' && current.subtasks.length===Object.keys(fixture.files).length &&
          current.subtasks.every(t=>t.status==='passed') && current.worktreePath) {
        try {
          const {stdout}=await run('git',['diff','--name-only','refs/heads/main','HEAD'],
            {cwd:current.worktreePath,windowsHide:true})
          const paths=stdout.trim().split(/\r?\n/).sort()
          if(paths.join()!==Object.keys(fixture.files).sort().join()) throw new Error('Unexpected paths')
          await run(process.execPath,['check.cjs','--full'],{cwd:current.worktreePath,windowsHide:true,timeout:15_000})
          hostPassed=true
        } catch { hostPassed=false }
      }
      const summary=resultOf(current,name,arm,pair,Date.now()-started,hostPassed)
      return {...summary,quota:summary.quota||quota}
    } finally {limits.dispose();manager.flushStorage();db.close()}
  }
}

void main().catch(e=>{console.error(e instanceof Error ? e.message : e);process.exitCode=1})
