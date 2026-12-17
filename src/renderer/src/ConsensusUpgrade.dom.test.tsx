// @vitest-environment happy-dom
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ConsensusInfo, JobInfo, TaskEvent } from '../../shared/types'
import { AvailabilityContext } from './AvailabilityBar'
import ConsensusView from './ConsensusView'
import ConversationPane from './ConversationPane'
import Workbench from './Workbench'
import { conclusionPrompt } from './conclusion'
import { discussionMemberSlots } from './memberIdentity'

const astra = { agent: 'codex', model: 'astra' }, sol = { agent: 'codex', model: 'sol' }, sonnet = { agent: 'claude', model: 'sonnet' }
const snapshot = { codex: { name: 'Codex', provider: 'openai', models: { astra: 'GPT Astra · 高推理', sol: 'GPT Sol · 低推理' } },
  claude: { name: 'Claude', provider: 'anthropic', models: { sonnet: 'Sonnet' } } }
const consensus = (over: Partial<ConsensusInfo> = {}): ConsensusInfo => ({
  snapshotCommit: 'abcdef1234567890',
  opinions: [
    { streamId: 'p1', ref: astra, status: 'done', confidence: 4, startedAt: 1000, finishedAt: 61000, recommendation: '保留 JSON，先加原子写入', reasoning: '写入少' },
    { streamId: 'p2', ref: sol, status: 'done', confidence: 3, startedAt: 1000, finishedAt: 91000, recommendation: '迁移到 SQLite', reasoning: '数据增长快' },
    { streamId: 'p3', ref: sonnet, status: 'error', startedAt: 1000, finishedAt: 5000, error: '进程退出：spawn EPERM' }
  ],
  synthesis: { decision: '暂时保留 JSON', agreement: '都要原子写入', dissent: 'Sol 想现在迁移', nextSteps: ['改 store.ts', '一千个作业时再评估'] },
  ...over
})
const job = (over: Partial<JobInfo> = {}): JobInfo => ({ id: 'd1', title: '要不要用 SQLite', prompt: '要不要用 SQLite', repoPath: 'C:/work/shop', mode: 'consensus',
  leader: astra, status: 'answered', createdAt: 1, startedAt: 1, finishedAt: 120000, baseBranch: 'main', branch: 'b', worktreePath: '', subtasks: [],
  connectionSnapshot: snapshot, consensus: consensus(), ...over })

let host: HTMLDivElement, root: Root, api: Record<string, ReturnType<typeof vi.fn>>, events: Record<string, TaskEvent[]>
beforeEach(() => {
  events = {}
  api = {
    getEvents: vi.fn(async (id: string) => events[id] ?? []),
    onTaskEvent: vi.fn(() => () => {}),
    retryDiscussion: vi.fn(async () => job()),
    resynthesizeDiscussion: vi.fn(async () => job()),
    askDiscussionParticipant: vi.fn(async () => job()),
    openRunReport: vi.fn(async () => {}),
    getDiff: vi.fn(async () => []),
    workbenchChanges: vi.fn(async () => ({ files: [], truncated: false }))
  }
  vi.stubGlobal('baton', api)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  localStorage.clear()
  vi.unstubAllGlobals()
})

const availability = { rows: [], checked: true, connections: [], error: '' } as never
const render = async (node: ReactNode) => {
  await act(async () => { root.render(<AvailabilityContext.Provider value={availability}>{node}</AvailabilityContext.Provider>) })
  await act(async () => {})
}
const $ = <T extends Element = HTMLElement>(sel: string, scope: ParentNode = host) => scope.querySelector<T & HTMLElement>(sel)
const $$ = (sel: string, scope: ParentNode = host) => [...scope.querySelectorAll<HTMLElement>(sel)]
const button = (text: string, scope: ParentNode = host) =>
  $$('button', scope).find(b => b.textContent?.trim() === text || b.getAttribute('aria-label') === text) as HTMLButtonElement | undefined
const click = (el: Element | null | undefined) => act(async () => { (el as HTMLElement).click() })
const key = (el: Element, k: string, init: KeyboardEventInit = {}) =>
  act(async () => { el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init })) })
async function type(el: HTMLTextAreaElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
/** A new turn instance, as each turn in the conversation has its own. */
const fresh = async () => { await act(async () => root.unmount()); root = createRoot(host) }
const checkbox = (name: string) => $<HTMLInputElement>(`input[type=checkbox][aria-label="参与汇总：${name}"]`)
const view = (j: JobInfo, props: Partial<Parameters<typeof ConsensusView>[0]> = {}) =>
  <ConsensusView job={j} models={null} conversationBusy={false} onExecute={vi.fn()} onRetry={vi.fn()} {...props}/>
const openOpinions = () => click($$('button').find(b => b.textContent?.startsWith('各方意见')))
const bench = (j: JobInfo, tab: 'tasks' | 'changes') => <Workbench job={j} turns={[j]} tab={tab} value="job" models={null}
  onTab={vi.fn()} onScope={vi.fn()} onJump={vi.fn()} onInspectTask={vi.fn()} onClose={vi.fn()}/>
function deferred() {
  let resolve!: (value: JobInfo) => void, reject!: (err: unknown) => void
  const promise = new Promise<JobInfo>((ok, fail) => { resolve = ok; reject = fail })
  return { promise, resolve, reject }
}

it('gives each participant one quiet colour through the cards, the reader, the stance table and the 进度 page', async () => {
  const slots = discussionMemberSlots(job())
  expect([...slots.entries()]).toEqual([['codex\0astra', 1], ['codex\0sol', 2], ['claude\0sonnet', 3]])
  // The same model asked twice keeps one colour.
  expect([...discussionMemberSlots(job({ consensus: consensus({ opinions: [...consensus().opinions,
    { streamId: 'p4', ref: astra, status: 'done', recommendation: '同上' }] }) })).values()]).toEqual([1, 2, 3])

  await render(view(job()))
  await openOpinions()
  const cards = $$('.op-strip [role=tab]')
  expect(cards.map(c => c.getAttribute('style'))).toEqual([1, 2, 3].map(n => `--member-color: var(--member-${n}); --member-bg: var(--member-${n}-soft);`))
  expect(cards.every(c => c.classList.contains('member'))).toBe(true)
  // Avatars keep their own colours.
  expect(cards[0].querySelector('.agent-avatar, .avatar')?.getAttribute('style') ?? '').not.toContain('--member')
  expect($('[role=tabpanel]')!.classList.contains('member')).toBe(true)
  expect($('[role=tabpanel]')!.getAttribute('style')).toContain('var(--member-3)')

  await render(bench(job(), 'changes'))
  const rows = $$('.ds-table tbody tr')
  expect(rows.map(r => r.getAttribute('style'))).toEqual([1, 2, 3].map(n => `--member-color: var(--member-${n}); --member-bg: var(--member-${n}-soft);`))
  // The colour is drawn by CSS: the row's visible text is unchanged.
  expect(rows.map(r => r.textContent)).toEqual(['Codex GPT Astra已答4/5保留 JSON，先加原子写入', 'Codex GPT Sol已答3/5迁移到 SQLite',
    'Claude Sonnet失败—进程退出：spawn EPERM'])

  await render(bench(job(), 'tasks'))
  expect($$('.ds-tree .tt-kids .tt-row.member').map(r => r.dataset.stream)).toEqual(['p1', 'p2', 'p3'])
})

it('switches between 聚焦 and 同屏并排, focuses one column, and remembers the view for the conversation', async () => {
  await render(view(job({ conversationId: 'conv' })))
  await openOpinions()
  const seg = $('[role=group][aria-label="意见查看方式"]')!
  expect(button('聚焦', seg)!.getAttribute('aria-pressed')).toBe('true')
  expect($('.op-strip')).not.toBeNull()

  await click(button('同屏并排', seg))
  expect(localStorage.getItem('baton.consensus.view.conv')).toBe('side')
  expect($('.op-strip')).toBeNull()
  const cols = $$('.op-columns .op-col')
  expect(cols.map(c => c.dataset.stream)).toEqual(['p1', 'p2', 'p3'])
  // The failed participant opens first, as in the focused reader, with its retry in its column.
  expect(cols[2].classList.contains('on')).toBe(true)
  expect(cols[2].textContent).toContain('进程退出：spawn EPERM')
  expect(cols[0].querySelector('.md')!.textContent).toContain('保留 JSON')
  expect(cols[0].querySelector('.op-reason summary')!.textContent).toBe('理由')

  await click(button('聚焦阅读 Codex GPT Sol · 低推理') ?? cols[1].querySelector('.op-col-title'))
  expect($$('.op-col.on').map(c => c.dataset.stream)).toEqual(['p2'])
  expect($('.op-col.on')!.getAttribute('style')).toContain('var(--member-2)')

  // A new page for the same conversation opens side by side again; another conversation starts focused.
  await fresh()
  await render(view(job({ conversationId: 'conv' })))
  await openOpinions()
  expect($('.op-columns')).not.toBeNull()
  await click(button('聚焦'))
  expect(localStorage.getItem('baton.consensus.view.conv')).toBe('focus')
  expect($('.op-strip')).not.toBeNull()
  await fresh()
  await render(view(job({ id: 'other', conversationId: 'elsewhere' })))
  await openOpinions()
  expect($('.op-strip')).not.toBeNull()
})

it('lists a participant’s follow-ups and asks it one, with a shortcut to answer the others', async () => {
  events.f2 = [{ taskId: 'f2', ts: 1, event: { kind: 'tool', name: 'Read', detail: 'src/store.ts' } }]
  const followUps = [
    { id: 'f1', prompt: '为什么不用 SQLite？', status: 'done' as const, reply: '**因为**写入量很小' },
    { id: 'f2', prompt: '那并发写怎么办？', status: 'running' as const, startedAt: Date.now() },
    { id: 'f3', prompt: '估一下迁移成本', status: 'error' as const, error: '额度不足' }
  ]
  const j = job({ consensus: consensus({ opinions: consensus().opinions.map(o => o.streamId === 'p1' ? { ...o, followUps } : o) }) })
  await render(view(j))
  await openOpinions()
  await click($('#op-tab-p1'))
  const items = $$('[role=tabpanel] .op-followups > li')
  expect(items.map(i => i.querySelector('.op-fu-q')!.textContent)).toEqual(followUps.map(f => f.prompt))
  expect(items[0].querySelector('.md strong')!.textContent).toBe('因为')
  expect(items[1].querySelector('.activity')!.textContent).toContain('store.ts')
  expect(items[2].textContent).toContain('追问没有完成：额度不足')

  const ask = button('追问此模型')!
  await click(ask)
  expect(ask.getAttribute('aria-expanded')).toBe('true')
  const box = $<HTMLTextAreaElement>('textarea[aria-label="追问内容"]')!
  await click(button('让 TA 回应其他模型的分歧'))
  expect(box.value).toContain('Codex GPT Sol')
  expect(box.value).not.toContain('Claude Sonnet')
  // Shift+Enter is a new line, not a send.
  await key(box, 'Enter', { shiftKey: true })
  expect(api.askDiscussionParticipant).not.toHaveBeenCalled()

  const pending = deferred()
  api.askDiscussionParticipant.mockReturnValueOnce(pending.promise)
  await type(box, '你怎么看 Sol 的迁移方案？')
  await key(box, 'Enter')
  expect(api.askDiscussionParticipant).toHaveBeenCalledWith('d1', 'p1', '你怎么看 Sol 的迁移方案？')
  expect(button('正在发送…')!.disabled).toBe(true)
  await key(box, 'Enter')
  expect(api.askDiscussionParticipant).toHaveBeenCalledTimes(1)
  await act(async () => pending.resolve(j))
  expect($('textarea[aria-label="追问内容"]')).toBeNull()

  // A failed ask keeps the question and says why.
  api.askDiscussionParticipant.mockRejectedValueOnce(new Error("Error invoking remote method 'baton:askDiscussionParticipant': Error: 参与模型未登录"))
  await click(button('追问此模型'))
  await type($<HTMLTextAreaElement>('textarea[aria-label="追问内容"]')!, '再补充一下')
  await click(button('发送追问'))
  expect($('.op-ask [role=alert]')!.textContent).toBe('参与模型未登录')
  expect($<HTMLTextAreaElement>('textarea[aria-label="追问内容"]')!.value).toBe('再补充一下')
  // Esc folds the box away.
  await key($('textarea[aria-label="追问内容"]')!, 'Escape')
  expect($('textarea[aria-label="追问内容"]')).toBeNull()
})

it('offers no follow-up while the discussion runs, for an unanswered participant, or without the bridge call', async () => {
  await render(view(job({ status: 'running', finishedAt: undefined })))
  await openOpinions()
  await click($('#op-tab-p1'))
  expect(button('追问此模型')).toBeUndefined()
  await render(view(job()))
  await click($('#op-tab-p3'))
  expect(button('追问此模型')).toBeUndefined()
  vi.stubGlobal('baton', { ...api, askDiscussionParticipant: undefined })
  await render(view(job({ id: 'd2' })))
  await click($('#op-tab-p1'))
  expect(button('追问此模型')).toBeUndefined()
})

it('picks which answers the summary uses, keeps at least one, and re-summarizes just those', async () => {
  await render(view(job()))
  await openOpinions()
  await click($('#op-tab-p1'))
  expect($('.op-pick-count')!.textContent).toBe('参与汇总 2/2')
  const astraBox = checkbox('Codex GPT Astra · 高推理')!
  expect(astraBox.checked).toBe(true)
  expect($('.op-pick-bar')).toBeNull()

  await act(async () => astraBox.click())
  expect($('.op-pick-count')!.textContent).toBe('参与汇总 1/2')
  expect($('#op-tab-p1')!.textContent).toContain('未计入汇总')
  expect($('#op-tab-p1')!.classList.contains('excluded')).toBe(true)
  expect($('.op-pick-bar')!.textContent).toContain('已选 1 份意见参与汇总')

  // Sol is now the only pick: it cannot be dropped.
  await click($('#op-tab-p2'))
  const solBox = checkbox('Codex GPT Sol · 低推理')!
  expect(solBox.disabled).toBe(true)
  expect(solBox.closest('label')!.getAttribute('title')).toBe('至少保留 1 份意见参与汇总')

  await click(button('按已选 1 份重新汇总'))
  expect(api.resynthesizeDiscussion).toHaveBeenCalledWith('d1', ['p2'])
  expect(api.retryDiscussion).not.toHaveBeenCalled()

  // Picking Astra again matches the conclusion's picks, so nothing is pending.
  await click($('#op-tab-p1'))
  await act(async () => checkbox('Codex GPT Astra · 高推理')!.click())
  expect($('.op-pick-bar')).toBeNull()
})

it('starts from the conclusion’s own picks, counts them on the card, and falls back to a plain summary on an older bridge', async () => {
  const picked = job({ consensus: consensus({ includedStreams: ['p2'], needsSynthesis: true }) })
  await render(view(picked))
  expect($('.synth-decision')!.textContent).toContain('综合 1/3 份意见')
  await openOpinions()
  await click($('#op-tab-p1'))
  expect(checkbox('Codex GPT Astra · 高推理')!.checked).toBe(false)
  expect($('#op-tab-p1')!.textContent).toContain('未计入汇总')
  expect($('.op-pick-bar')).toBeNull()
  // 仅重新汇总 keeps the conclusion's picks.
  await click(button('仅重新汇总'))
  expect(api.resynthesizeDiscussion).toHaveBeenLastCalledWith('d1', ['p2'])

  vi.stubGlobal('baton', { ...api, resynthesizeDiscussion: undefined })
  await fresh()
  await render(view(job({ id: 'd3' })))
  await openOpinions()
  await click($('#op-tab-p1'))
  await act(async () => checkbox('Codex GPT Astra · 高推理')!.click())
  await click(button('按已选 1 份重新汇总'))
  expect(api.retryDiscussion).toHaveBeenCalledWith('d3')
})

it('shows the conclusion as decision, agreement and dissent, and steps, on both the turn and the 结论 page', async () => {
  await render(view(job()))
  const card = $('.turn-synthesis')!
  const decision = $('.synth-decision', card)!
  expect(decision.textContent).toContain('暂时保留 JSON')
  expect(decision.textContent).toContain('综合 2/3 份意见')
  expect(decision.textContent).toContain('汇总 · Codex GPT Astra · 高推理')
  expect($('section[aria-label="已达成共识"]', card)!.textContent).toBe('已达成共识都要原子写入')
  expect($('section[aria-label="核心分歧与权衡"]', card)!.textContent).toBe('核心分歧与权衡Sol 想现在迁移')
  expect($$('section[aria-label="推荐落地步骤"] ol > li', card).map(li => li.textContent)).toEqual(['改 store.ts', '一千个作业时再评估'])
  expect(card.textContent).not.toContain('上次汇总')
  await render(view(job({ consensus: consensus({ needsSynthesis: true }) })))
  expect($('.synth-kicker')!.textContent).toBe('上次汇总')

  await render(bench(job(), 'changes'))
  expect($('.ds-synthesis.synth section[aria-label="推荐落地步骤"]')).not.toBeNull()
})

it('微调后执行 opens the conclusion for editing and hands the edited text to the dispatch box', async () => {
  const onExecute = vi.fn(), onExecuteCustom = vi.fn()
  await render(view(job(), { onExecute }))
  expect(button('微调后执行')).toBeUndefined()
  await render(view(job(), { onExecute, onExecuteCustom }))
  const tweak = button('微调后执行')!
  await click(tweak)
  expect(tweak.getAttribute('aria-expanded')).toBe('true')
  const field = $<HTMLTextAreaElement>('textarea[aria-label="执行指令"]')!
  expect(field.value).toBe(conclusionPrompt(job()))
  await type(field, field.value + '\n\n只改 store.ts，不动接口')
  await click(button('带入派单'))
  expect(onExecuteCustom).toHaveBeenCalledWith(conclusionPrompt(job()) + '\n\n只改 store.ts，不动接口')
  expect(onExecute).not.toHaveBeenCalled()
  expect($('textarea[aria-label="执行指令"]')).toBeNull()
  // 按结论执行 still runs the plain conclusion straight away.
  await click(button('按结论执行'))
  expect(onExecute).toHaveBeenCalledOnce()

  // In the conversation the edited text lands in the box, switched to 派单.
  await render(<ConversationPane turns={[job()]} location={null} models={null} strategies={[]} workbenchTab={null}
    onWorkbenchTab={vi.fn()} onSent={vi.fn()} onJump={vi.fn()}/>)
  await click(button('微调后执行'))
  await type($<HTMLTextAreaElement>('textarea[aria-label="执行指令"]')!, '按结论改 store.ts')
  await click(button('带入派单'))
  expect($<HTMLTextAreaElement>('textarea[aria-label="继续对话"]')!.value).toBe('按结论改 store.ts')
  expect($('button[aria-label="工作方式：派单"]')).not.toBeNull()
})
