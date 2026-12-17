// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { BatonApi, FolderCheck, JobInfo, ModelConnection, Settings, TaskEvent } from '../../../shared/types'
import { useJobs } from './useJobs'
import { jobSummary, type JobDelta } from '../../../shared/jobSync'
import { useEvents } from './useEvents'
import JobView from '../JobView'
import { useFolderCheck, useProject } from './useProject'
import { useConfiguration } from './useConfiguration'
import { useNavigation } from './useNavigation'

const cleanups: (() => Promise<void>)[] = []
beforeEach(() => {
  localStorage.clear()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})
afterEach(async () => {
  for (const close of cleanups.splice(0)) await close()
  vi.unstubAllGlobals()
})

async function mount<T>(read: () => T) {
  const node = document.body.appendChild(document.createElement('div'))
  const root = createRoot(node)
  let current: { value:T } | undefined
  function Probe() { current = { value:read() }; return null }
  const render = () => act(async () => { root.render(<Probe/>) })
  await render()
  let closed = false
  async function close() {
    if (closed) return
    closed = true
    await act(async () => { root.unmount() })
    node.remove()
  }
  cleanups.push(close)
  return { render, close, value() { if (!current) throw new Error('Hook did not render'); return current.value } }
}

function deferred<T>() {
  let resolve: (v: T) => void = () => { throw new Error('Missing promise resolver') }
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}
const job: JobInfo = { id:'j', title:'one', prompt:'one', mode:'auto', status:'running', repoPath:'project',
  createdAt:2, branch:'j', baseBranch:'main', worktreePath:'tree', subtasks:[] }

it('keeps newer IPC updates while loading history, groups visible turns and unsubscribes once', async () => {
  const pending = deferred<JobInfo[]>()
  const off = vi.fn()
  const api = { listJobs:() => pending.promise, onJobUpdate:vi.fn((_cb: (j: JobInfo) => void) => off) }
  const mounted = await mount(() => useJobs(job.id, api))
  const update = api.onJobUpdate.mock.calls[0][0]
  await act(async () => {
    update({ ...job, status:'review' })
    pending.resolve([job, { ...job, id:'old', conversationId:job.id, createdAt:1, status:'answered' },
      { ...job, id:'deleted', status:'discarded', deletedAt:1 }])
  })
  expect(mounted.value().current?.status).toBe('review')
  expect(mounted.value().currentChat?.map(j => j.id)).toEqual(['old', 'j'])
  expect(mounted.value().working).toBe(0)
  await act(async () => { mounted.value().addStarted(job) })
  expect(mounted.value().jobs).toHaveLength(3)
  expect(mounted.value().current?.status).toBe('review')
  await mounted.close()
  expect(off).toHaveBeenCalledOnce()
})

it('keeps identical same-millisecond events distinct, ignores the old stream and releases each subscription', async () => {
  const histories = [deferred<TaskEvent[]>(), deferred<TaskEvent[]>(), deferred<TaskEvent[]>()]
  let next = 0, id = 'a'
  const off = vi.fn()
  const api = { getEvents:() => histories[next++].promise, onTaskEvent:vi.fn((_cb:(e: TaskEvent) => void) => off) }
  const mounted = await mount(() => useEvents(id, api))
  const e: TaskEvent = { taskId:'a', ts:1, event:{kind:'text',text:'same'}, sequence:0 }
  const first = api.onTaskEvent.mock.calls[0][0]
  await act(async () => { first(e); first({...e, sequence:1}); histories[0].resolve([e]) })
  expect(mounted.value().map(row => row.sequence)).toEqual([0,1])
  id = 'b'; await mounted.render()
  expect(mounted.value()).toEqual([])
  id = 'c'; await mounted.render()
  await act(async () => {
    first(e)
    histories[1].resolve([{ ...e, taskId:'b' }])
    histories[2].resolve([])
  })
  expect(mounted.value()).toEqual([])
  await mounted.close()
  expect(off).toHaveBeenCalledTimes(3)
})

it('loads only summaries at startup and drops late conversation details when switching, with cursor catch-up', async () => {
  const old = {...job,id:'old',status:'answered' as const,answer:'old full answer'}, next = {...old,id:'next',answer:'next full answer'}
  const initial:JobDelta = {reset:true,cursor:{epoch:'w',version:0},summaries:[old,next].map(jobSummary),details:[]}
  const slow = deferred<JobDelta>(), late = deferred<JobDelta>()
  const onJobsChanged = vi.fn((_cb:()=>void) => () => {})
  const syncJobs = vi.fn<NonNullable<BatonApi['syncJobs']>>()
    .mockResolvedValueOnce(initial)
    .mockImplementationOnce(() => slow.promise)
    .mockImplementationOnce(() => late.promise)
    .mockResolvedValueOnce({reset:false,cursor:{epoch:'w',version:2},summaries:[jobSummary({...old,title:'renamed'})],details:[]})
  const api = {syncJobs,onJobsChanged,listJobs:vi.fn(),onJobUpdate:vi.fn()}
  let selected:string|null = null
  const mounted = await mount(() => useJobs(selected,api))
  expect(syncJobs.mock.calls[0][1]).toBeUndefined()
  expect(mounted.value().jobs).toHaveLength(2)
  expect(mounted.value().jobs[0]).not.toHaveProperty('answer')
  selected = 'old'
  await mounted.render()
  expect(mounted.value().loading).toBe(true)
  selected = 'next'
  await mounted.render()
  await act(async () => {
    onJobsChanged.mock.calls.at(-1)![0]()
    slow.resolve({...initial,cursor:{epoch:'w',version:8},reset:false,summaries:[],details:[old]})
    late.resolve({...initial,cursor:{epoch:'w',version:1},reset:false,summaries:[],details:[next]})
  })
  expect(syncJobs.mock.calls.slice(1)).toEqual([[initial.cursor,'old',true],[initial.cursor,'next',true],
    [{epoch:'w',version:1},'next',false]])
  expect(mounted.value().currentChat?.map(j => j.answer)).toEqual([next.answer])
  expect(mounted.value().jobs.find(j => j.id === 'old')?.title).toBe('renamed')
  expect(api.listJobs).not.toHaveBeenCalled()
  expect(api.onJobUpdate).not.toHaveBeenCalled()
})

it('delivers live events when the initial history fails and reads historical events without sequence fields', async () => {
  const first = deferred<TaskEvent[]>()
  let id = 'legacy'
  const api = { getEvents:(task: string) => task === 'legacy' ? first.promise : Promise.reject(new Error('offline')),
    onTaskEvent:vi.fn((_cb:(e: TaskEvent) => void) => () => {}) }
  const mounted = await mount(() => useEvents(id, api))
  const old: TaskEvent = { taskId:id, ts:2, event:{kind:'text',text:'legacy'} }
  await act(async () => { api.onTaskEvent.mock.calls[0][0](old); first.resolve([old]) })
  expect(mounted.value()).toEqual([old])
  id = 'offline'; await mounted.render()
  await act(async () => { api.onTaskEvent.mock.calls[1][0]({...old, taskId:id}) })
  expect(mounted.value().map(e => e.event.kind)).toEqual(['error','text'])
})

it('preserves mixed legacy and numbered history overlap in arrival order while subscribing', async () => {
  const snapshot = deferred<TaskEvent[]>()
  const api = { getEvents:() => snapshot.promise, onTaskEvent:vi.fn((_cb:(e: TaskEvent) => void) => () => {}) }
  const probe = await mount(() => useEvents('mixed',api))
  const legacy: TaskEvent = { taskId:'mixed', ts:1, event:{kind:'phase',text:'legacy'} }
  const one = { ...legacy, sequence:1 }
  const two = { ...legacy, sequence:2 }
  const push = api.onTaskEvent.mock.calls[0][0]
  await act(async () => { push(legacy); push(one); push(two); snapshot.resolve([legacy,one]) })
  expect(probe.value()).toEqual([legacy,one,two])
})

it('subscribes to the open stream only and reconciles batched pushes on reopening its persisted history', async () => {
  const tail = (id: string, n: number): TaskEvent => ({taskId:id,sequence:n,ts:1,event:{kind:'text',text:String(n)}})
  let id = 'a'
  const histories = [deferred<TaskEvent[]>(), deferred<TaskEvent[]>(), deferred<TaskEvent[]>()]
  let call = 0
  const off = vi.fn()
  const api = { getEvents:() => histories[call++].promise,
    onTaskEvent:vi.fn(() => () => {}),
    onStreamEvents:vi.fn((_id:string, _cb:(rows:TaskEvent[]) => void) => off) }
  const probe = await mount(() => useEvents(id,api))
  const first = api.onStreamEvents.mock.calls[0][1]
  await act(async () => {
    first([tail('a',1),tail('a',2)])
    histories[0].resolve([tail('a',0),tail('a',1)])
  })
  expect(probe.value().map(e => e.sequence)).toEqual([0,1,2])
  id = 'b'; await probe.render()
  await act(async () => { first([tail('a',3)]); histories[1].resolve([tail('b',0)]) })
  expect(probe.value()).toEqual([tail('b',0)])
  id = 'a'; await probe.render()
  await act(async () => {
    const push = api.onStreamEvents.mock.calls[2][1]
    push([tail('a',4),tail('a',4),tail('a',5)])
    histories[2].resolve(Array.from({length:5}, (_, n) => tail('a',n)))
  })
  expect(probe.value().map(e => e.sequence)).toEqual([0,1,2,3,4,5])
  expect(api.onStreamEvents.mock.calls.map(([key]) => key)).toEqual(['a','b','a'])
  expect(api.onTaskEvent).not.toHaveBeenCalled()
  await probe.close()
  expect(off).toHaveBeenCalledTimes(3)
})

it('persists the selected project and ignores a picker superseded by navigation', async () => {
  const first = deferred<string | null>()
  const api = { pickRepo:vi.fn<() => Promise<string | null>>().mockReturnValueOnce(first.promise).mockResolvedValue('third') }
  const mounted = await mount(() => useProject(api))
  const newChat = vi.fn()
  let pick: Promise<void>
  await act(async () => { mounted.value().selectRepo('first'); pick = mounted.value().pickRepo('first', newChat); mounted.value().selectRepo('second') })
  await act(async () => { first.resolve('stale'); await pick })
  expect(mounted.value().repo).toBe('second')
  expect(newChat).not.toHaveBeenCalled()
  await act(async () => { await mounted.value().pickRepo('second', newChat) })
  expect(localStorage.getItem('baton.repo')).toBe('third')
  expect(newChat).toHaveBeenCalledOnce()
})

it('does not enable sending for a previous project while checking or rechecking the selected one', async () => {
  const first = deferred<FolderCheck>(), second = deferred<FolderCheck>(), refresh = deferred<FolderCheck>()
  const api = { checkFolder:vi.fn<() => Promise<FolderCheck>>().mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(second.promise).mockReturnValueOnce(refresh.promise) }
  let repo = 'first'
  const mounted = await mount(() => useFolderCheck(repo, api))
  repo = 'second'; await mounted.render()
  await act(async () => { first.resolve({exists:true, git:true}) })
  expect(mounted.value().check).toBeNull()
  await act(async () => { second.resolve({exists:true, git:false}) })
  expect(mounted.value().check?.git).toBe(false)
  await act(async () => { mounted.value().recheck() })
  expect(mounted.value().check).toBeNull()
  await act(async () => { refresh.resolve({exists:true, git:true}) })
  expect(mounted.value().check?.git).toBe(true)
})

it('keeps saved configuration and connection changes ahead of slow startup reads', async () => {
  const first = deferred<Settings>(), oldList = deferred<ModelConnection[]>()
  const saved: Settings = { maxParallel:2, activeStrategyId:'policy', repos:{}, preferredProvider:'lab' }
  const connection: ModelConnection = { id:'new', name:'New', provider:'lab', protocol:'jsonl-cli', tierCount:1, models:[] }
  const api = { listConnections:() => oldList.promise, listModels:async () => ({}), listStrategies:vi.fn(async () => []),
    getSettings:vi.fn<() => Promise<Settings>>().mockReturnValueOnce(first.promise).mockResolvedValue(saved),
    saveSettings:vi.fn(async (s: Settings) => s) } satisfies Pick<BatonApi, 'listConnections'|'listModels'|'listStrategies'|'getSettings'|'saveSettings'>
  const mounted = await mount(() => useConfiguration(api))
  await act(async () => { await mounted.value().connectionsChanged([connection]) })
  await act(async () => { first.resolve({...saved, maxParallel:1}); oldList.resolve([]) })
  expect(mounted.value().settings).toEqual(saved)
  expect(mounted.value().connections).toEqual([connection])
  await act(async () => { await mounted.value().saveSettings({...saved, providerOnly:true}) })
  expect(api.listStrategies).toHaveBeenCalledTimes(3)
  expect(mounted.value().settings?.providerOnly).toBe(true)
})

it('restores navigation, persists theme and workbench changes, and pauses shortcuts in settings', async () => {
  localStorage.setItem('baton.turn', 'saved')
  const selectRepo = vi.fn()
  const api = { setTheme:vi.fn(async () => {}) }
  const mounted = await mount(() => useNavigation(selectRepo, api))
  expect(mounted.value().location).toEqual({id:'saved', align:'question'})
  await act(async () => { mounted.value().openTurn(job, 'end'); mounted.value().changeWorkbenchTab('tasks'); mounted.value().cycleTheme() })
  expect(selectRepo).toHaveBeenCalledWith('project')
  expect(localStorage.getItem('baton.workbench')).toBe('tasks')
  expect(api.setTheme).toHaveBeenLastCalledWith('light')
  await act(async () => { mounted.value().openSettings('connections') })
  const shortcut = () => window.dispatchEvent(new KeyboardEvent('keydown', { key:'n', ctrlKey:true }))
  await act(async () => { shortcut() })
  expect(mounted.value().view).toBe('settings')
  expect(mounted.value().selected).toBe('j')
  await act(async () => { mounted.value().closeSettings() })
  await act(async () => { shortcut() })
  expect(mounted.value().selected).toBeNull()
  expect(mounted.value().workbenchTab).toBeNull()
  expect(localStorage.getItem('baton.turn')).toBeNull()
})

it('starts on the grey-blue palette, cycles and saves the palette apart from the theme, and ignores an unknown saved value', async () => {
  const api = { setTheme:vi.fn(async () => {}) }
  delete document.documentElement.dataset.palette
  const first = await mount(() => useNavigation(vi.fn(), api))
  expect(first.value().palette).toBe('aion')
  expect(document.documentElement.dataset.palette).toBe('aion')
  expect(localStorage.getItem('baton.palette')).toBe('aion')
  await act(async () => { first.value().cyclePalette() })
  expect(first.value().palette).toBe('classic')
  expect(document.documentElement.dataset.palette).toBe('classic')
  expect(localStorage.getItem('baton.palette')).toBe('classic')
  // A palette is not a theme: the light/dark choice and the main process's window colour stay put.
  expect(first.value().theme).toBe('system')
  expect(api.setTheme).not.toHaveBeenCalledWith('light')
  await act(async () => { first.value().cyclePalette() })
  expect(localStorage.getItem('baton.palette')).toBe('warm')
  await act(async () => { first.value().cyclePalette() })
  expect(first.value().palette).toBe('aion')
  await first.close()

  // The saved palette comes back on the next launch.
  localStorage.setItem('baton.palette', 'warm')
  const reopened = await mount(() => useNavigation(vi.fn(), api))
  expect(reopened.value().palette).toBe('warm')
  expect(document.documentElement.dataset.palette).toBe('warm')
  await reopened.close()

  // A value from a newer or broken build falls back to the default instead of leaving the page unstyled.
  localStorage.setItem('baton.palette', 'neon')
  const fallback = await mount(() => useNavigation(vi.fn(), api))
  expect(fallback.value().palette).toBe('aion')
  expect(document.documentElement.dataset.palette).toBe('aion')
  expect(localStorage.getItem('baton.palette')).toBe('aion')
})

it('routes the visible missing-review action through the typed run IPC on the original job and subtask', async () => {
  const failed: JobInfo = { ...job, status:'failed', failureCode:'subtasks-incomplete', error:'summary',
    subtasks:[{ id:'j-x', key:'x', title:'x', type:'feature', prompt:'x', acceptance:'x', dependsOn:[], difficulty:3,
      status:'failed', ladder:[{agent:'codex',model:'x'}], attempts:[{n:1, ref:{agent:'codex',model:'x'}, startedAt:1,
        phase:'reviewing', result:'failed', candidateRevision:'sha', pinned:true, failureCode:'review-call-failed', feedback:'offline'}] }] }
  const api = { run:vi.fn<BatonApi['run']>().mockResolvedValue(job), openRunReport:vi.fn<BatonApi['openRunReport']>().mockResolvedValue(undefined) }
  vi.stubGlobal('baton', api)
  const node = document.body.appendChild(document.createElement('div'))
  const root = createRoot(node)
  try {
    await act(async () => { root.render(<JobView job={failed} models={null} strategies={[]} onInspectTask={() => {}}/>) })
    const button = [...node.querySelectorAll('button')].find(b => b.textContent === '补验收')
    expect(button).toBeDefined()
    await act(async () => { button?.click() })
    expect(api.run).toHaveBeenCalledExactlyOnceWith({ retrySubtask:{ jobId:'j', subtaskId:'j-x' } })
    await act(async () => { node.querySelector<HTMLButtonElement>('[aria-label="更多操作"]')!.click() })
    const report = [...node.querySelectorAll('[role="menuitem"]')].find(b => b.textContent === '打开诊断报告') as HTMLButtonElement | undefined
    expect(report).toBeDefined()
    await act(async () => report?.click())
    expect(api.openRunReport).toHaveBeenCalledExactlyOnceWith('j')
  } finally {
    await act(async () => { root.unmount() })
    node.remove()
  }
})

it('batches a burst of 10,000 live rows, includes the last row and cancels old timers on a stream switch', async () => {
  vi.useFakeTimers()
  try {
    let id = 'a', renders = 0
    const api = { getEvents:async () => [], onTaskEvent:vi.fn((_cb:(e: TaskEvent) => void) => () => {}) }
    const probe = await mount(() => { renders++; return useEvents(id,api) })
    const push = api.onTaskEvent.mock.calls[0][0]
    const row = (sequence: number): TaskEvent => ({ taskId:'a', sequence, ts:1, event:{kind:'text',text:String(sequence)} })
    const initial = renders
    await act(async () => {
      for (let i = 0; i < 10_000; i++) push(row(i))
      push(row(9999))
    })
    expect(probe.value()).toHaveLength(1)
    await act(async () => { vi.advanceTimersByTime(16) })
    expect(probe.value()).toHaveLength(10_000)
    expect(probe.value().every((e,i) => e.sequence === i)).toBe(true)
    expect(renders - initial).toBeLessThanOrEqual(2)
    await act(async () => { push(row(10000)); id = 'b' })
    await probe.render()
    await act(async () => { vi.runOnlyPendingTimers() })
    expect(probe.value()).toEqual([])
    await probe.close()
    expect(vi.getTimerCount()).toBe(0)
  } finally { vi.useRealTimers() }
})
