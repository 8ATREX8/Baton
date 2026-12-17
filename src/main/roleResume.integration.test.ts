import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import type { JobInfo, ModelConnection } from '../shared/types'
import { ConnectionRegistry } from './connections'
import { LegacyJobManager as JobManager } from './__fixtures__/legacyStorage'
import { AttachmentStore } from './attachments'
import { AvailabilityStore } from './core/quota'
import { SettingsStore } from './settings'

const crypt={isEncryptionAvailable:()=>false,encryptString:()=>Buffer.alloc(0),decryptString:()=>''}
const git=(cwd:string,...args:string[])=>execFileSync('git',['-c','user.name=Test','-c','user.email=test@localhost',...args],{cwd,windowsHide:true}).toString().trim()
const selected=(id:string,effort:string,level:'mid'|'high'='mid')=>({id:id+'@'+effort,label:id+' '+effort,reasoning:{model:id,effort},enabled:true,level})
const isWindowsCi = process.platform === 'win32' && process.env.GITHUB_ACTIONS === 'true'
const waitTimeout = isWindowsCi ? 45_000 : 15_000
const testTimeout = isWindowsCi ? 90_000 : 40_000
const poll=async (mgr:JobManager,id:string,status:string)=>vi.waitFor(()=>expect(mgr.list().find(j=>j.id===id)?.status).toBe(status),{timeout:waitTimeout})

async function cleanupFixture(server: ReturnType<typeof createServer>, dir: string) {
  await new Promise<void>(resolve => {
    server.close(() => resolve())
    server.closeAllConnections()
  })
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}

async function fixture() {
  const dir=mkdtempSync(join(tmpdir(),'baton-role-wire-')),repo=join(dir,'repo')
  mkdirSync(repo)
  git(repo,'init','-q','-b','main')
  writeFileSync(join(repo,'base'),'base')
  git(repo,'add','base');git(repo,'commit','-qm','base')
  const calls:{path:string;model:string;effort:string;role:string}[]=[]
  const server=createServer(async(req,res)=>{
    const pieces=[]
    for await (const chunk of req) pieces.push(chunk)
    const body=JSON.parse(Buffer.concat(pieces).toString())
    const schema=body.response_format?.json_schema?.schema
    const role=schema?.properties?.subtasks?'plan':schema?'review':'execute'
    calls.push({path:req.url!,model:body.model,effort:body.reasoning_effort,role})
    const steps=[{key:'edit',title:'edit',steps:'open draft',rejectWhen:'text missing',protocols:['openai-api'],sharedPaths:[],requiresHostCheck:false}]
    const verdict={pass:true,feedback:'ok',blockedByEnvironment:false,...(schema?.properties?.outcomes && {
      followUps:[],outcomes:[{key:'edit',status:'passed',evidence:'opened draft',protocols:['openai-api']}]})}
    const content=role==='plan' ? JSON.stringify({summary:'edit',subtasks:[{key:'edit',title:'edit',prompt:'edit',acceptance:'edit',capability:'general',outcomes:steps,difficulty:3,type:'feature',dependsOn:[]}]}) :
      role==='review'? JSON.stringify(verdict) : 'finished'
    res.setHeader('content-type','application/json')
    res.end(JSON.stringify({choices:[{message:{content}}],usage:{prompt_tokens:1,completion_tokens:1}}))
  })
  await new Promise<void>(ok=>server.listen(0,'127.0.0.1',ok))
  const address=server.address()
  if (!address || typeof address==='string') throw Error('Missing port')
  const registry=new ConnectionRegistry(dir,crypt), settings=new SettingsStore(dir,registry)
  const conn:ModelConnection={id:'third',name:'Third',provider:'vendor',protocol:'openai-api',baseUrl:'http://127.0.0.1:'+address.port+'/third',tierCount:3,models:[selected('nova','high')]}
  for (const c of registry.list()) registry.save({...c,models:c.models.map(m=>({...m,enabled:false}))})
  registry.save(conn)
  settings.save({...settings.get(),finalReview:false,repos:{[repo]:{linkNodeModules:false,checkCommand:''}}})
  const open=(reloaded=new ConnectionRegistry(dir,crypt))=>new JobManager(dir,new SettingsStore(dir,reloaded),()=>{},()=>{},undefined,reloaded)
  const cleanup=()=>cleanupFixture(server,dir)
  return {dir,repo,calls,conn,registry,settings,open,cleanup}
}

it.each(['current-pool','fixed','unknown'] as const)('reopens only the unfinished executor under the saved %s authorization',async policy=>{
  const f=await fixture()
  try {
    f.registry.save({...f.conn,models:[selected('nova','high','high')]})
    const fixed={...f.settings.strategy('connection-third'),id:'custom-fixed',name:'Fixed',replacementPolicy:'fixed' as const}
    if (policy==='fixed') f.settings.saveStrategy(fixed)
    const first=f.open()
    const j=await first.run({repoPath:f.repo,prompt:'edit',mode:'auto',strategyId:policy==='fixed'?fixed.id:'connection-third'})
    await poll(first,j.id,'failed')

    expect(f.calls.filter(c=>c.role==='execute')).toEqual([{path:'/third/chat/completions',role:'execute',model:'nova',effort:'high'}])
    const file=join(f.dir,'jobs.json'),[saved]=JSON.parse(readFileSync(file,'utf8')) as JobInfo[]
    expect(saved.roleAuthorization?.policy).toBe(policy==='fixed'?'fixed':'current-pool')
    if (policy==='unknown') delete saved.roleAuthorization
    // An interrupted turn has a real retained candidate with review feedback.
    const task=saved.subtasks[0], draft=task.attempts.at(-1)!
    const parent=git(saved.worktreePath,'rev-parse','HEAD')
    writeFileSync(join(saved.worktreePath,'draft.txt'),'retained')
    git(saved.worktreePath,'add','draft.txt');git(saved.worktreePath,'commit','-qm','draft')
    const revision=git(saved.worktreePath,'rev-parse','HEAD')
    git(saved.worktreePath,'update-ref','refs/baton/drafts/'+task.id+'/'+draft.n,revision)
    git(saved.worktreePath,'reset','--hard',parent)
    Object.assign(draft,{phase:'rejected',result:'failed',cause:'quality',failureCode:'review-rejected',pinned:true,
      baseRevision:parent,candidateRevision:revision,feedback:'Repair the retained text',reviews:[]})
    writeFileSync(file,JSON.stringify([saved]))
    f.registry.save({...f.conn,models:[{...selected('nova','high','high'),enabled:false},selected('beta','high','high'),{...selected('unticked','high'),enabled:false}]})
    if (policy==='fixed') f.settings.saveStrategy({...f.settings.strategy('connection-third'),id:fixed.id,name:'Fixed',replacementPolicy:'fixed'})
    const reopen=f.open(),retry=()=>reopen.run({retrySubtask:{jobId:j.id,subtaskId:task.id}})
    f.calls.length=0
    if (policy==='current-pool') {
      await retry()
      await vi.waitFor(()=>expect(['review','failed']).toContain(reopen.list()[0].status),{timeout:waitTimeout})
      const result=reopen.list()[0]
      expect(result.status,JSON.stringify([result.error,result.subtasks[0].stopReason,result.subtasks[0].attempts.map(a=>[a.ref,a.feedback]),f.calls])).toBe('review')
      expect(f.calls.filter(c=>c.role==='execute')).toEqual([{path:'/third/chat/completions',role:'execute',model:'beta',effort:'high'}])
      expect(f.calls.filter(c=>c.role==='plan')).toEqual([])
      expect(git(saved.worktreePath,'show','HEAD:draft.txt')).toBe('retained')
    } else {
      await expect(retry()).rejects.toThrow('重新选择')
      expect(f.calls).toEqual([])
      expect(git(saved.repoPath,'show',revision+':draft.txt')).toBe('retained')
      expect(reopen.list()[0].subtasks[0].attempts.at(-1)?.feedback).toBe('Repair the retained text')
      const choice=reopen.getSubtaskFallbacks(j.id,task.id).reselect?.choices.find(c=>c.target.identity.modelId==='beta')
      expect(choice?.description).toContain('仅本子任务')
      await reopen.run({retrySubtask:{jobId:j.id,subtaskId:task.id,reselect:choice!}})
      await vi.waitFor(()=>expect(f.calls.filter(c=>c.role==='execute')).toHaveLength(1),{timeout:waitTimeout})
      await vi.waitFor(()=>expect(['review','failed']).toContain(reopen.list()[0].status),{timeout:waitTimeout})
    }
  }finally{await f.cleanup()}
},testTimeout)

it('dispatches only enabled wire identities on first attempt and after failure',async()=>{
  const f=await fixture()
  try {
    f.registry.save({...f.conn,models:[{...selected('unchecked','high'),enabled:false},selected('nova','low'),
      {...selected('missing','medium'),source:'catalog',unlisted:true},selected('beta','high','high')]})
    const manager=f.open(), job=await manager.run({repoPath:f.repo,prompt:'edit',mode:'auto',strategyId:'connection-third'})
    await poll(manager,job.id,'failed')
    expect(f.calls.filter(c=>c.role==='execute')).toEqual([
      {path:'/third/chat/completions',role:'execute',model:'nova',effort:'low'},
      {path:'/third/chat/completions',role:'execute',model:'beta',effort:'high'}])
  }finally{await f.cleanup()}
},testTimeout)

it.each(['replace','no replacement','revoked before send','new commit','veto'] as const)('reopens persisted dual review: %s',async scenario=>{
  const f=await fixture()
  try {
    const auditor={...f.conn,id:'first',name:'First',provider:'independent',baseUrl:f.conn.baseUrl!.replace('/third','/first'),
      models:[selected('judge','high','high')]}
    f.registry.save(auditor)
    f.registry.save({...f.conn,models:[selected('nova','high','high')]})
    const first=f.open(), job=await first.run({repoPath:f.repo,prompt:'edit',mode:'auto',strategyId:'connection-third'})
    await poll(first,job.id,'failed')
    const file=join(f.dir,'jobs.json'),[saved]=JSON.parse(readFileSync(file,'utf8')) as JobInfo[]
    const task=saved.subtasks[0],attempt=task.attempts[0],head=saved.worktreePath
    const original={agent:'third',model:'nova@high'},signed={agent:'first',model:'judge@high'}
    const parent=git(head,'rev-parse','HEAD')
    writeFileSync(join(head,'draft.txt'),'candidate')
    if (scenario==='new commit') writeFileSync(join(head,'check.cjs'),[
      "const fs=require('fs'), cp=require('child_process')",
      "if (!fs.existsSync('host-update')) {fs.writeFileSync('host-update','changed');",
      "cp.execFileSync('git',['add','host-update']);cp.execFileSync('git',['-c','user.name=Fixture','-c','user.email=test@localhost','commit','-qm','host change'])}"
    ].join('\n'))
    git(head,'add','.');git(head,'commit','-qm','review draft')
    const sha=git(head,'rev-parse','HEAD')
    git(head,'update-ref','refs/baton/drafts/'+task.id+'/'+attempt.n,sha)
    git(head,'reset','--hard',parent)
    const vote={ref:signed,pass:scenario!=='veto',feedback:scenario==='veto'?'verified defect':'verified candidate',usage:{inputTokens:7}}
    const interrupted={ref:original,pass:false,error:'quota',feedback:'',usage:{inputTokens:2}}
    saved.reviewMode='dual'
    task.difficulty=5
    Object.assign(attempt,{pinned:true,phase:'reviewing',candidateRevision:sha,baseRevision:parent,result:'failed',
      failureCode:'review-call-failed',reviewers:[signed,original],reviews:[vote,interrupted],reviewUsage:{inputTokens:9},
      checkCommand:scenario==='new commit'?'node check.cjs':''})
    writeFileSync(file,JSON.stringify([saved]))
    const available=scenario!=='no replacement' && scenario!=='veto'
    f.registry.save({...f.conn,models:[{...selected('nova','high','high'),enabled:false},{...selected('beta','high','high'),enabled:available}]})
    const reopened=f.open(f.registry)
    const retry=()=>reopened.run({retrySubtask:{jobId:saved.id,subtaskId:task.id}})
    f.calls.length=0
    if (scenario==='revoked before send') {
      let started!:()=>void, release!:()=>void
      const loading=new Promise<void>(resolve=>{started=resolve}), gate=new Promise<void>(resolve=>{release=resolve})
      const spy=vi.spyOn(AttachmentStore.prototype,'readAll').mockImplementationOnce(async()=>{
        started();await gate;return undefined
      })
      try {
        await retry()
        await loading
        f.registry.save({...f.conn,models:[]})
        release()
        await poll(reopened,saved.id,'failed')
        expect(f.calls).toEqual([])
        const savedVote=reopened.list()[0].subtasks[0].attempts[0]
        expect(savedVote.reviews?.[0]).toEqual(vote)
        expect(savedVote.candidateRevision).toBe(sha)
      } finally {release();spy.mockRestore()}
    } else if (scenario==='no replacement') {
      await expect(retry()).rejects.toThrow('候补验收员')
      expect(f.calls).toEqual([])
      expect(reopened.list()[0].subtasks[0].attempts[0].reviews).toEqual([vote,interrupted])
      expect(git(f.repo,'show',sha+':draft.txt')).toBe('candidate')
    } else {
      await retry()
      await poll(reopened,saved.id,scenario==='veto'?'failed':'review')
      const result=reopened.list()[0].subtasks[0].attempts[0]
      const votes=f.calls.filter(c=>c.role==='review')
      if (scenario==='veto') {
        expect(votes).toHaveLength(0)
        expect(result.failureCode).toBe('review-rejected')
      } else {
        expect(votes.filter(c=>c.path==='/third/chat/completions')).toEqual([{path:'/third/chat/completions',role:'review',model:'beta',effort:'high'}])
        expect(votes.filter(c=>c.path==='/first/chat/completions')).toHaveLength(scenario==='new commit'?1:0)
        expect(f.calls.filter(c=>c.role==='execute')).toEqual([])
        if (scenario==='new commit') {
          expect(result.candidateRevision).not.toBe(sha)
          expect(result.reviewHistory).toContainEqual(expect.objectContaining({revision:sha,reviews:[vote,interrupted]}))
          expect(result.reviews).toHaveLength(2)
          expect(result.checkedRevision).toBe(result.candidateRevision)
        } else {
          expect(result.reviews?.slice(0,2)).toEqual([vote,interrupted])
          expect(result.reviewUsage?.inputTokens).toBe(10)
        }
      }
    }
  }finally{await f.cleanup()}
},testTimeout)

it('auto-fails over a quota-blocked subscription reviewer to another cross-provider subscription, and lets users manually swap to any enabled model otherwise', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'baton-review-failover-')), repo = join(dir, 'repo')
  mkdirSync(repo)
  git(repo, 'init', '-q', '-b', 'main')
  writeFileSync(join(repo, 'base'), 'base')
  git(repo, 'add', 'base'); git(repo, 'commit', '-qm', 'base')
  const calls: { path: string; model: string; role: string }[] = []
  const quotaPaths = new Set<string>(['/claude/chat/completions'])
  const errorPaths = new Set<string>()
  const server = createServer(async (req, res) => {
    const pieces = []
    for await (const chunk of req) pieces.push(chunk)
    const body = JSON.parse(Buffer.concat(pieces).toString())
    const schema = body.response_format?.json_schema?.schema
    const role = schema?.properties?.subtasks ? 'plan' : schema ? 'review' : 'execute'
    calls.push({ path: req.url!, model: body.model, role })
    if (role === 'review' && quotaPaths.has(req.url!)) {
      res.statusCode = 429
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ error: { message: 'insufficient_quota: subscription limit reached' } }))
      return
    }
    if (role === 'review' && errorPaths.has(req.url!)) {
      res.statusCode = 502
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ error: { message: 'temporary upstream error' } }))
      return
    }
    const steps = [{ key: 'edit', title: 'edit', steps: 'open draft', rejectWhen: 'text missing', protocols: ['openai-api'], sharedPaths: [], requiresHostCheck: false }]
    const verdict = {
      pass: true, feedback: 'ok', blockedByEnvironment: false,
      ...(schema?.properties?.outcomes && { followUps: [], outcomes: [{ key: 'edit', status: 'passed', evidence: 'opened draft', protocols: ['openai-api'] }] })
    }
    const content = role === 'plan'
      ? JSON.stringify({ summary: 'edit', subtasks: [{ key: 'edit', title: 'edit', prompt: 'edit', acceptance: 'edit', capability: 'general', outcomes: steps, difficulty: 4, type: 'feature', dependsOn: [] }] })
      : role === 'review' ? JSON.stringify(verdict) : 'finished'
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ choices: [{ message: { content } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }))
  })
  await new Promise<void>(ok => server.listen(0, '127.0.0.1', ok))
  const address = server.address()
  if (!address || typeof address === 'string') throw Error('Missing port')
  const base = 'http://127.0.0.1:' + address.port
  const registry = new ConnectionRegistry(dir, crypt)
  for (const c of registry.list()) registry.save({ ...c, models: c.models.map(m => ({ ...m, enabled: false })) })
  registry.save({
    id: 'codex-sub', name: 'Codex', provider: 'openai', protocol: 'openai-api', billing: 'subscription', baseUrl: base + '/codex', tierCount: 3,
    models: [selected('sol', 'high', 'mid'), selected('astra', 'high', 'high')]
  })
  registry.save({
    id: 'claude-sub', name: 'Claude', provider: 'anthropic', protocol: 'openai-api', billing: 'subscription', baseUrl: base + '/claude', tierCount: 3,
    models: [selected('sonnet', 'high', 'mid')]
  })
  registry.save({
    id: 'agy-sub', name: 'Antigravity', provider: 'google', protocol: 'openai-api', billing: 'subscription', baseUrl: base + '/agy', tierCount: 3,
    models: [selected('neon', 'high', 'mid'), selected('flash', 'low', 'mid')]
  })
  registry.save({
    id: 'paid-api', name: 'Paid', provider: 'paid', protocol: 'openai-api', billing: 'api', baseUrl: base + '/paid', tierCount: 3,
    prices: { judge: { input: 2, output: 8 } },
    models: [selected('judge', 'high', 'mid')]
  })
  const settings = new SettingsStore(dir, registry)
  settings.save({ ...settings.get(), finalReview: false, reviewMode: 'cross', repos: { [repo]: { linkNodeModules: false, checkCommand: '' } } })
  const stores: AvailabilityStore[] = []
  const newAvail = () => {
    const availDir = join(dir, 'avail-' + stores.length)
    mkdirSync(availDir, { recursive: true })
    const store = new AvailabilityStore(availDir, () => settings.get(), () => 0, () => {}, Date.now, () => registry.list())
    stores.push(store)
    return store
  }
  const mgr = new JobManager(dir, settings, () => {}, () => {}, newAvail(), registry)

  const seedReviewAttempt = (saved: JobInfo, reviewer: { agent: string; model: string }) => {
    const task = saved.subtasks[0], attempt = task.attempts[0], head = saved.worktreePath
    const parent = git(head, 'rev-parse', 'HEAD')
    writeFileSync(join(head, 'draft.txt'), 'candidate-' + saved.id)
    git(head, 'add', '.'); git(head, 'commit', '-qm', 'candidate')
    const sha = git(head, 'rev-parse', 'HEAD')
    git(head, 'update-ref', 'refs/baton/drafts/' + task.id + '/' + attempt.n, sha)
    git(head, 'reset', '--hard', parent)
    Object.assign(attempt, {
      pinned: true, phase: 'reviewing', candidateRevision: sha, baseRevision: parent, result: 'failed',
      failureCode: 'review-call-failed', reviewers: [reviewer], reviewerOrigins: [reviewer],
      reviews: [{ ref: reviewer, pass: false, feedback: '', error: 'interrupted' }]
    })
    return { task, sha }
  }

  try {
    // 1) Runtime tiered auto-failover: Claude hits 429 during review -> automatically switches to Antigravity in the same wave.
    const j1 = await mgr.run({ repoPath: repo, prompt: 'edit', mode: 'auto', strategyId: 'connection-codex-sub' })
    await poll(mgr, j1.id, 'failed')
    const file = join(dir, 'jobs.json')
    const saved1 = (JSON.parse(readFileSync(file, 'utf8')) as JobInfo[]).find(j => j.id === j1.id)!
    const { task: t1 } = seedReviewAttempt(saved1, { agent: 'claude-sub', model: 'sonnet@high' })
    writeFileSync(file, JSON.stringify([saved1]))

    const mgr1 = new JobManager(dir, settings, () => {}, () => {}, newAvail(), registry)
    calls.length = 0
    await mgr1.run({ retrySubtask: { jobId: j1.id, subtaskId: t1.id } })
    await poll(mgr1, j1.id, 'review')
    expect(calls.filter(c => c.role === 'execute')).toEqual([])
    expect(calls.filter(c => c.role === 'review').map(c => [c.path, c.model])).toEqual([
      ['/claude/chat/completions', 'sonnet'],
      ['/agy/chat/completions', 'neon']
    ])

    // 2) Both Claude and Antigravity hit 429 -> does NOT silently degrade to Codex or paid API; manual reselect lists all enabled models.
    quotaPaths.add('/agy/chat/completions')
    const saved2 = (JSON.parse(readFileSync(file, 'utf8')) as JobInfo[])[0]
    const task2 = saved2.subtasks[0], attempt2 = task2.attempts[0]
    saved2.status = 'failed'; task2.status = 'failed'
    const sha2 = git(saved2.worktreePath, 'rev-parse', 'HEAD')
    git(saved2.worktreePath, 'update-ref', 'refs/baton/drafts/' + task2.id + '/' + attempt2.n, sha2)
    git(saved2.worktreePath, 'reset', '--hard', attempt2.baseRevision!)
    Object.assign(attempt2, {
      pinned: true, phase: 'reviewing', candidateRevision: sha2, result: 'failed', failureCode: 'review-call-failed',
      reviewers: [{ agent: 'claude-sub', model: 'sonnet@high' }], reviewerOrigins: [{ agent: 'claude-sub', model: 'sonnet@high' }],
      reviews: [{ ref: { agent: 'claude-sub', model: 'sonnet@high' }, pass: false, feedback: '', error: 'interrupted' }]
    })
    delete attempt2.reviewerOverrides
    writeFileSync(file, JSON.stringify([saved2]))

    const mgr2 = new JobManager(dir, settings, () => {}, () => {}, newAvail(), registry)
    calls.length = 0
    await mgr2.run({ retrySubtask: { jobId: saved2.id, subtaskId: task2.id } })
    await poll(mgr2, saved2.id, 'failed')
    expect(calls.filter(c => c.role === 'review').map(c => c.path)).toEqual(['/claude/chat/completions', '/agy/chat/completions'])

    const fb = mgr2.getSubtaskFallbacks(saved2.id, task2.id)
    expect(fb.reselect?.optional).toBeUndefined()
    // Includes paid API and ALL enabled Codex models (both sol and non-default astra).
    expect(fb.reselect?.choices.map(c => c.target.identity.connection + ':' + c.target.identity.optionId)).toEqual([
      'paid-api:judge@high', 'codex-sub:sol@high', 'codex-sub:astra@high'
    ])
    const pickAstra = fb.reselect!.choices.find(c => c.target.identity.optionId === 'astra@high')!
    calls.length = 0
    await mgr2.run({ retrySubtask: { jobId: saved2.id, subtaskId: task2.id, reselect: pickAstra } })
    await poll(mgr2, saved2.id, 'review')
    expect(calls.filter(c => c.role === 'execute')).toEqual([])
    expect(calls.filter(c => c.role === 'review')).toEqual([{ path: '/codex/chat/completions', model: 'astra', role: 'review' }])

    // 3) Non-quota review error still exposes optional swap entry so the user can switch reviewer manually.
    quotaPaths.clear()
    errorPaths.add('/claude/chat/completions')
    const saved3 = (JSON.parse(readFileSync(file, 'utf8')) as JobInfo[])[0]
    const task3 = saved3.subtasks[0], attempt3 = task3.attempts[0]
    saved3.status = 'failed'; task3.status = 'failed'
    git(saved3.worktreePath, 'update-ref', 'refs/baton/drafts/' + task3.id + '/' + attempt3.n, sha2)
    git(saved3.worktreePath, 'reset', '--hard', attempt3.baseRevision!)
    Object.assign(attempt3, {
      pinned: true, phase: 'reviewing', candidateRevision: sha2, result: 'failed', failureCode: 'review-call-failed',
      reviewers: [{ agent: 'claude-sub', model: 'sonnet@high' }], reviewerOrigins: [{ agent: 'claude-sub', model: 'sonnet@high' }],
      reviews: [{ ref: { agent: 'claude-sub', model: 'sonnet@high' }, pass: false, feedback: '', error: 'upstream 502' }]
    })
    delete attempt3.reviewerOverrides
    writeFileSync(file, JSON.stringify([saved3]))

    const mgr3 = new JobManager(dir, settings, () => {}, () => {}, newAvail(), registry)
    const fb3 = mgr3.getSubtaskFallbacks(saved3.id, task3.id)
    expect(fb3.reselect?.optional).toBe(true)
    const pickFlash = fb3.reselect!.choices.find(c => c.target.identity.optionId === 'flash@low')!
    calls.length = 0
    await mgr3.run({ retrySubtask: { jobId: saved3.id, subtaskId: task3.id, reselect: pickFlash } })
    await poll(mgr3, saved3.id, 'review')
    expect(calls.filter(c => c.role === 'execute')).toEqual([])
    expect(calls.filter(c => c.role === 'review')).toEqual([{ path: '/agy/chat/completions', model: 'flash', role: 'review' }])
  } finally {
    for (const store of stores) store.dispose()
    await cleanupFixture(server, dir)
  }
}, testTimeout)
