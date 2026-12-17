// @vitest-environment happy-dom
import { act, useState, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { BatonApi, JobInfo, ModelConnection, RepoContextSnapshot, Settings, Strategy } from '../../shared/types'
import { formatRepoContextPrompt } from '../../shared/repoContext'
import { AvailabilityContext } from './AvailabilityBar'
import Composer from './Composer'
import ConversationPane from './ConversationPane'
import type { WorkbenchTab } from './Workbench'
import ConversationTurn from './ConversationTurn'
import RepoContextDrawer from './RepoContextDrawer'
import SettingsDialog from './SettingsDialog'
import { chatDraftKey, clearDraft, newDraftKey } from './composerDrafts'
import type { Models } from './ui'

const codexRef = { agent: 'codex', model: 'astra@high' }
const claudeRef = { agent: 'claude', model: 'sonnet' }
const agyRef = { agent: 'agy', model: 'neon' }
const ossRef = { agent: 'codex-oss', model: 'local-coder' }

const models: Models = {
  codex: [{ id: codexRef.model, label: '6.2 Astra · high', provider: 'openai', protocol: 'codex-cli', tier: 'strong' }],
  claude: [{ id: claudeRef.model, label: 'Sonnet', provider: 'anthropic', protocol: 'claude-cli', tier: 'strong' }],
  agy: [{ id: agyRef.model, label: 'Neon', provider: 'google', protocol: 'antigravity-cli', tier: 'strong' }],
  'codex-oss': [{ id: ossRef.model, label: 'Local Coder', provider: 'openai', protocol: 'codex-cli', tier: 'mid' }]
}

const connections: ModelConnection[] = [
  { id: 'codex', name: 'Codex', provider: 'openai', protocol: 'codex-cli', tierCount: 3, models: [{ id: codexRef.model, label: '6.2 Astra', level: 'high', enabled: true }] },
  { id: 'claude', name: 'Claude', provider: 'anthropic', protocol: 'claude-cli', tierCount: 3, models: [{ id: claudeRef.model, label: 'Sonnet', level: 'high', enabled: true }] },
  { id: 'agy', name: 'Antigravity', provider: 'google', protocol: 'antigravity-cli', tierCount: 1, models: [{ id: agyRef.model, label: 'Neon', level: 'single', enabled: true }] },
  { id: 'codex-oss', name: 'Codex OSS', provider: 'openai', protocol: 'codex-cli', args: ['--oss'], tierCount: 1, models: [{ id: ossRef.model, label: 'Local Coder', level: 'single', enabled: true }] }
]

const balanced = {
  id: 'balanced', name: '均衡', description: '默认策略', planner: codexRef, reviewer: claudeRef,
  ladders: { easy: [codexRef], medium: [codexRef], hard: [codexRef], design: [codexRef] }
} as unknown as Strategy

const makeSettings = (over: Partial<Settings> = {}): Settings => ({
  activeStrategyId: balanced.id, maxParallel: 2, repos: {}, ...over
})

const repoPath = 'C:/work/shop'
const baseChat: JobInfo = {
  id: 'turn-1', title: '开始聊天', prompt: '你好', mode: 'manual', manual: codexRef, manualChat: true,
  chatPermissionApplied: true, permissionMode: 'auto', status: 'answered', repoPath, createdAt: 1,
  branch: '', baseBranch: 'main', worktreePath: '', subtasks: []
}

const localSnapshot: RepoContextSnapshot = {
  collectedAt: Date.now(),
  repoRoot: repoPath,
  branch: 'main',
  headSha: '912145b',
  headSubject: 'Merge Wave 6A backend',
  upstream: 'origin/main',
  ahead: 1,
  behind: 0,
  dirty: { staged: 1, unstaged: 2, untracked: 1, unmerged: 0, samplePaths: ['src/renderer/src/Composer.tsx', 'src/renderer/src/WebSearchChip.tsx'] },
  worktree: { branch: 'baton/turn-1', headSha: '912145b', dirtyCount: 1 },
  recentCommits: [{ sha: '912145b', subject: 'Merge Wave 6A backend', date: '2026-12-02' }],
  warnings: []
}

const remoteSnapshot: RepoContextSnapshot = {
  ...localSnapshot,
  remote: {
    fetched: true,
    remoteRef: 'origin/main',
    commits: [{ sha: '912145b', subject: 'Wave 6A backend', date: '2026-12-02' }],
    fetchError: 'origin fetch 已降级，使用本地缓存'
  },
  pullRequests: {
    repo: '8ATREX8/Baton',
    items: [{ number: 89, title: 'Wave 6B UI', headRef: 'feature/wave6b', baseRef: 'main', draft: true, updatedAt: '2026-12-02T08:00:00Z', url: 'https://github.com/8ATREX8/Baton/pull/89' }],
    error: '未登录 GitHub，仅展示部分信息'
  },
  warnings: ['远端仅保留最近 5 条提交']
}

let api: Record<string, ReturnType<typeof vi.fn>>, host: HTMLDivElement, root: Root, clipboardWrite: ReturnType<typeof vi.fn>

beforeEach(() => {
  clearDraft(newDraftKey(repoPath))
  clearDraft(chatDraftKey(baseChat.id))
  clipboardWrite = vi.fn().mockResolvedValue(undefined)
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: clipboardWrite }, configurable: true })
  api = {
    checkFolder: vi.fn<BatonApi['checkFolder']>().mockResolvedValue({ exists: true, git: true }),
    run: vi.fn<BatonApi['run']>().mockResolvedValue(baseChat),
    followUp: vi.fn<BatonApi['followUp']>().mockResolvedValue({ ...baseChat, id: 'turn-2' }),
    cancel: vi.fn<BatonApi['cancel']>().mockResolvedValue(undefined),
    fetchUrlSnapshots: vi.fn<BatonApi['fetchUrlSnapshots']>(),
    getRepoContext: vi.fn<BatonApi['getRepoContext']>().mockImplementation(async req => req.includeRemote ? remoteSnapshot : localSnapshot),
    getEvents: vi.fn<BatonApi['getEvents']>().mockResolvedValue([]),
    onTaskEvent: vi.fn<BatonApi['onTaskEvent']>().mockReturnValue(() => {}),
    getDiff: vi.fn<BatonApi['getDiff']>().mockResolvedValue([]),
    inspectProjectRules: vi.fn<BatonApi['inspectProjectRules']>().mockResolvedValue({ enabled: true, sources: [], preview: '', totalChars: 0, truncated: false }),
    updateConversationModel: vi.fn<BatonApi['updateConversationModel']>().mockResolvedValue(baseChat)
  }
  vi.stubGlobal('baton', api)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  clearDraft(newDraftKey(repoPath))
  clearDraft(chatDraftKey(baseChat.id))
  localStorage.clear()
  vi.unstubAllGlobals()
})

const render = (node: ReactNode) => act(async () => root.render(node))
const input = () => host.querySelector('textarea')!
const click = (el: Element) => act(async () => (el as HTMLElement).click())
const button = (label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)
const byText = (text: string) => Array.from(host.querySelectorAll('button')).find(b => b.textContent?.trim() === text)
async function type(value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input(), value)
    input().dispatchEvent(new Event('input', { bubbles: true }))
  })
}
async function press(el: Element, key: string) {
  await act(async () => { el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })) })
}

const renderHome = (over: Partial<Settings> = {}, key?: string) => render(
  <Composer key={key} repo={repoPath} models={models} connections={connections} strategies={[balanced]}
    settings={makeSettings(over)} onPickRepo={vi.fn()} onCreatedProject={vi.fn()} onStarted={vi.fn()} onOpenSettings={vi.fn()}/>
)

const withAvailability = (node: ReactNode) => (
  <AvailabilityContext.Provider value={{ connections, rows: [], checked: true, error: '', update: vi.fn() }}>
    {node}
  </AvailabilityContext.Provider>
)

function Pane({ turns, defaultRepoContext }: { turns: JobInfo[]; defaultRepoContext?: 'off' | 'local' | 'remote' }) {
  const [tab, setTab] = useState<WorkbenchTab | null>(null)
  return <ConversationPane turns={turns} location={null} models={models} strategies={[balanced]} connections={connections}
    defaultRepoContext={defaultRepoContext} workbenchTab={tab} onWorkbenchTab={setTab} onSent={vi.fn()} onJump={vi.fn()}/>
}
const renderPane = (turns: JobInfo[] = [baseChat], defaultRepoContext?: 'off' | 'local' | 'remote') => render(
  withAvailability(<Pane turns={turns} defaultRepoContext={defaultRepoContext}/>)
)

it('聊天模式粘贴公网 URL 显示非阻塞网页快照提示，点击抓取加入待发附件，直接 Enter 发送不被阻断', async () => {
  const url = 'https://docs.example/guide'
  const snap = { name: '网页快照-docs.example-1.md', mimeType: 'text/markdown', data: new TextEncoder().encode('# Guide'), sourceUrl: url }
  api.fetchUrlSnapshots.mockResolvedValue([{ ok: true, url, attachment: snap }])

  localStorage.setItem('baton.mode', 'manual')
  await renderHome()
  await type('请看 ' + url)

  expect(host.textContent).toContain('沙盒聊天默认不直连外网，可由 Baton 抓取一次作为只读附件')
  expect(byText('抓取网页作为附件')).toBeDefined()
  expect(byText('抓取网页作为共享附件')).toBeUndefined()

  // Clicking fetch adds snapshot to pending attachments without submitting.
  await click(byText('抓取网页作为附件')!)
  expect(api.fetchUrlSnapshots).toHaveBeenCalledTimes(1)
  expect(api.run).not.toHaveBeenCalled()
  expect(host.querySelector('[aria-label="待发送附件"]')?.textContent).toContain(snap.name)
  expect(byText('抓取网页作为附件')).toBeUndefined()

  // Remove snapshot and verify failure still never blocks plain Enter send.
  await click(button('移除 ' + snap.name)!)
  api.fetchUrlSnapshots.mockResolvedValue([{ ok: false, url, reason: 'timeout', message: '连接超时' }])
  await click(byText('抓取网页作为附件')!)
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('连接超时')
  await press(input(), 'Enter')
  expect(api.run).toHaveBeenCalledTimes(1)
  expect(api.fetchUrlSnapshots).toHaveBeenCalledTimes(2)
})

it('联网搜索整合进权限菜单，仅聊天模式显示，持久保留跨对话/跨模型偏好并仅在生效时透传给 run 与 followUp', async () => {
  const permTrigger = () => host.querySelector<HTMLButtonElement>('.permission-trigger')!
  const webRadios = () => [...host.querySelectorAll<HTMLButtonElement>('.permission-web-section [role="menuitemradio"]')]

  // Auto and consensus modes never show a standalone web-search chip or the permission web-search section.
  localStorage.setItem('baton.mode', 'auto')
  await renderHome({}, 'mode-auto')
  expect(host.querySelector('.web-search-chip')).toBeNull()
  expect(permTrigger().getAttribute('aria-label')).toBe('权限模式：自动')
  await click(permTrigger())
  expect(host.querySelector('.permission-web-section')).toBeNull()

  localStorage.setItem('baton.mode', 'consensus')
  await renderHome({}, 'mode-consensus')
  expect(host.querySelector('.web-search-chip')).toBeNull()

  // Chat mode with Codex: no standalone chip; permission menu exposes 4 permissions + divider + off / cached / live.
  localStorage.setItem('baton.mode', 'manual')
  localStorage.setItem('baton.manual', 'codex:' + codexRef.model)
  await renderHome({}, 'mode-codex')
  expect(host.querySelector('.web-search-chip')).toBeNull()
  expect(permTrigger().getAttribute('aria-label')).toBe('权限模式：自动')
  expect(permTrigger().querySelector('.permission-web-badge')).toBeNull()
  await click(permTrigger())
  expect(host.querySelector('.permission-menu-sep')).not.toBeNull()
  expect(webRadios().map(r => r.querySelector('b')?.textContent)).toEqual(['关闭', '索引搜索（推荐）', '实时搜索'])
  await click(webRadios()[1]) // 索引搜索（推荐） -> cached
  expect(localStorage.getItem('baton.chatWebSearch')).toBe('cached')
  expect(permTrigger().classList.contains('running')).toBe(true)
  expect(permTrigger().querySelector('.permission-web-badge')).not.toBeNull()
  expect(permTrigger().title).toContain('权限：自动 · 联网：索引搜索')

  // Shift+Tab cycles only the 4 local permissions and never resets web search.
  await act(async () => {
    input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }))
  })
  expect(permTrigger().title).toContain('权限：手动确认 · 联网：索引搜索')
  expect(localStorage.getItem('baton.chatWebSearch')).toBe('cached')

  // Hint adapts when web search is enabled.
  await type('https://docs.example/ref')
  expect(host.textContent).toContain('已开启联网搜索')
  await click(button('发送')!)
  expect(api.run).toHaveBeenLastCalledWith(expect.objectContaining({ mode: 'manual', webSearch: 'cached' }))

  // Switching live from Codex (cached) to unsupported Antigravity clamps effective webSearch to off WITHOUT wiping localStorage.
  await click(button('模型')!)
  const agyGroup = Array.from(host.querySelectorAll<HTMLButtonElement>('.model-picker button'))
    .find(b => b.getAttribute('aria-expanded') === 'false' && b.textContent?.includes('agy'))
  if (agyGroup) await click(agyGroup)
  const agyOption = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="option"]'))
    .find(b => b.textContent?.includes('Neon'))
  expect(agyOption).toBeDefined()
  await click(agyOption!)
  expect(permTrigger().disabled).toBe(false)
  expect(permTrigger().querySelector('.permission-web-badge')).toBeNull()
  expect(permTrigger().getAttribute('aria-label')).toBe('权限模式：手动确认')
  expect(localStorage.getItem('baton.chatWebSearch')).toBe('cached')
  await click(permTrigger())
  expect(webRadios()).toHaveLength(0)
  expect(host.querySelector('.permission-web-note')?.textContent).toContain('网页快照')
  await click(permTrigger())
  await type('切到不支持的模型')
  await click(button('发送')!)
  expect(api.run.mock.calls.at(-1)![0]).not.toHaveProperty('webSearch')

  // Remounting on Claude with stored 'cached' automatically maps effective mode to 'live' without losing stored 'cached'.
  localStorage.setItem('baton.manual', 'claude:' + claudeRef.model)
  await renderHome({}, 'mode-claude')
  expect(permTrigger().classList.contains('running')).toBe(true)
  expect(permTrigger().title).toContain('联网：联网搜索')
  expect(localStorage.getItem('baton.chatWebSearch')).toBe('cached')
  await click(permTrigger())
  expect(webRadios().map(r => r.querySelector('b')?.textContent)).toEqual(['关闭', '联网搜索'])
  expect(webRadios()[1].getAttribute('aria-checked')).toBe('true')
  await click(permTrigger())
  await type('查询最新文档')
  await click(button('发送')!)
  expect(api.run).toHaveBeenLastCalledWith(expect.objectContaining({ mode: 'manual', webSearch: 'live' }))

  // Switching to auto mode never clears the saved chat web-search preference; switching back restores it.
  localStorage.setItem('baton.mode', 'auto')
  await renderHome({}, 'mode-auto-after')
  expect(localStorage.getItem('baton.chatWebSearch')).toBe('cached')
  await type('派单消息')
  await click(button('运行')!)
  expect(api.run.mock.calls.at(-1)![0]).not.toHaveProperty('webSearch')

  // Unsupported connections (Antigravity / Codex --oss): read-only note in permission menu, never sends webSearch.
  localStorage.setItem('baton.mode', 'manual')
  for (const [id, model] of [['agy', agyRef.model], ['codex-oss', ossRef.model]] as const) {
    localStorage.setItem('baton.manual', `${id}:${model}`)
    await renderHome({}, 'mode-' + id)
    expect(permTrigger().querySelector('.permission-web-badge')).toBeNull()
    await click(permTrigger())
    expect(host.querySelector('.permission-web-note')?.textContent).toContain('网页快照')
    await click(permTrigger())
    await type('离线消息')
    await click(button('发送')!)
    const lastReq = api.run.mock.calls.at(-1)![0]
    expect(lastReq).not.toHaveProperty('webSearch')
  }

  // Follow-up in ConversationPane: inherits saved 'cached'; turning it off sends exact 5 args; enabling 'live' sends 7th arg and persists.
  localStorage.setItem('baton.chatWebSearch', 'off')
  await renderPane([baseChat])
  expect(host.querySelector('.web-search-chip')).toBeNull()
  expect(permTrigger().getAttribute('aria-label')).toBe('权限模式：自动')
  await type('不联网追问')
  await click(button('发送')!)
  expect(api.followUp).toHaveBeenLastCalledWith(baseChat.id, '不联网追问', undefined, 'auto', true)
  expect(api.followUp.mock.calls.at(-1)).toHaveLength(5)

  await click(permTrigger())
  await click(webRadios()[2]) // 实时搜索 (live)
  expect(localStorage.getItem('baton.chatWebSearch')).toBe('live')
  expect(permTrigger().querySelector('.permission-web-badge')).not.toBeNull()
  await type('联网追问')
  await click(button('发送')!)
  expect(api.followUp).toHaveBeenLastCalledWith(baseChat.id, '联网追问', undefined, 'auto', true, undefined, { webSearch: 'live' })

  // Turn metadata badge shows when webSearch is set on a sent chat turn.
  await render(<ConversationTurn job={{ ...baseChat, webSearch: 'cached', repoContext: 'remote' }} models={models}
    strategies={[balanced]} conversationBusy={false} onExecute={vi.fn()} onInspectTask={vi.fn()} onInspectProjectChanges={vi.fn()}/>)
  expect(host.querySelector('.turn-meta-badge.web-search')?.textContent).toContain('索引搜索')
  expect(host.querySelector('.turn-meta-badge.repo-context')?.textContent).toContain('仓库现场 · 含远端')
})

it('仓库现场抽屉支持加载、切换含远端、强制刷新、复制摘要、附带胶囊与透传，缺接口时安全隐藏', async () => {
  // Missing IPC guard hides cleanly.
  delete api.getRepoContext
  await render(<RepoContextDrawer repoPath={repoPath} mode="off" onModeChange={vi.fn()}/>)
  expect(host.innerHTML).toBe('')

  // Restore IPC and test inside Composer without disturbing .composer-context text.
  api.getRepoContext = vi.fn<BatonApi['getRepoContext']>().mockImplementation(async req => req.includeRemote ? remoteSnapshot : localSnapshot)
  localStorage.setItem('baton.mode', 'auto')
  await renderHome()
  expect(host.querySelector('.composer-context')?.textContent).toBe('在项目中工作 · shop')

  await click(button('仓库现场')!)
  expect(api.getRepoContext).toHaveBeenCalledWith({ repoPath, includeRemote: false })
  expect(host.textContent).toContain('main')
  expect(host.textContent).toContain('领先 1 / 落后 0')
  expect(host.textContent).toContain('src/renderer/src/Composer.tsx')
  expect(host.textContent).toContain('baton/turn-1')

  // Switch to remote mode inside the drawer.
  await click(byText('含远端与 PR')!)
  expect(api.getRepoContext).toHaveBeenLastCalledWith({ repoPath, includeRemote: true })
  expect(host.textContent).toContain('#89')
  expect(host.textContent).toContain('Wave 6B UI')
  expect(host.textContent).toContain('草稿')
  expect(host.textContent).toContain('origin fetch 已降级')
  expect(host.textContent).toContain('未登录 GitHub')

  // Force refresh passes forceRefresh: true.
  await click(byText('立即刷新')!)
  expect(api.getRepoContext).toHaveBeenLastCalledWith({ repoPath, includeRemote: true, forceRefresh: true })

  // Copy summary copies formatRepoContextPrompt output.
  await click(byText('复制摘要')!)
  expect(clipboardWrite).toHaveBeenCalledWith(formatRepoContextPrompt(remoteSnapshot))
  expect(byText('已复制摘要')).toBeDefined()

  // Attached pill shows above composer bar and sends repoContext; removing clears it.
  expect(host.querySelector('.repo-ctx-attached')?.textContent).toContain('仓库现场 · 含远端')
  await type('检查当前仓库状态')
  await click(button('运行')!)
  expect(api.run).toHaveBeenLastCalledWith(expect.objectContaining({ repoContext: 'remote' }))
  expect(host.querySelector('.repo-ctx-attached')).toBeNull()

  // ConversationPane inherits project defaultRepoContext and allows removing for one turn.
  await renderPane([baseChat], 'local')
  expect(host.querySelector('.repo-ctx-attached')?.textContent).toContain('仓库现场 · 本地')
  await click(button('打开工作台')!)
  await click(host.querySelector('#wb-tab-repo')!)
  expect(api.getRepoContext).toHaveBeenLastCalledWith({ repoPath, conversationId: baseChat.id, includeRemote: false })
  expect(host.querySelector('#wb-content [role="dialog"], .chat-header .repo-ctx-toggle')).toBeNull()
  expect(host.querySelector('#wb-content .repo-ctx.embedded')).not.toBeNull()
  await click(byText('含远端与 PR')!)
  expect(api.getRepoContext).toHaveBeenLastCalledWith({ repoPath, conversationId: baseChat.id, includeRemote: true })
  expect(host.querySelector('#wb-content')?.textContent).toContain('Wave 6B UI')
  await click(byText('立即刷新')!)
  expect(api.getRepoContext).toHaveBeenLastCalledWith({ repoPath, conversationId: baseChat.id, includeRemote: true, forceRefresh: true })
  await click(byText('复制摘要')!)
  expect(clipboardWrite).toHaveBeenLastCalledWith(formatRepoContextPrompt(remoteSnapshot))
  await click(host.querySelector('#wb-tab-files')!)
  await click(host.querySelector('#wb-tab-repo')!)
  expect(host.querySelector('#wb-tab-repo .wb-tab-badge')?.textContent).toBe('含远端')
  await click(button('移除附带的仓库现场')!)
  expect(host.querySelector('.repo-ctx-attached')).toBeNull()
  await type('这次不附带')
  await click(button('发送')!)
  expect(api.followUp).toHaveBeenLastCalledWith(baseChat.id, '这次不附带', undefined, 'auto', true, undefined, { repoContext: 'off' })
})

it('仓库现场页加载失败可重试，关闭或切页不会留下独立弹层', async () => {
  api.getRepoContext.mockRejectedValueOnce(new Error('暂时无法读取仓库'))
  await renderPane()
  await click(button('打开工作台')!)
  await click(host.querySelector('#wb-tab-repo')!)
  expect(host.querySelector('#wb-content [role="alert"]')?.textContent).toBe('暂时无法读取仓库')
  expect(byText('复制摘要')?.disabled).toBe(true)
  await click(byText('立即刷新')!)
  expect(host.querySelector('#wb-content [role="alert"]')).toBeNull()
  expect(host.querySelector('#wb-content')?.textContent).toContain('main')
  await click(host.querySelector('#wb-tab-btw')!)
  expect(host.querySelector('.repo-ctx-panel')).toBeNull()
  await click(button('关闭面板')!)
  expect(host.querySelector('#conversation-workbench, .repo-ctx-panel')).toBeNull()
})

it('项目设置页可读写 defaultRepoContext，改回关闭时自动清理不写脏旧配置', async () => {
  const saved: Settings[] = []
  const onSave = vi.fn(async (s: Settings) => { saved.push(s) })
  await render(
    <SettingsDialog settings={makeSettings()} strategies={[balanced]} models={models} connections={connections}
      jobs={[]} onConnections={vi.fn()} repo={repoPath} onSave={onSave} onStrategies={vi.fn()}
      initialSection="project" onClose={vi.fn()}/>
  )

  const select = host.querySelector<HTMLSelectElement>('select[aria-label="默认附带仓库现场"]')!
  expect(select.value).toBe('off')

  // Switching to local and back to off without saving keeps the page clean (not dirty).
  await act(async () => {
    select.value = 'local'
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })
  expect(byText('保存')!.disabled).toBe(false)
  await act(async () => {
    select.value = 'off'
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })
  expect(byText('保存')!.disabled).toBe(true)

  await act(async () => {
    select.value = 'remote'
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })
  await click(byText('保存')!)
  expect(saved.at(-1)?.repos[repoPath]?.defaultRepoContext).toBe('remote')

  // Re-render with saved settings, then switch back to off -> field deleted cleanly.
  await render(
    <SettingsDialog settings={saved.at(-1)!} strategies={[balanced]} models={models} connections={connections}
      jobs={[]} onConnections={vi.fn()} repo={repoPath} onSave={onSave} onStrategies={vi.fn()}
      initialSection="project" onClose={vi.fn()}/>
  )
  const select2 = host.querySelector<HTMLSelectElement>('select[aria-label="默认附带仓库现场"]')!
  expect(select2.value).toBe('remote')
  await act(async () => {
    select2.value = 'off'
    select2.dispatchEvent(new Event('change', { bubbles: true }))
  })
  await click(byText('保存')!)
  expect(saved.at(-1)?.repos[repoPath]).not.toHaveProperty('defaultRepoContext')
})

it('重试失败或取消回合时保留原回合的联网搜索与仓库现场选项（含显式关闭），旧记录保持原参数个数', async () => {
  const failedOnline: JobInfo = {
    ...baseChat, id: 'turn-online', status: 'failed', error: '网络超时',
    webSearch: 'live', repoContext: 'remote'
  }
  await renderPane([failedOnline])
  await click(byText('重新发送')!)
  expect(api.followUp).toHaveBeenLastCalledWith(
    failedOnline.id, failedOnline.prompt, undefined, 'auto', true, undefined,
    { webSearch: 'live', repoContext: 'remote' }
  )

  // Explicit repoContext: 'off' must stay 'off' on retry even when the project default is 'local'.
  const failedExcluded: JobInfo = {
    ...baseChat, id: 'turn-off', status: 'cancelled',
    repoContext: 'off'
  }
  await renderPane([failedExcluded], 'local')
  await click(byText('重新发送')!)
  expect(api.followUp).toHaveBeenLastCalledWith(
    failedExcluded.id, failedExcluded.prompt, undefined, 'auto', true, undefined,
    { repoContext: 'off' }
  )

  // Legacy failed turn without webSearch/repoContext keeps 5-argument followUp arity.
  const failedLegacy: JobInfo = { ...baseChat, id: 'turn-legacy', status: 'failed', error: '失败' }
  await renderPane([failedLegacy])
  await click(byText('重新发送')!)
  expect(api.followUp).toHaveBeenLastCalledWith(failedLegacy.id, failedLegacy.prompt, undefined, 'auto', true)
  expect(api.followUp.mock.calls.at(-1)).toHaveLength(5)
})

it('讨论模式禁用仓库现场自动附带且不显示误导徽标，同时保留只读查看、远端预览与复制摘要', async () => {
  // Home composer in consensus mode with project defaultRepoContext: 'local'.
  localStorage.setItem('baton.mode', 'consensus')
  await renderHome({ repos: { [repoPath]: { checkCommand: '', linkNodeModules: true, defaultRepoContext: 'local' } } }, 'consensus-home')
  expect(host.querySelector('.repo-ctx-attached')).toBeNull()
  expect(button('仓库现场')).not.toBeNull()
  expect(button('仓库现场：本地')).toBeNull()

  await click(button('仓库现场')!)
  const modeRadios = [...host.querySelectorAll<HTMLButtonElement>('[role="radiogroup"] [role="radio"]')]
  expect(modeRadios).toHaveLength(3)
  expect(modeRadios.every(r => r.disabled)).toBe(true)
  expect(modeRadios[0].getAttribute('aria-checked')).toBe('true')
  expect(host.textContent).toContain('讨论模式暂不支持自动附带仓库现场')

  // Read-only remote preview and copy summary still work inside consensus mode.
  const previewToggle = host.querySelector<HTMLInputElement>('.repo-ctx-remote-preview input[type="checkbox"]')!
  await click(previewToggle)
  expect(api.getRepoContext).toHaveBeenLastCalledWith({ repoPath, includeRemote: true })
  await click(byText('复制摘要')!)
  expect(clipboardWrite).toHaveBeenCalledWith(formatRepoContextPrompt(remoteSnapshot))

  // Submitting consensus explicitly overrides project default to 'off' so backend never tags it 'local'.
  await type('架构怎么选？')
  await click(button('运行')!)
  expect(api.run).toHaveBeenLastCalledWith(expect.objectContaining({ mode: 'consensus', repoContext: 'off' }))

  // Without project defaultRepoContext, consensus omits repoContext completely.
  await renderHome({}, 'consensus-home-clean')
  await type('纯讨论问题')
  await click(button('运行')!)
  expect(api.run.mock.calls.at(-1)![0]).not.toHaveProperty('repoContext')

  // ConversationPane in consensus mode with defaultRepoContext: 'local' also hides attached pill and passes 'off'.
  const consensusTurn: JobInfo = {
    ...baseChat, id: 'disc-1', mode: 'consensus', manual: undefined, manualChat: undefined,
    leader: codexRef, repoContext: 'local', consensus: { opinions: [] }
  }
  await renderPane([consensusTurn], 'local')
  expect(host.querySelector('.repo-ctx-attached')).toBeNull()
  expect(host.querySelector('.turn-meta-badge.repo-context')).toBeNull()
  await click(button('打开工作台')!)
  await click(host.querySelector('#wb-tab-repo')!)
  expect([...host.querySelectorAll<HTMLButtonElement>('.repo-ctx-modes [role="radio"]')].every(radio => radio.disabled)).toBe(true)
  expect(host.querySelector('#wb-tab-repo .wb-tab-badge')).toBeNull()
  await click(host.querySelector('.repo-ctx-remote-preview input')!)
  expect(api.getRepoContext).toHaveBeenLastCalledWith({ repoPath, conversationId: consensusTurn.id, includeRemote: true })
  await click(byText('复制摘要')!)
  expect(clipboardWrite).toHaveBeenLastCalledWith(formatRepoContextPrompt(remoteSnapshot))
  await type('继续讨论')
  await click(button('发送')!)
  expect(api.followUp).toHaveBeenLastCalledWith(consensusTurn.id, '继续讨论', undefined, undefined, undefined, undefined, { repoContext: 'off' })

  // ConversationTurn never renders a repo-context badge on consensus turns.
  await render(withAvailability(<ConversationTurn job={consensusTurn} models={models} strategies={[balanced]} conversationBusy={false}
    onExecute={vi.fn()} onInspectTask={vi.fn()} onInspectProjectChanges={vi.fn()}/>))
  expect(host.querySelector('.turn-meta-badge.repo-context')).toBeNull()
})
