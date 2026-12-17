// @vitest-environment happy-dom
import { act, useState, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { BatonApi, JobInfo, MergeFailure, MergeResult, Strategy, SubtaskInfo } from '../../shared/types'
import ConversationPane, { type TurnLocation } from './ConversationPane'
import type { WorkbenchTab } from './Workbench'
import type { Models } from './ui'

const astra = { agent: 'codex', model: 'astra@high' }, sonnet = { agent: 'claude', model: 'sonnet' }
const models: Models = {
  codex: [{ id: astra.model, label: '6.2 Astra · high', provider: 'openai', reasoning: { model: 'astra', effort: 'high' }, tier: 'strong' }],
  claude: [{ id: sonnet.model, label: 'Sonnet', provider: 'anthropic', tier: 'strong' }]
}
const ladders = (ref: typeof astra) => ({ easy: [ref], medium: [ref], hard: [ref], design: [ref] })
const codexRule = { id: 'connection-codex', name: '按档派单 · Codex', planner: astra, reviewer: astra, ladders: ladders(astra) } as unknown as Strategy
const claudeRule = { id: 'connection-claude', name: '按档派单 · Claude', planner: sonnet, reviewer: sonnet, ladders: ladders(sonnet) } as unknown as Strategy
const turn = (over: Partial<JobInfo> = {}): JobInfo => ({ id: 'first', title: '开始', prompt: '检查项目', mode: 'auto', leader: astra,
  strategyId: codexRule.id, strategy: codexRule, status: 'answered', repoPath: 'C:/work/shop', createdAt: 1, branch: '', baseBranch: 'main',
  worktreePath: '', subtasks: [], ...over })
const edit: SubtaskInfo = { id: 'edit-task', key: 'edit', title: '修改代码', prompt: '', type: 'simple_edit',
  difficulty: 1, acceptance: '', dependsOn: [], status: 'passed', ladder: [astra], attempts: [] }
const review = turn({ status: 'review', subtasks: [edit] })

let api: Record<string, ReturnType<typeof vi.fn>>, host: HTMLDivElement, root: Root
beforeEach(() => {
  api = {
    getEvents: vi.fn<BatonApi['getEvents']>().mockResolvedValue([]),
    onTaskEvent: vi.fn<BatonApi['onTaskEvent']>().mockReturnValue(() => {}),
    getDiff: vi.fn<BatonApi['getDiff']>().mockResolvedValue([])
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

const render = (node: ReactNode) => act(async () => root.render(node))
const chat = (turns: JobInfo[]) => <ConversationPane turns={turns} location={null} models={models} strategies={[codexRule, claudeRule]}
  workbenchTab={null} onWorkbenchTab={vi.fn()} onSent={vi.fn()} onJump={vi.fn()}/>
const rule = () => host.querySelector<HTMLButtonElement>('.composer-bar .strategy-chip')
it('shows the actual SOUL captain instead of a legacy strategy menu', async () => {
  await render(chat([turn({dispatchSoul:'手册',strategyId:'soul'})]))
  expect(rule()).toBeNull()
  expect(host.querySelector('button[aria-label="SOUL 队长"]')?.textContent).toContain('Astra')
  await render(chat([turn({dispatchSoul:'手册',leader:sonnet})]))
  const button = host.querySelector<HTMLButtonElement>('button[aria-label="SOUL 队长"]')!
  expect(button.textContent).toContain('Sonnet')
  expect(button.textContent).toContain('不可选')
  await act(async()=>button.click())
  expect(host.querySelector('.picker-pop')?.textContent).not.toContain('Sonnet')
  expect(host.querySelector('.picker-pop')?.textContent).toContain('Astra')
})

it('keeps saved historical planners readable without offering strategy changes', async () => {
  await render(chat([turn({ conversationStrategyId: claudeRule.id })]))
  expect(host.querySelector('button[aria-label="主导"]')?.textContent).toContain('Sonnet')
  expect(rule()).toBeNull()
  const retired = { ...codexRule, id:'retired',name:'旧规则' }
  await render(chat([turn({strategyId:retired.id,strategy:retired})]))
  expect(host.querySelector('button[aria-label="主导"]')?.textContent).toContain('Astra')
  expect(rule()).toBeNull()
})

it('does not offer a captain or dispatch rule in manual chat', async () => {
  await render(chat([turn({ mode: 'manual', manual: astra, leader: undefined, strategyId: undefined, strategy: codexRule })]))
  expect(rule()).toBeNull()
  expect(host.querySelector('button[aria-label="SOUL 队长"]')).toBeNull()
})

it('closes the pending-merge note until another turn leaves unmerged changes', async () => {
  await render(chat([review]))
  expect(host.querySelector('.followup-note')).not.toBeNull()
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="关闭提示"]')!.click())
  expect(host.querySelector('.followup-note')).toBeNull()

  await render(chat([review]))
  expect(host.querySelector('.followup-note')).toBeNull()
  // A later turn with its own unmerged changes brings the note back.
  await render(chat([{ ...review, status: 'merged' }, { ...review, id: 'second', createdAt: 2 }]))
  expect(host.querySelector('.followup-note')).not.toBeNull()
})

it('locates a pending merge beyond six follow-ups, even after the bottom note was closed', async () => {
  const ineligible = turn({ id: 'missing-dependency', status: 'failed', subtasks: [{ ...edit, dependsOn: ['missing'] }] })
  const replies = Array.from({ length: 7 }, (_, i) => turn({ id: 'reply-' + i }))
  await render(chat([review]))
  // The same direct entry locates the merge button both now and after later replies.
  expect(host.querySelector('button.pending-merge')?.textContent).toBe('待合并')
  expect(host.querySelectorAll('.chat-header .status.review')).toHaveLength(1)
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="关闭提示"]')!.click())
  await render(chat([review, ineligible, ...replies]))
  expect(host.querySelector('.chat-header .status.answered')?.textContent).toBe('已答复')
  expect(host.querySelector('.followup-note')).toBeNull()
  const badge = host.querySelector<HTMLButtonElement>('.chat-header .pending-merge')!
  expect(badge.textContent).toBe('待合并')
  const target = host.querySelector<HTMLButtonElement>('#turn-first [data-merge-action]')!
  const scroll = vi.spyOn(target, 'scrollIntoView')
  await act(async () => badge.click())
  expect(scroll).toHaveBeenCalled()
  expect(document.activeElement).toBe(target)
  expect(host.querySelector('#turn-missing-dependency [data-merge-action]')).toBeNull()

  const partial = { ...review, id: 'partial', status: 'cancelled' as const }
  await render(chat([review, partial, ineligible, ...replies]))
  expect(badge.textContent).toBe('待合并 · 2 轮')
  await act(async () => badge.click())
  expect(document.activeElement).toBe(host.querySelector('#turn-partial [data-merge-action]'))
})

it('offers a same-version retry for both quick and final check timeouts', async () => {
  api.run = vi.fn().mockResolvedValue({})
  const task = {...edit, status:'failed' as const, attempts:[{n:1,ref:astra,startedAt:1, phase:'checking' as const,
    pinned:true,candidateRevision:'candidate',failureCode:'check-timeout' as const,result:'failed' as const}]}
  await render(<ChatWithWorkbench turns={[turn({status:'failed',worktreePath:'copy',subtasks:[task]})]}/>)
  const retry = () => [...host.querySelectorAll('button')].find(button=>button.textContent === '重新验证此版本')!
  await act(async () => retry().click())
  expect(api.run).toHaveBeenCalledWith({retrySubtask:{jobId:'first',subtaskId:task.id,recheckRevision:'candidate'}})
  api.merge = vi.fn().mockResolvedValue({ok:true,job:{...review,status:'merged'},mergedFiles:[],preservedFiles:[]})
  await render(<ChatWithWorkbench turns={[{...review, finalCheck:{status:'timed-out',command:'npm.cmd test',
    revision:'revision',targetHead:'target',linkDeps:true}}]}/>)
  await act(async () => retry().click())
  expect(api.merge).toHaveBeenCalledWith('first',{revision:'revision',targetHead:'target'})
})

function ChatWithWorkbench({ turns }: { turns: JobInfo[] }) {
  const [location, setLocation] = useState<TurnLocation | null>(null)
  const [tab, setTab] = useState<WorkbenchTab | null>('tasks')
  return <ConversationPane turns={turns} models={null} strategies={[]} location={location}
    workbenchTab={tab} onWorkbenchTab={setTab} onJump={job => setLocation({ id: job.id, align: 'question' })}
    onSent={vi.fn()}/>
}

it('shows the blocked paths, opens that turn’s project changes and retries the same merge', async () => {
  const paths = Array.from({ length: 9 }, (_, i) => 'src/修改 ' + (i + 1) + '.ts')
  const blocked: MergeFailure = { ok: false, untouched: true, baseBranch: 'main', summary: '请处理以下文件后重试。',
    blockers: [
      { reason: 'staged-changes', guidance: '请先提交或取消暂存。', items: paths.map(path =>
        ({ path, action: 'M', local: { path, status: 'modified', staged: true } })) },
      { reason: 'path-overlap', guidance: '请另存这个文件。', items: [{ path: 'output', action: 'A', local: { path: 'output', status: 'ignored' } }] }
    ], preservedFiles: [{ path: 'AGENTS.md', status: 'modified' }], rawDetail: 'git diagnostic' }
  let finish!: (result: MergeResult) => void
  const merge = vi.fn<BatonApi['merge']>().mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    .mockResolvedValueOnce({ ok: true, job: { ...review, status: 'merged', mergeOutcome: { preservedFiles: blocked.preservedFiles } },
      preservedFiles: blocked.preservedFiles, cleanupWarning: '工作树清理仍待重试。',
      mergedFiles: [{ path: 'output', status: 'A', additions: 1, deletions: 0 }] })
  api.merge = merge
  api.workbenchChanges = vi.fn<BatonApi['workbenchChanges']>().mockResolvedValue({ files: [], truncated: false })
  await render(<ChatWithWorkbench turns={[review, turn({ id: 'reply' })]}/>)
  const merging = host.querySelector<HTMLButtonElement>('#turn-first [data-merge-action]')!
  await act(async () => merging.click())
  expect(merging.disabled).toBe(true)
  expect(merging.textContent).toBe('正在合并到 main…')
  await act(async () => merging.click())
  expect(merge).toHaveBeenCalledTimes(1)
  await act(async () => finish(blocked))

  const card = host.querySelector<HTMLElement>('[aria-label="合并受阻"]')!
  expect(card.querySelector('h3')?.textContent).toBe('未合并到 main（主仓库文件未被修改）')
  for (const text of ['暂存区有改动', '已暂存修改', '本轮 M（修改）', '请先提交或取消暂存。',
    '本地文件与本轮改动重叠', '被忽略', '另有 1 个无关本地改动未受影响，无需处理']) expect(card.textContent).toContain(text)
  const group = card.querySelector('.merge-file-group')!
  expect(group.querySelector('ul')!.children).toHaveLength(8)
  const more = group.querySelector('details')!
  expect(more.open).toBe(false)
  await act(async () => more.querySelector('summary')!.click())
  expect(more.open).toBe(true)
  expect(more.textContent).toContain(paths[8])
  const diagnostic = card.querySelector('pre')!
  expect(diagnostic.textContent).toBe('git diagnostic')
  expect(diagnostic.closest('details')?.open).toBe(false)
  await act(async () => Array.from(card.querySelectorAll('button')).find(b => b.textContent === '查看主仓库改动')!.click())
  expect(host.querySelector('#wb-tab-changes')?.getAttribute('aria-selected')).toBe('true')
  expect(host.querySelector<HTMLSelectElement>('[aria-label="查看范围"]')?.value).toBe('project')
  expect(host.querySelector<HTMLSelectElement>('[aria-label="面板轮次"]')?.value).toBe(review.id)
  // The 改动 page's merge bar shares the turn's merge state: same retry, the blocked reason in one line.
  const bar = host.querySelector<HTMLElement>('#wb-content [aria-label="合并"]')!
  expect(bar.querySelector('[data-merge-bar]')?.textContent).toBe('重试合并')
  expect(bar.classList.contains('attention')).toBe(true)
  expect(bar.querySelector('p')?.textContent).toBe(blocked.summary)
  expect(host.querySelectorAll('[data-merge-action]')).toHaveLength(1)
  expect(api.workbenchChanges).toHaveBeenCalledWith({ jobId: review.id, target: 'project' })

  const retry = card.querySelector<HTMLButtonElement>('[data-merge-action]')!
  expect(retry.textContent).toBe('重试合并')
  await act(async () => retry.click())
  expect(merge.mock.calls).toEqual([[review.id], [review.id]])
  expect(host.querySelector('[aria-label="合并受阻"]')).toBeNull()
  expect(host.querySelector('[aria-label="合并结果"]')?.textContent).toContain('已合并到 main，合入 1 个文件。')
  expect(host.querySelector('[aria-label="合并结果"]')?.textContent).toContain('工作树清理仍待重试。')
  expect(host.querySelector('[aria-label="合并结果"] li')?.textContent).toBe('AGENTS.md')
  expect(host.querySelector('#wb-content [aria-label="合并"]')?.textContent).toBe('已合并到 main。')
})

it('asks to check the project when the merge result is uncertain', async () => {
  api.merge = vi.fn<BatonApi['merge']>().mockResolvedValue({ ok: false, untouched: false, baseBranch: 'main', summary: '无法确认 HEAD。',
    blockers: [{ reason: 'merge-error', items: [], guidance: '请先查看主仓库状态。' }], preservedFiles: [] })
  await render(chat([review]))
  await act(async () => host.querySelector<HTMLButtonElement>('[data-merge-action]')!.click())
  const card = host.querySelector('[aria-label="合并受阻"]')!
  expect(card.textContent).toContain('结果待核对，请检查主仓库状态')
  expect(card.textContent).not.toContain('主仓库文件未被修改')
})

it('keeps inherited connection bounds in manual pickers without binding unrelated fresh chats to a dispatch preset',async()=>{
  const manual=turn({mode:'manual',manual:astra,leader:undefined,strategyId:undefined,strategy:{...codexRule,id:'soul',allowedConnection:'codex'}})
  await render(chat([manual]))
  const click=()=>act(async()=>host.querySelector<HTMLButtonElement>('button[aria-label="模型"]')!.click())
  await click()
  expect(host.querySelector('.picker-pop')?.textContent).toContain('Astra')
  expect(host.querySelector('.picker-pop')?.textContent).not.toContain('Sonnet')
  await click()
  await render(chat([{...manual,strategy:codexRule}]))
  await click()
  expect(host.querySelector('.picker-pop')?.textContent).toContain('Sonnet')
})

it('requires a version-bound action after an edit instead of offering to merge the old proof',async()=>{
  api.recheckWorkbench=vi.fn().mockResolvedValue(undefined)
  const job=turn({...review,dispatchSoul:'手册',workbench:{head:'revision-two',base:'base'},
    workbenchCheck:{status:'pending',revision:'revision-two',detail:'请再次验证此版本'}})
  await render(chat([job]))
  expect(host.querySelector('[data-merge-action]')).toBeNull()
  const box=host.querySelector('[aria-label="工作台待验证"]')!
  expect(box.textContent).toContain('请再次验证此版本')
  expect(box.querySelector('button')?.textContent).toBe('重新验证此版本')
  await act(async()=>box.querySelector('button')!.click())
  expect(api.recheckWorkbench).toHaveBeenCalledWith(job.id,'revision-two')
  await render(chat([{...job,status:'running',workbenchCheck:{status:'running',revision:'revision-two'}}]))
  expect(host.querySelector('[aria-label="工作台待验证"]')).toBeNull()
  expect(host.textContent).toContain('正在重新验证工作台版本')
})

it('requires every item to be confirmed again for the exact edited version without replacing review votes',async()=>{
  api.approveWorkbench=vi.fn().mockResolvedValue(undefined)
  const build=(revision:string):JobInfo=>turn({...review,worktreePath:'sample',dispatchSoul:'手册',reviewMode:'cross',
    workbench:{base:'base',head:revision},workbenchCheck:{revision,status:'awaiting-approval',settingsHash:'initial'},
    subtasks:[{...edit,skipReview:true,outcomes:['入口可见','文件可读'].map((title,i)=>({
      key:'k'+i,title,steps:'检查'+title,rejectWhen:'不符合',protocols:['cli'],requiresHostCheck:true
    })),attempts:[{n:1,ref:astra,phase:'integrated',result:'passed',startedAt:1,
      candidateRevision:'original',checkedRevision:'original',manualApproval:{revision:'original',approvedAt:3,pendingItems:[]},
      reviewHistory:[{workbenchEdit:true,n:1,ref:astra,startedAt:4,revision,candidateRevision:revision,
        phase:'reviewing',checkCommand:'verify',checkedRevision:revision,checkedTree:'tree',reviewers:[],reviews:[]}]}]}]})
  const box=()=>host.querySelector('[aria-label="核对工作台版本"]')!
  const submit=()=>box().querySelector('button')!
  const item=(index:number)=>box().querySelectorAll<HTMLInputElement>('input[type="checkbox"]')[index]
  await render(chat([build('1234abcd1')]))
  expect(box()?.textContent).toContain('检查入口可见')
  expect(host.querySelector('[data-merge-action]')).toBeNull()
  await act(async()=>item(0).click())
  expect(submit().disabled).toBe(true)
  await act(async()=>item(1).click())
  expect(submit().disabled).toBe(false)
  const same = build('1234abcd1')
  await render(chat([{...same,workbenchCheck:{...same.workbenchCheck!,settingsHash:'changed'}}]))
  expect(item(0).checked).toBe(false)
  expect(submit().disabled).toBe(true)
  await render(chat([{...same,workbenchCheck:{status:'pending',revision:'1234abcd1',detail:'检查设置已变化，请重新验证此版本。'},
    finalReview:{verdict:'pass',summary:'旧配置结论',ref:astra,issues:[],stale:true}}]))
  const historical=host.querySelector<HTMLDetailsElement>('details.turn-review.stale')!
  expect(historical.querySelector('summary')?.textContent).toContain('原终审已过期')
  expect(historical.textContent).toContain('旧配置结论')
  expect(historical.open).toBe(false)
  expect(host.querySelector('.turn-answer')?.textContent ?? '').not.toContain('旧配置结论')
  expect(box()).toBeNull()
  expect(host.textContent).toContain('检查设置已变化')
  expect(host.querySelector('[data-merge-action]')).toBeNull()
  await render(chat([same]))
  await act(async()=>item(0).click())
  await act(async()=>item(1).click())
  expect(submit().disabled).toBe(false)
  await render(chat([build('1234abcd2')]))
  expect(item(0).checked).toBe(false)
  expect(submit().disabled).toBe(true)
  expect(api.approveWorkbench).not.toHaveBeenCalled()
  await act(async()=>item(1).click())
  await act(async()=>item(0).click())
  await act(async()=>submit().click())
  expect(api.approveWorkbench).toHaveBeenCalledExactlyOnceWith('first','1234abcd2')
  for (const reviewMode of ['single','dual'] as const) {
    await render(chat([{...build('updated'),reviewMode}]))
    expect(box()).toBeNull()
  }
  const old=build('old')
  await render(chat([{...old,workbench:{base:'base',head:'new'}}]))
  expect(box()).toBeNull()
})
