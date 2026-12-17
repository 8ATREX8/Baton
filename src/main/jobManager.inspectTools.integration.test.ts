import { callsFor, dir, git, inspect, jobs, reopenManager, repo, script, settings, SettingsStore, settle, testState } from './jobManager.integration.kit'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { ConnectionRegistry } from './connections'
import { FINDINGS_SCHEMA, PLAN_SCHEMA, REPORT_SCHEMA } from './core/router'
import type { ModelConnection, PlannedSubtask } from '../shared/types'

const localSource = 'src/main/jobs/dispatch.ts'
const upstreamSource = 'src/plugin.ts'
const remoteUrl = 'https://github.com/example/OMO'

// Both repositories and all calls are synthetic. Only the capable stub may consult the upstream repository.
async function replay(policy: 'allowed' | 'missing' | 'review-only', layout: 'split' | 'combined' = 'split') {
  mkdirSync(join(repo,'src/main/jobs'),{recursive:true})
  writeFileSync(join(repo,localSource),'export const batonEvidence = "local-dispatch-17"\n')
  await git(repo,'add',localSource)
  await git(repo,'commit','-qm','Baton source fixture')
  const upstream = join(dir,'upstream-omo')
  mkdirSync(join(upstream,'src'),{recursive:true})
  await git(upstream,'init','-q','-b','main')
  writeFileSync(join(upstream,upstreamSource),'export const omoEvidence = "external-hook-42"\n')
  await git(upstream,'add',upstreamSource)
  await git(upstream,'commit','-qm','OMO upstream fixture')

  const data = join(dir,'data')
  const registry = new ConnectionRegistry(data,{isEncryptionAvailable:()=>true,encryptString:s=>Buffer.from(s),decryptString:b=>b.toString()})
  function connect(id: string, protocol: ModelConnection['protocol']) {
    const model = id + '-model'
    registry.save({id,name:id,provider:id,protocol,tierCount:1,canFallback:true,
      ...(protocol === 'openai-api' && {baseUrl:'https://example.invalid/v1'}),
      models:[{id:model,label:model,enabled:true,level:'single'}]},protocol === 'openai-api' ? 'fixture' : undefined)
    return {agent:id,model}
  }
  registry.delete('codex')
  registry.delete('claude')
  const local = connect('workspace','openai-api')
  const external = policy === 'missing' ? undefined : connect('external','codex-cli')
  // In the third case the only network-capable connection belongs solely to the planner and synthesis roles.
  const leader = policy === 'review-only' ? external! : local
  const ladder = policy === 'allowed' ? [local,external!] : [local]
  testState.settings = new SettingsStore(data,registry)
  settings.saveStrategy({id:'custom-tool-check',name:'investigation',description:'',planner:leader,reviewer:leader,
    ladders:{easy:ladder,medium:ladder,hard:ladder,design:ladder}})
  settings.save({...settings.get(),activeStrategyId:'custom-tool-check',finalReview:false})
  reopenManager('SQLite',data,registry)
  const workspaceTask: PlannedSubtask = {...inspect('baton'),prompt:'读取本地 Baton 的 '+localSource,requiredTools:['workspace-read']}
  const upstreamTask: PlannedSubtask = {...inspect('omo'),prompt:'读取远端 OMO 仓库 '+remoteUrl+' 的 '+upstreamSource,requiredTools:['external-read']}
  const planned: PlannedSubtask[] = layout === 'split' ? [workspaceTask,upstreamTask] : [
    {...inspect('compare'),prompt:workspaceTask.prompt+'，并'+upstreamTask.prompt,requiredTools:['workspace-read','external-read']}
  ]
  script.plan = {summary:'分别核对本地源码和远端实现',subtasks:planned}
  script.answer = async o => {
    if (o.schema === REPORT_SCHEMA) return {ok:true,value:{answer:'已汇总本轮可读的源码。'}}
    if (o.schema !== FINDINGS_SCHEMA) return
    const remote = o.prompt.includes('远端 OMO')
    if (remote && o.agent !== external?.agent) {
      return {ok:true,value:{findings:'',limitations:'fixture: transport can only read its Git worktree',evidence:[]}}
    }
    const evidence: {source:string; observation:string}[] = []
    if (o.prompt.includes(localSource)) evidence.push({source:localSource,observation:readFileSync(join(o.cwd,localSource),'utf8').trim()})
    if (remote) evidence.push({source:remoteUrl+'/blob/main/'+upstreamSource,observation:(await git(upstream,'show','main:'+upstreamSource)).trim()})
    return {ok:true,value:{findings:evidence.map(item=>item.observation).join('\n'),limitations:'',evidence}}
  }
  const prompt = '对比本地 Baton 派单实现与远端 OMO 仓库 '+remoteUrl+'，分别列出证据。'
  const job = await settle((await jobs.run({mode:'auto',repoPath:repo,prompt})).id)
  const findings = callsFor(FINDINGS_SCHEMA)
  return {job,leader,localCalls:findings.filter(c=>!c.prompt.includes('远端 OMO')),remoteCalls:findings.filter(c=>c.prompt.includes('远端 OMO'))}
}

it.each(['allowed','missing','review-only'] as const)('routes a mixed Baton and remote OMO investigation inside its authorized executor pool (%s)', async policy => {
  const {job,leader,localCalls,remoteCalls} = await replay(policy)
  expect(localCalls.map(c=>[c.agent,c.model])).toEqual([['workspace','workspace-model']])
  expect(localCalls[0].requiredInspectTools ?? []).not.toContain('external-read')
  expect(job.subtasks.find(t=>t.key==='baton')).toMatchObject({status:'passed',findings:expect.stringContaining('local-dispatch-17')})
  expect(callsFor(PLAN_SCHEMA).map(c=>c.agent)).toEqual([leader.agent])
  const remote = job.subtasks.find(t=>t.key==='omo')!
  if (policy === 'allowed') {
    expect(remoteCalls.map(c=>[c.agent,c.model])).toEqual([['external','external-model']])
    expect(remoteCalls[0].requiredInspectTools).toContain('external-read')
    expect(remote).toMatchObject({status:'passed',findings:expect.stringContaining('external-hook-42')})
    expect(job.status).toBe('answered')
  } else {
    expect(remoteCalls.map(c=>[c.agent,c.model])).toEqual([])
    expect(remote.status).toBe('failed')
    expect(remote.stopReason).toMatch(/外部资料读取/)
    expect(callsFor(REPORT_SCHEMA)[0].prompt).toContain(remote.stopReason)
    expect(job.status).toBe('failed')
  }
  expect(callsFor(REPORT_SCHEMA).map(c=>c.agent)).toEqual([leader.agent])
})

it('sends one combined investigation with both read tools to one eligible executor', async () => {
  const {job,localCalls,remoteCalls} = await replay('allowed','combined')
  expect(localCalls).toHaveLength(0)
  expect(remoteCalls.map(c=>[c.agent,c.model])).toEqual([['external','external-model']])
  expect(remoteCalls[0].requiredInspectTools).toEqual(['workspace-read','external-read'])
  expect(job.status).toBe('answered')
  expect(job.subtasks).toHaveLength(1)
  expect(job.subtasks[0].findings).toContain('local-dispatch-17')
  expect(job.subtasks[0].findings).toContain('external-hook-42')
})
