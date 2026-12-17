// Shared setup for the jobManager integration tests: scheduler tests with fake models (real git worktrees, no
// real CLI calls). The tests are split across jobManager.*.integration.test.ts so Vitest can run them in
// parallel; each file imports this kit first, so the agent mock below is registered before anything else loads.
import { execFile } from 'node:child_process'
import { accessSync, constants, cpSync, mkdirSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, afterEach, beforeAll, beforeEach, expect, onTestFinished, vi } from 'vitest'
import { JobStore } from './jobs/store'
import { assertJobInvariants } from './jobs/state'
import type { AgentEvent, JobInfo, ModelRef, Plan, Review, Usage } from '../shared/types'
import { LegacyAvailabilityStore as AvailabilityStore } from './__fixtures__/legacyStorage'
import { ConnectionRegistry } from './connections'
import type { AgentRunOptions, StructuredRunOptions } from './core/agents'
import { FINAL_REVIEW_SCHEMA, OPINION_SCHEMA, PLAN_SCHEMA, REVIEW_SCHEMA, SYNTHESIS_SCHEMA } from './core/router'
import { BatonDatabase } from './storage/database'
import officialFixture from './__fixtures__/octathlon-d41b2897.json'
import { parseOctathlon } from './octathlon'
import { capabilityRoutes } from '../shared/octathlon'
import type { ApprovalKind } from '../shared/permissionMode'

// Each attempt runs ~15 real git commands (worktree add/commit/diff/merge/remove); slow on Windows.
vi.setConfig({ testTimeout: 60_000 })

export const exec = promisify(execFile)

/** Observe successful checkpoints on either backend. Ignore redundant saves and ordering between independent tasks. */
export function traceCheckpoints() {
  const rows = new Map<string, string[]>()
  function record(key: string, value: string) {
    const history = rows.get(key) ?? []
    if (history.at(-1) !== value) history.push(value)
    rows.set(key, history)
  }
  const save = JobStore.prototype.save
  const observer = vi.spyOn(JobStore.prototype,'save').mockImplementation(function(this: JobStore, job, related) {
    save.call(this, job, related)
    for (const row of job ? [job, ...related ?? []] : this.jobs.values()) {
      assertJobInvariants(row)
      record('job', row.status)
      for (const task of row.subtasks) {
        record(task.key, task.status)
        for (const a of task.attempts) record(task.key + '/' + a.n, [a.phase, a.result].filter(Boolean).join(':'))
      }
    }
  })
  onTestFinished(() => observer.mockRestore())
  return () => Object.fromEntries([...rows].sort(([a],[b]) => a.localeCompare(b)).map(([key, values]) => [key, values.join(' → ')]))
}
export type Reply = { ok: boolean; value?: unknown; error?: string; failure?: import('./core/agents/failure').ModelFailure; usage?: Usage }
export const sonnet: ModelRef = { agent: 'claude', model: 'sonnet' }
export const astra: ModelRef = { agent: 'codex', model: 'gpt-6.2-astra@max' }
export const opinion = { recommendation: '用 node:test', reasoning: 'README.md 所列示例使用 Node', confidence: 4 }
export const synthesis = { decision: '沿用 node:test', agreement: '零依赖', dissent: '快照能力', nextSteps: ['增加边界用例'] }

// ---- fake agents: behaviour is scripted per test through `script` ----
export const script = {
  plan: null as Plan | null,
  /** decide what an executor does; return false to make the run fail */
  exec: (_cwd: string, _model: string, _prompt: string): boolean | Promise<boolean> => true,
  executions: [] as Pick<AgentRunOptions,'prompt'|'systemPrompt'|'compactWriteDone'|'fastCliExit'>[],
  execEvent: (_model: string, _prompt: string): AgentEvent | undefined => undefined,
  /** reviewer verdict for a given attempt cwd */
  review: (_cwd: string, _prompt: string): Review => ({ pass: true, feedback: '' }),
  calls: [] as string[],
  reads: [] as StructuredRunOptions[],
  answer: async (_call: StructuredRunOptions): Promise<Reply | undefined> => undefined
}

vi.mock('./core/agents', async (orig) => {
  const real = await orig<typeof import('./core/agents')>()
  return {
    ...real,
    runAgent: async (o: AgentRunOptions) => {
      script.calls.push(`exec:${o.model}`)
      script.executions.push({prompt:o.prompt,systemPrompt:o.systemPrompt,compactWriteDone:o.compactWriteDone,fastCliExit:o.fastCliExit})
      const ok = await script.exec(o.cwd, o.model ?? '', o.prompt)
      const event = script.execEvent(o.model ?? '', o.prompt)
      if (event) o.onEvent(event)
      o.onEvent({ kind: 'done', ok })
      return { ok, usage: { inputTokens: 10, outputTokens: 1 } }
    },
    runStructured: async (o: StructuredRunOptions) => {
      script.reads.push(o)
      const override = await script.answer(o)
      if (override) return override
      let value: unknown
      if (o.schema === PLAN_SCHEMA) { value = script.plan; script.calls.push('plan') }
      else if (o.schema === REVIEW_SCHEMA) { value = script.review(o.cwd, o.prompt); script.calls.push('review') }
      else if (o.schema === FINAL_REVIEW_SCHEMA) value = { verdict: 'pass', summary: '可合并', issues: [] }
      else if (o.schema === OPINION_SCHEMA) value = opinion
      else if (o.schema === SYNTHESIS_SCHEMA) value = synthesis
      else throw new Error('Unexpected schema')
      o.onEvent({ kind: 'done', ok: true })
      return { ok: true, value, usage: { inputTokens: 5 } }
    }
  }
})

export const { LegacyJobManager: JobManager } = await import('./__fixtures__/legacyStorage')
export const { SettingsStore } = await import('./settings')

export let dir: string
export let repo: string
export let jobs: import('./jobManager').JobManager
export let settings: InstanceType<typeof SettingsStore>
export let availability: AvailabilityStore | undefined
export let db: BatonDatabase | undefined
export const backends = ['JSON','SQLite'] as const
export type Backend = typeof backends[number]

export function reopenManager(backend: Backend, data = join(dir,'data'), registry?: ConnectionRegistry) {
  jobs.flushStorage()
  db?.close()
  db = backend === 'SQLite' ? new BatonDatabase(data) : undefined
  jobs = new JobManager(data,settings,()=>{},()=>{},undefined,registry,undefined,undefined,db)
}

/** Real production admission with isolated SQLite and controlled CLI adapters. */
export async function captainFixture(single = false) {
  const data=join(dir,'data')
  const registry = new ConnectionRegistry(data,{isEncryptionAvailable:()=>false,encryptString:()=>Buffer.alloc(0),decryptString:()=>''})
  for (const connection of registry.list()) registry.delete(connection.id)
  const worker={agent:'codex',model:'worker'}, critic={agent:'claude',model:'critic'}
  registry.save({id:worker.agent,name:'worker',provider:'openai',protocol:'codex-cli',tierCount:1,models:[
    {id:worker.model,label:'Worker',level:'single',note:'  界面开发  ',enabled:true,dispatchable:true},
    {id:'disabled',label:'Hidden',level:'single',enabled:true,dispatchable:false}
  ]})
  if (!single) registry.save({id:critic.agent,name:'critic',provider:'anthropic',protocol:'claude-cli',tierCount:1,models:[
    {id:critic.model,label:'Critic',level:'single',enabled:true,dispatchable:true}
  ]})
  settings=new SettingsStore(data,registry)
  settings.save({...settings.get(),captainRef:worker,dispatchSoul:'先查所需工具，再按特长分工。',reviewMode:'cross',finalReview:true,
    repos:{[repo]:{checkCommand:'node -e "process.exit(0)"',linkNodeModules:false}}})
  const {JobManager:ProductionManager}=await import('./jobManager')
  db=new BatonDatabase(data)
  jobs=new ProductionManager(data,settings,()=>{},()=>{},undefined,registry,undefined,undefined,db)
  const {CAPTAIN_PLAN_SCHEMA,OUTCOME_REVIEW_SCHEMA}=await import('./core/router')
  const {schemaValue}=await import('./core/agents/protocol')
  script.answer=async request=>{
    if(request.schema===CAPTAIN_PLAN_SCHEMA) {
      if(!schemaValue(script.plan,CAPTAIN_PLAN_SCHEMA)) throw Error('Invalid test captain plan')
      return {ok:true,value:script.plan}
    }
    if(request.schema===OUTCOME_REVIEW_SCHEMA) {
      const specs = JSON.parse(request.prompt).outcomes as {key:string}[]
      const value = {pass:true,feedback:'',blockedByEnvironment:false,followUps:[],
        outcomes:specs.map(({key})=>({key,status:'passed',evidence:'核实测试差异 '+key,protocols:['cli']}))}
      if(!schemaValue(value,OUTCOME_REVIEW_SCHEMA)) throw Error('Invalid test outcome vote')
      return {ok:true,value}
    }
  }
  function restart() {
    jobs.flushStorage()
    db!.close()
    db=new BatonDatabase(data)
    jobs=new ProductionManager(data,settings,()=>{},()=>{},undefined,registry,undefined,undefined,db)
  }
  return {worker,critic,registry,restart}
}

const longPaths = process.platform === 'win32' ? ['-c', 'core.longpaths=true'] : []
export const git = (cwd: string, ...args: string[]) =>
  exec('git', [...longPaths, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd }).then((r) => r.stdout)

function selectIntegrationTmp(): string {
  const local = resolve('.tmp-test')
  // Inside deep Windows worktrees (e.g. AppData\Roaming\baton\worktrees\...\...-final-check), nested Git worktree
  // $GIT_DIR paths exceed Windows' 260-char MAX_PATH. Prefer a short OS temp root when writable.
  if (process.platform === 'win32' && local.length > 80) {
    const shortRoot = join(tmpdir(), 'bt')
    try {
      mkdirSync(shortRoot, { recursive: true })
      accessSync(shortRoot, constants.W_OK)
      return shortRoot
    } catch { /* Fall back to local .tmp-test inside restricted sandboxes. */ }
  }
  return local
}

export const tmp = selectIntegrationTmp()
export let repoTemplate: string
beforeAll(async () => {
  mkdirSync(tmp, { recursive: true })
  repoTemplate = await mkdtemp(join(tmp, 'tpl-'))
  await git(repoTemplate, 'init', '-q', '-b', 'main', '--template=')
  writeFileSync(join(repoTemplate, 'README.md'), '# demo\n')
  await git(repoTemplate, 'add', '-A')
  await git(repoTemplate, 'commit', '-q', '-m', 'init')
})

afterAll(async () => {
  if (repoTemplate) await rm(repoTemplate, { recursive: true, force: true, maxRetries: 5 })
})

beforeEach(async () => {
  dir = await mkdtemp(join(tmp, 'j-'))
  repo = join(dir, 'repo')
  cpSync(repoTemplate, repo, { recursive: true })
  const data = join(dir, 'data')
  mkdirSync(data)
  settings = new SettingsStore(data)
  // Existing integration suites cover the full AI subtask-review workflow; reviewMode:'off' is tested explicitly.
  settings.save({ ...settings.get(), reviewMode: 'cross' })
  jobs = new JobManager(data, settings, () => {}, () => {})
  script.calls = []
  script.executions = []
  script.reads = []
  script.answer = async () => undefined
  script.execEvent = () => undefined
  script.exec = (cwd, _model, prompt) => {
    const key = /write (\w+)\.txt/.exec(prompt)![1]
    writeFileSync(join(cwd, key + '.txt'), key)
    return true
  }
  script.review = () => ({ pass: true, feedback: '' })
})

afterEach(async () => {
  availability?.dispose()
  availability = undefined
  if (db) { jobs.flushStorage(); db.close(); db = undefined }
  await rm(dir, { recursive: true, force: true, maxRetries: 5 })
})

export async function settle(id: string): Promise<JobInfo> {
  const deadline = Date.now() + 55_000
  while (Date.now() < deadline) {
    const j = jobs.list().find((x) => x.id === id)!
    if (!['queued', 'planning', 'running'].includes(j.status)) return j
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error('job did not settle')
}

export const sub = (key: string, dependsOn: string[] = [], difficulty: 1 | 2 | 3 | 4 | 5 = 2) => ({
  key,
  title: key,
  prompt: `write ${key}.txt`,
  type: 'feature' as const,
  difficulty,
  acceptance: `${key}.txt exists`,
  dependsOn
})

export const inspect = (key: string, dependsOn: string[] = []) => ({
  ...sub(key, dependsOn), type: 'inspect' as const, prompt: '调查 ' + key, acceptance: '给出实测值或说明未覆盖范围'
})

export const permissionTask = '把 README.md 的甲改成乙并运行宿主检查'

export async function preparePermissionTask() {
  writeFileSync(join(repo,'README.md'),'甲\n')
  writeFileSync(join(repo,'host-check.cjs'), [
    "const fs = require('node:fs')",
    "require('node:assert/strict').equal(fs.readFileSync('README.md','utf8').trim(), '乙')",
    'fs.appendFileSync(' + JSON.stringify(join(dir,'host-runs.txt')) + ', "1")'
  ].join('\n'))
  await git(repo,'add','.')
  await git(repo,'commit','-qm','permission task baseline')
  settings.save({...settings.get(), repos:{[repo]:{checkCommand:'node host-check.cjs',linkNodeModules:false}}})
  script.plan = {summary:permissionTask,subtasks:[{...sub('edit'),prompt:permissionTask}]}
  script.exec = cwd => { writeFileSync(join(cwd,'README.md'),'乙\n'); return true }
  script.answer = async o => o.prompt.includes('现在只读拟定改动清单') ?
    {ok:true,value:{summary:'修改 README',files:[{path:'README.md',change:'甲改乙'}],checks:['node host-check.cjs']}} : undefined
}

export async function pendingPermission(kind: ApprovalKind) {
  await vi.waitFor(() => expect(jobs.approvals.list().map(a=>a.kind)).toEqual([kind]),{timeout:15_000})
  return jobs.approvals.list()[0]
}

export const callsFor = (schema: object) => script.reads.filter(c => c.schema === schema)
export function rendezvous() {
  let release!: () => void
  const ready = new Promise<void>(resolve => { release = resolve })
  return { release, ready }
}
export const ask = (participants = [astra, sonnet]) =>
  jobs.run({ repoPath: repo, prompt: '测试框架怎么选？', mode: 'consensus', leader: astra, participants })

export const auto = (leader?: ModelRef) => jobs.run({ repoPath: repo, prompt: '实现功能', mode: 'auto', leader })

export const systemScores = [
  {model:'gpt-6.2-sol', level:'mid', system:78.6, total:74.3, costCny:23.8},
  {model:'gpt-6.2-astra', level:'high', system:75.8, total:84, costCny:38},
  {model:'gpt-6-luna', level:'low', system:26, total:22.2, costCny:1.4}
] as const

/** Reproduce the three published xhigh measurements used by the system task from the November 19 snapshot. */
export function systemRetryFixture(separateAstraConnection = false) {
  const data = join(dir,'data')
  const registry = new ConnectionRegistry(data,{isEncryptionAvailable:()=>false,encryptString:()=>Buffer.alloc(0),decryptString:()=>''})
  registry.delete('claude')
  const refs = systemScores.map(({model,level}) => ({
    agent:separateAstraConnection && level === 'high' ? 'astra-quota' : 'codex',model:model+'@xhigh'
  }))
  for (const id of new Set(refs.map(r=>r.agent))) {
    const models = systemScores.flatMap(({model,level},i) => refs[i].agent === id ?
      [{id:refs[i].model,label:model,level,enabled:true,reasoning:{model,effort:'xhigh'}}] : [])
    registry.save({id,name:id,provider:'openai',protocol:'codex-cli',tierCount:3,models})
  }
  const snapshot = parseOctathlon(officialFixture.data,officialFixture.sha)
  snapshot.rows = systemScores.map(({model,system,total,costCny}) => ({
    id:model.replaceAll('.','-'),model,label:model,provider:'OpenAI',agent:'Codex',effort:'xhigh',total,categories:{system},
    costCny,costTasks:snapshot.suiteTasks,costBasis:'subscription',provisional:false,zeroReasons:[]
  }))
  settings = new SettingsStore(data,registry)
  settings.save({...settings.get(),activeStrategyId:separateAstraConnection ? 'balanced' : 'connection-codex',finalReview:false,reviewMode:'cross'})
  availability = new AvailabilityStore(data,()=>settings.get(),now=>jobs.todayAnthropicCost(now),undefined,Date.now,()=>registry.quotaConnections())
  const restart = () => { jobs = new JobManager(data,settings,()=>{},()=>{},availability,registry,
    async strategy=>capabilityRoutes(strategy,registry.options(),snapshot)) }
  restart()
  script.plan = {summary:'system',subtasks:[{...sub('system',[],3),capability:'system'}]}
  return {refs,restart,registry}
}

export function enableProtection() {
  const data = join(dir, 'data')
  availability = new AvailabilityStore(data, () => settings.get(), now => jobs.todayAnthropicCost(now))
  jobs = new JobManager(data, settings, () => {}, () => {}, availability)
  return availability
}

export async function readyToMerge(key: string) {
  script.plan = { summary: key, subtasks: [sub(key)] }
  const job = await settle((await auto()).id)
  expect(job.status).toBe('review')
  return job
}

/** Test files cannot assign imported bindings; they replace the shared instances through these setters. */
export const testState = {
  set jobs(value: InstanceType<typeof JobManager>) { jobs = value },
  set settings(value: InstanceType<typeof SettingsStore>) { settings = value },
  set availability(value: AvailabilityStore | undefined) { availability = value }
}
