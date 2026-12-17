import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import type { JobInfo, ModelConnection, SubtaskInfo } from '../../shared/types'
import { ConnectionRegistry } from '../connections'
import { SettingsStore } from '../settings'
import { JobModels } from './models'
import { JobStore } from './store'
import { captureRoles, replacementChoices, roleChoice } from './roleAuthorization'

it('checks role, identity, connection, reasoning, dispatch rank, billing and recovery deadline independently',()=>{
  const dir=mkdtempSync(join(tmpdir(),'role-limits-'))
  const store=new JobStore(dir,()=>{},()=>{})
  try {
    const registry=new ConnectionRegistry(dir,{isEncryptionAvailable:()=>false,encryptString:()=>Buffer.alloc(0),decryptString:()=>''})
    const settings=new SettingsStore(dir,registry),models=new JobModels(settings,store,undefined,registry)
    const old={agent:'third',model:'nova@high'}
    const base:ModelConnection={id:'third',name:'Third',provider:'vendor',protocol:'openai-api',baseUrl:'http://127.0.0.1',tierCount:3,
      prices:{nova:{input:2,output:4}},models:[{id:'nova@high',label:'Nova high',level:'mid',enabled:true,reasoning:{model:'nova',effort:'high'}}]}
    registry.save(base)
    const strategy=settings.strategy('connection-third')
    const job:JobInfo={id:'j',title:'j',prompt:'j',mode:'auto',status:'failed',repoPath:dir,worktreePath:dir,branch:'j',baseBranch:'main',
      createdAt:1,subtasks:[],strategy,roleAuthorization:captureRoles(models,strategy)}
    const task:SubtaskInfo={id:'t',key:'t',title:'t',prompt:'t',type:'feature',acceptance:'t',difficulty:3,dependsOn:[],ladder:[old],attempts:[],status:'failed'}
    const choose=()=>roleChoice(models,settings,job,task,old,'executor',true)
    const beta:ModelConnection={...base,prices:{beta:{input:2,output:4}},models:[{id:'beta@high',label:'Beta high',level:'mid',enabled:true,reasoning:{model:'beta',effort:'high'}}]}
    registry.save(beta)
    expect(choose().ref).toEqual({agent:'third',model:'beta@high'})
    for (const c of [
      {...beta,billing:'subscription' as const}, {...beta,prices:{beta:{input:2,output:9}}}, {...beta,prices:undefined},
      {...beta,models:beta.models.map(m=>({...m,level:'high' as const}))},
      {...beta,models:beta.models.map(m=>({...m,reasoning:{model:'beta',effort:'low'}}))},
      {...beta,models:[{id:'nova@high',label:'new unrelated model',level:'mid' as const,enabled:true}]}
    ]) {
      registry.save(c)
      expect(choose().ref).toBeUndefined()
    }
    registry.save({...beta,id:'another',name:'Other'})
    registry.save({...base,models:base.models.map(m=>({...m,enabled:false}))})
    expect(choose().ref).toBeUndefined()
    registry.save(base)
    const until=Date.now()+60_000
    vi.spyOn(models,'unavailability').mockImplementation(()=> '限额')
    Object.defineProperty(models,'availability',{value:{availabilitySnapshot:()=>()=>({until})}})
    expect(choose().reason).toContain('等待')
    job.deadlineAt=Date.now()+100
    expect(choose().reason).toContain('重新选择')
    delete job.roleAuthorization
    expect(choose().ref).toBeUndefined()
  } finally { store.close();vi.restoreAllMocks();rmSync(dir,{recursive:true,force:true}) }
})

it('auto-replaces a quota-blocked subscription reviewer only with a cross-provider subscription reviewer, and exposes all enabled models for manual reviewer reselection', () => {
  const dir = mkdtempSync(join(tmpdir(), 'role-reviewer-'))
  const store = new JobStore(dir, () => {}, () => {})
  try {
    const registry = new ConnectionRegistry(dir, { isEncryptionAvailable: () => false, encryptString: () => Buffer.alloc(0), decryptString: () => '' })
    for (const c of registry.list()) registry.save({ ...c, models: c.models.map(m => ({ ...m, enabled: false })) })
    registry.save({
      id: 'codex-sub', name: 'Codex', provider: 'openai', protocol: 'openai-api', billing: 'subscription', baseUrl: 'http://127.0.0.1/codex', tierCount: 3,
      models: [
        { id: 'sol@high', label: 'GPT-6.1 Sol · 高推理', level: 'mid', enabled: true, reasoning: { model: 'sol', effort: 'high' } },
        { id: 'astra@xhigh', label: 'GPT-6.2 Astra · 极高推理', level: 'high', enabled: true, reasoning: { model: 'astra', effort: 'xhigh' } }
      ]
    })
    registry.save({
      id: 'claude-sub', name: 'Claude', provider: 'anthropic', protocol: 'openai-api', billing: 'subscription', baseUrl: 'http://127.0.0.1/claude', tierCount: 3,
      models: [
        { id: 'sonnet', label: 'Claude Sonnet', level: 'mid', enabled: true }
      ]
    })
    registry.save({
      id: 'agy-sub', name: 'Antigravity', provider: 'google', protocol: 'openai-api', billing: 'subscription', baseUrl: 'http://127.0.0.1/agy', tierCount: 3,
      models: [
        { id: 'neon@high', label: 'Gemini 4 Neon · 高推理', level: 'mid', enabled: true, reasoning: { model: 'neon', effort: 'high' } },
        { id: 'flash@mid', label: 'Gemini 4 Flash · 中推理', level: 'low', enabled: true, reasoning: { model: 'flash', effort: 'medium' } }
      ]
    })
    registry.save({
      id: 'paid-vendor', name: 'Paid API', provider: 'paid', protocol: 'openai-api', billing: 'api', baseUrl: 'http://127.0.0.1/paid', tierCount: 3,
      prices: { judge: { input: 3, output: 15 } },
      models: [
        { id: 'judge', label: 'Judge API', level: 'mid', enabled: true }
      ]
    })

    const settings = new SettingsStore(dir, registry)
    const models = new JobModels(settings, store, undefined, registry)
    const strategy = settings.strategy('connection-codex-sub')
    const executor = { agent: 'codex-sub', model: 'astra@xhigh' }
    const claudeRef = { agent: 'claude-sub', model: 'sonnet' }
    const agyPoolRef = { agent: 'agy-sub', model: 'neon@high' }
    const job: JobInfo = {
      id: 'j', title: 'j', prompt: 'j', mode: 'auto', status: 'failed', repoPath: dir, worktreePath: dir, branch: 'j', baseBranch: 'main',
      createdAt: 1, subtasks: [], strategy, reviewMode: 'cross', roleAuthorization: captureRoles(models, strategy)
    }
    const task: SubtaskInfo = {
      id: 't', key: 't', title: 't', prompt: 't', type: 'feature', acceptance: 't', difficulty: 4, dependsOn: [],
      ladder: [executor], status: 'failed',
      attempts: [{ n: 1, ref: executor, startedAt: 1, phase: 'reviewing', candidateRevision: 'sha-1', reviewers: [claudeRef], reviewerOrigins: [claudeRef] }]
    }

    const until = Date.now() + 3_600_000
    const claudeBlocked = (agent: string) => agent === 'claude-sub' ? { agent, state: 'overage' as const, reason: '付费额度中', until } : undefined

    // Tiered auto-failover: Claude quota exhausted while Antigravity subscription is available -> switches to Antigravity automatically.
    const auto = roleChoice(models, settings, job, task, claudeRef, 'reviewer', true, undefined, () => true, claudeBlocked, executor)
    expect(auto).toEqual({ ref: agyPoolRef, autoReplaced: true })

    // When both Claude and Antigravity are blocked, only same-provider Codex and paid API remain: never auto-switches.
    const bothBlocked = (agent: string) => ['claude-sub', 'agy-sub'].includes(agent) ? { agent, state: 'overage' as const, reason: '限额', until } : undefined
    const paused = roleChoice(models, settings, job, task, claudeRef, 'reviewer', true, undefined, () => true, bothBlocked, executor)
    expect(paused.ref).toBeUndefined()
    expect(paused.waitUntil).toBe(until)
    expect(paused.reason).toContain('恢复')

    // Manual reviewer replacement under connection-codex-sub opens ALL enabled available models across connections, grouped cleanly.
    const allChoices = replacementChoices(models, settings, job, task.attempts[0], claudeRef, 'reviewer', 0, claudeBlocked)
    expect(allChoices.map(c => [c.group, c.target.identity.connection, c.target.identity.optionId])).toEqual([
      ['跨厂商推荐', 'agy-sub', 'neon@high'],
      ['跨厂商推荐', 'paid-vendor', 'judge'],
      ['跨厂商可用模型', 'agy-sub', 'flash@mid'],
      ['同厂商模型（同厂审查）', 'codex-sub', 'sol@high'],
      ['同厂商模型（同厂审查）', 'codex-sub', 'astra@xhigh']
    ])
    expect(allChoices.find(c => c.target.identity.connection === 'paid-vendor')?.label).toContain('计费变更')
    expect(allChoices.find(c => c.target.identity.connection === 'codex-sub')?.label).toContain('同厂审查')

    // Optional swap excludes the currently resolved seat so only genuine alternatives appear.
    const swapChoices = replacementChoices(models, settings, job, task.attempts[0], claudeRef, 'reviewer', 0, claudeBlocked, agyPoolRef)
    expect(swapChoices.some(c => c.target.identity.connection === 'agy-sub' && c.target.identity.optionId === 'neon@high')).toBe(false)
    expect(swapChoices.some(c => c.target.identity.connection === 'agy-sub' && c.target.identity.optionId === 'flash@mid')).toBe(true)

    // Executor manual replacement still honors connection-codex-sub connection lock.
    const execChoices = replacementChoices(models, settings, job, task.attempts[0], executor, 'executor', 0, claudeBlocked)
    expect(execChoices.every(c => c.target.identity.connection === 'codex-sub')).toBe(true)
  } finally { store.close(); vi.restoreAllMocks(); rmSync(dir, { recursive: true, force: true }) }
})
