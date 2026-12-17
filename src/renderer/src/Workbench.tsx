import { useLocale } from './LocaleProvider'
import { msg } from '../../shared/locale'
import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react'
import type { JobInfo, Strategy, SubtaskInfo } from '../../shared/types'
import type { ConversationFile } from '../../shared/conversationFiles'
import AcceptancePanel from './AcceptancePanel'
import type { WorkbenchScope } from '../../shared/workbench'
import { Icon, type IconName } from './icons'
import { SUB_STATUS_LABEL, type Models } from './ui'
import { TaskOwner, TaskTree, type TaskFocus } from './TaskTree'
import { usePref, WorkbenchChanges, WorkbenchFiles, type FileTabStore, type OpenFile } from './WorkbenchFiles'
import DiscussionTree from './DiscussionTree'
import DiscussionSummary, { type DiscussionView } from './DiscussionSummary'
import DiscussionReferences from './DiscussionReferences'
import ConversationFiles from './ConversationFiles'
import MergeBar from './MergeBar'
import RepoGitPanel, { repoBlockedPaths } from './RepoGitPanel'
import { useMerge } from './useMerge'
import type { SnippetPreviewData } from './SnippetPreview'
import { RunRecords } from './JobView'
import { DiscussionRecords } from './ConsensusView'
import { isChatReply } from './ManualChatReply'
import SideQuestionPanel from './BtwOverlay'
import type { SideQuestionsController } from './sideQuestionsStore'
import RepoContextDrawer, { type RepoContextDrawerProps } from './RepoContextDrawer'
import ConversationMemoryPanel, { type MemoryBriefController } from './ConversationMemoryPanel'
import './workbench.css'

export type WorkbenchTab = 'changes' | 'tasks' | 'files' | 'records' | 'btw' | 'repo' | 'memory'
export type FileView = 'conversation' | 'project'
type TabInfo = { id: WorkbenchTab; name: string; icon: IconName }
const BTW_TAB: TabInfo = { id: 'btw', get name() { return msg('侧问') }, icon: 'chat' }
const CONTEXT_TABS: TabInfo[] = [
  { id: 'repo', get name() { return msg('仓库现场') }, icon: 'merge' },
  { id: 'memory', get name() { return msg('记忆简报') }, icon: 'list' }
]

/**
 * Each mode's pages keep their order, followed by conversation-wide side questions and context.
 * A discussion changes no code, so its first page holds the conclusion; a chat reply shows files and side questions.
 */
export function panelTabs(job: JobInfo): TabInfo[] {
  if (isChatReply(job)) return [{ id: 'files', name: msg('文件'), icon: 'folder' }, BTW_TAB, ...CONTEXT_TABS]
  if (job.manualChat && ['review','merged','discarded'].includes(job.status))
    return [{id:'changes',name:msg('改动'),icon:'diff'}, {id:'files',name:msg('文件'),icon:'folder'}, BTW_TAB, ...CONTEXT_TABS]
  const discussion = job.mode === 'consensus'
  return [
    discussion ? { id: 'changes', name: msg('结论'), icon: 'sparkles' } : { id: 'changes', name: msg('改动'), icon: 'diff' },
    { id: 'tasks', name: msg('进度'), icon: discussion ? 'users' : 'board' },
    { id: 'files', name: msg('文件'), icon: 'folder' },
    { id: 'records', name: msg('记录'), icon: 'list' },
    BTW_TAB,
    ...CONTEXT_TABS
  ]
}

/**
 * A round waiting to merge whose draft can still change: its files can be saved and a file's changes undone.
 * Mirrors the main process check, which has the final say.
 */
export function editableReview(job: JobInfo) {
  return job.status === 'review' && job.mode !== 'consensus' && job.permissionMode !== 'plan' && !job.mergeIntent && !job.discardPending
    && !job.chatWorkspace?.supersededBy && !job.chatWorkspace?.closed && !!job.worktreePath && !!job.workbench?.base
}

function lastAttempt(task: SubtaskInfo) {
  return task.attempts.findLast(a => a.result !== 'skipped')
}

/** The tasks tab says how many subtasks are running, or else how many this round has. */
function TabBadge({ job }: { job: JobInfo }) {
  if (job.mode === 'consensus') {
    const opinions = job.consensus?.opinions ?? []
    const answering = opinions.filter(o => o.status === 'running').length
    if (answering) return <span className="wb-tab-badge live" title={answering + msg(' 个模型正在作答')}><i/>{answering}</span>
    if (job.status === 'running' && opinions.some(o => o.followUps?.some(f => f.status === 'running')))
      return <span className="wb-tab-badge live" title={msg("一个模型正在回答点名追问")}><i/>{msg("追问中")}</span>
    if (job.status === 'running') return <span className="wb-tab-badge live" title={msg("主导模型正在汇总")}><i/>{msg("汇总中")}</span>
    return opinions.length ? <span className="wb-tab-badge">{opinions.length}</span> : null
  }
  const running = job.subtasks.filter(s => s.status === 'running' || s.status === 'verifying').length
  if (running) return <span className="wb-tab-badge live" title={running + msg(' 个子任务正在运行')}><i/>{running}</span>
  return job.subtasks.length ? <span className="wb-tab-badge">{job.subtasks.length}</span> : null
}

const MIN_WIDTH = 320, CHAT_ROOM = 360

/** Drag the left edge to widen the panel; arrow keys do the same and a double click goes back to the default width. */
function ResizeHandle({ width, onWidth, label }: { width: number | null; onWidth: (width: number | null) => void; label: string }) {
  const ref = useRef<HTMLDivElement>(null)
  const panel = () => ref.current?.parentElement
  const fit = (w: number) => {
    const room = (panel()?.parentElement?.clientWidth ?? 1200) - CHAT_ROOM
    return Math.round(Math.max(MIN_WIDTH, Math.min(w, room)))
  }
  return <div ref={ref} className="wb-resize" role="separator" aria-orientation="vertical" aria-label={label}
    aria-valuenow={width ?? undefined} aria-valuemin={MIN_WIDTH} tabIndex={0} title={msg("拖动调整宽度，双击恢复默认")}
    onPointerDown={e => {
      const aside = panel()
      if (!aside || e.button !== 0) return
      e.preventDefault()
      const right = aside.getBoundingClientRect().right, handle = e.currentTarget
      handle.setPointerCapture(e.pointerId)
      document.body.classList.add('wb-resizing')
      const move = (ev: PointerEvent) => onWidth(fit(right - ev.clientX))
      const stop = () => {
        handle.removeEventListener('pointermove', move)
        handle.removeEventListener('pointerup', stop)
        handle.removeEventListener('pointercancel', stop)
        document.body.classList.remove('wb-resizing')
      }
      handle.addEventListener('pointermove', move)
      handle.addEventListener('pointerup', stop)
      handle.addEventListener('pointercancel', stop)
    }}
    onDoubleClick={() => onWidth(null)}
    onKeyDown={e => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
      e.preventDefault()
      onWidth(fit((panel()?.getBoundingClientRect().width ?? 420) + (e.key === 'ArrowLeft' ? 40 : -40)))
    }}/>
}

/**
 * Side or full-screen size of the right-hand panel and its width, shared by the workbench and the files panel
 * that takes its place. Ctrl+Shift+F switches size wherever focus is.
 */
export function usePanelSize() {
  const [size, setSize] = usePref<'side' | 'full'>('baton.workbench.size', 'side')
  const [savedWidth, setSavedWidth] = usePref<string>('baton.workbench.width', '')
  const full = size === 'full', width = Number(savedWidth) || null
  const toggleFull = () => setSize(full ? 'side' : 'full')
  const toggleRef = useRef(toggleFull)
  toggleRef.current = toggleFull
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || !e.shiftKey || e.altKey || e.isComposing || e.key.toLowerCase() !== 'f') return
      e.preventDefault()
      toggleRef.current()
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [])
  return { full, width, setSize, toggleFull, setWidth: (w: number | null) => setSavedWidth(w ? String(w) : '') }
}

/** The right-hand panel frame: drag to resize, full screen, Esc to leave full screen and then close. */
export function PanelShell({ panel, id, label, className, title, subtitle, closeLabel, resizeLabel, asideRef, onClose, children }: {
  panel: ReturnType<typeof usePanelSize>; id: string; label: string; className?: string
  title: string; subtitle: ReactNode; closeLabel: string; resizeLabel: string
  asideRef?: RefObject<HTMLElement | null>; onClose: () => void; children: ReactNode
}) {
  const { full, width } = panel
  const fullLabel = full ? msg('退出全屏（Esc）') : msg('全屏查看（Ctrl+Shift+F）')
  return <aside ref={asideRef} className={'wb' + (full ? ' full' : '') + (className ? ' ' + className : '')} id={id} aria-label={label}
    style={!full && width ? { '--wb-width': width + 'px' } as CSSProperties : undefined} onKeyDown={e => {
      if (e.key !== 'Escape' || e.nativeEvent.isComposing || e.keyCode === 229) return
      e.preventDefault()
      e.stopPropagation()
      if (full) panel.setSize('side')
      else onClose()
    }}>
    {!full && <ResizeHandle width={width} onWidth={panel.setWidth} label={resizeLabel}/>}
    <header className="wb-head"><div><h2>{title}</h2>{subtitle}</div>
      <div className="wb-head-tools">
        <button className="icon-btn" type="button" title={fullLabel} aria-label={full ? msg('退出全屏') : msg('全屏查看')} aria-pressed={full}
          onClick={panel.toggleFull}><Icon name={full ? 'shrink' : 'expand'} size={15}/></button>
        <button className="icon-btn" type="button" title={closeLabel} aria-label={closeLabel} onClick={onClose}><Icon name="close" size={16}/></button>
      </div>
    </header>
    {children}
  </aside>
}

export default function Workbench({ job, turns, tab: requested, value, models, strategies = [], files = [], fileView = 'project', onFileView,
  onTab, onScope, onJump, onInspectTask, onClose, linkedFile, previewSnippet, onClearPreview,
  conversationBusy = false, onExecute, onLocateOpinion, compareRequest, onCompareHandled, focusTask, onFocusHandled, sideQuestions, repoContext, memoryBrief }: {
  job: JobInfo; turns: JobInfo[]; tab: WorkbenchTab; value: string; models: Models | null
  strategies?: Strategy[]
  /** The conversation's own files, and which file list the 文件 page shows. */
  files?: ConversationFile[]; fileView?: FileView; onFileView?: (view: FileView) => void
  linkedFile?: OpenFile
  previewSnippet?: SnippetPreviewData; onClearPreview?: () => void
  onTab: (tab: WorkbenchTab) => void; onScope: (value: string) => void; onJump: (job: JobInfo) => void
  onInspectTask: (id: string) => void; onClose: () => void
  /** Discussion only: whether the conversation is busy, how to act on the conclusion, and how to open an answer in the conversation. */
  conversationBusy?: boolean; onExecute?: () => void; onLocateOpinion?: (streamId: string) => void
  /** Set when the conversation asked for the side-by-side comparison; cleared through onCompareHandled. */
  compareRequest?: number; onCompareHandled?: () => void
  /** A subtask the 进度 page should open, scroll to and highlight; cleared through onFocusHandled. */
  focusTask?: TaskFocus; onFocusHandled?: () => void
  /** Conversation-scoped `/btw` controller owned by ConversationPane so round switches never cancel requests. */
  sideQuestions?: SideQuestionsController
  repoContext?: RepoContextDrawerProps
  memoryBrief?: MemoryBriefController
}) {
  const discussion = job.mode === 'consensus'
  const chat = isChatReply(job)
  const tabs = panelTabs(job)
  const tab = tabs.some(t => t.id === requested) ? requested : tabs[0].id
  // A chat reply has no draft or snapshot of its own to browse, so its 文件 page lists the conversation's files.
  const shownFiles: FileView = chat && !linkedFile ? 'conversation' : fileView
  const snapshot = job.consensus?.snapshotCommit
  const [discussionView, setDiscussionView] = useState<DiscussionView>('summary')
  const [openFile, setOpenFile] = useState<{ path: string; nonce: number }>()
  // Open file tabs and unsaved drafts per scope, kept while the panel is open so pages and scopes can be switched.
  const tabStore = useRef<FileTabStore>(new Map()).current
  const round = turns.findIndex(turn => turn.id === job.id) + 1
  const task = job.subtasks.find(s => s.id === value)
  const attempt = task && lastAttempt(task)
  const isProject = value === 'project', isJob = value === 'job'
  const live = isProject || (isJob ? ['planning', 'running'].includes(job.status) : !!task && ['running', 'verifying'].includes(task.status))
  // Re-read when a live checkout becomes a stored result (or is cleaned up after a failed run).
  const revision = isJob ? [job.status, job.worktreePath, job.workbench?.head].join('/')
    : task && [task.status, attempt?.n, attempt?.worktreePath, attempt?.workbench?.head].join('/')
  const scope = useMemo<WorkbenchScope>(() => isProject || isJob ? { jobId: job.id, target: isProject ? 'project' : 'job' }
    : { jobId: job.id, target: 'subtask', subtaskId: value }, [job.id, value, isProject, isJob, revision])
  const reviewDraft = isJob && editableReview(job)
  // The project folder and a waiting candidate's draft accept saves; subtask attempts and stored results stay read-only.
  const editable = isProject || reviewDraft
  const sourceKey = value + '/' + (attempt?.n ?? '')
  const projectName = job.repoPath.split(/[\\/]/).filter(Boolean).pop()
  const panel = usePanelSize()
  // Staged or overlapping local files named by a blocked merge: the project's Git panel marks them.
  const mergeBlock = useMerge(job).blocked
  useLocale()
  const blockedPaths = useMemo(() => repoBlockedPaths(mergeBlock?.blockers), [mergeBlock])
  const { full, setSize } = panel
  const aside = useRef<HTMLElement>(null)
  useEffect(() => {
    aside.current?.querySelector('[role="tab"][aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }, [tab])
  // 并排对比 from the conversation: open the comparison, going full screen when the side panel is too narrow for columns.
  useEffect(() => {
    if (compareRequest === undefined) return
    setDiscussionView('compare')
    if (!full && (aside.current?.getBoundingClientRect().width ?? 0) < 720) setSize('full')
    onCompareHandled?.()
  }, [compareRequest])
  const btwTab = tab === 'btw'
  const contextTab = tab === 'repo' || tab === 'memory'
  const projectFiles = tab === 'files' && shownFiles === 'project'
  // The scope picker applies to pages that read a checkout: the project files, and a dispatch round's changes.
  const scoped = !btwTab && (projectFiles || (tab === 'changes' && !discussion))
  return <PanelShell panel={panel} asideRef={aside} id="conversation-workbench" label={msg("对话面板")} className={discussion ? 'discussion' : undefined}
    title={msg('第 {0} 轮', round)} subtitle={<span title={job.repoPath}>{projectName} · {job.title}</span>}
    closeLabel={msg("关闭面板")} resizeLabel={msg("调整面板宽度")} onClose={onClose}>
    <div role="tablist" aria-label={msg("面板标签")} className="wb-tabs">{tabs.map((item, i) =>
      <button key={item.id} id={'wb-tab-' + item.id} type="button" role="tab" aria-controls="wb-content" aria-selected={tab === item.id}
        tabIndex={tab === item.id ? 0 : -1} onClick={() => onTab(item.id)} onKeyDown={e => {
          const next = e.key === 'ArrowRight' ? (i + 1) % tabs.length : e.key === 'ArrowLeft' ? (i + tabs.length - 1) % tabs.length
            : e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : -1
          if (next < 0) return
          e.preventDefault()
          onTab(tabs[next].id)
          document.getElementById('wb-tab-' + tabs[next].id)?.focus()
        }}><Icon name={item.icon} size={14}/>{item.name}
        {item.id === 'tasks' && <TabBadge job={job}/>}
        {item.id === 'changes' && !discussion && !!job.changedFiles?.length && <span className="wb-tab-badge">{job.changedFiles.length}</span>}
        {item.id === 'files' && files.length > 0 && <span className="wb-tab-badge">{files.length}</span>}
        {item.id === 'repo' && repoContext && !repoContext.attachDisabledReason && repoContext.mode !== 'off' &&
          <span className="wb-tab-badge" title={msg("下条消息将附带仓库现场")}>{repoContext.mode === 'remote' ? msg('含远端') : msg('本地')}</span>}
        {item.id === 'memory' && memoryBrief && <>
          {memoryBrief.pinned > 0 && <span className="memory-count" aria-label={memoryBrief.pinned + msg(' 条固定约束')}>{memoryBrief.pinned}</span>}
          {(memoryBrief.refreshing || memoryBrief.behind) && <i className={'memory-dot' + (memoryBrief.refreshing ? ' live' : ' behind')}
            role="img" aria-label={memoryBrief.refreshing ? msg('记忆正在提炼') : msg('有新的对话尚未提炼')}/>}
        </>}
        {item.id === 'btw' && sideQuestions && (sideQuestions.busy
          ? <span className="wb-tab-badge live" title={msg("侧问正在回答")}><i/>{msg("回答中")}</span>
          : sideQuestions.savedCount > 0 ? <span className="wb-tab-badge">{sideQuestions.savedCount}</span> : null)}
      </button>)}</div>
    <div className="wb-controls">
      {!btwTab && !contextTab && turns.length > 1 && !chat && <label><span>{msg("轮次")}</span><select aria-label={msg("面板轮次")} value={job.id} onChange={e => {
        const next = turns.find(turn => turn.id === e.target.value)
        if (next) onJump(next)
      }}>{turns.map((turn, i) => <option key={turn.id} value={turn.id}>{msg("第")} {i + 1} {msg("轮 ·")} {turn.title}</option>)}</select></label>}
      {tab === 'files' && (!chat || linkedFile || previewSnippet) && <div className="wb-seg" role="group" aria-label={msg("文件范围")}>
        <button type="button" aria-pressed={!previewSnippet && shownFiles === 'conversation'} onClick={() => { onClearPreview?.(); onFileView?.('conversation') }}>{msg("会话文件 ·")} {files.length}</button>
        <button type="button" aria-pressed={!previewSnippet && shownFiles === 'project'} onClick={() => { onClearPreview?.(); onFileView?.('project') }}>{msg("项目文件")}</button>
      </div>}
      {scoped && !chat && <label><span>{msg("范围")}</span><select aria-label={msg("查看范围")} value={value} onChange={e => onScope(e.target.value)}>
        <option value="project">{msg("项目工作目录")}</option>
        <option value="job">{discussion ? (snapshot ? msg('讨论快照（') + snapshot.slice(0, 7) + msg("）") : msg('讨论工作树')) : msg('整轮任务')}</option>
        {!task && !isJob && !isProject && <option value={value} disabled>{msg("子任务已移除")}</option>}
        {!discussion && !!job.subtasks.length && <optgroup label={msg("子任务")}>{job.subtasks.map(s => <option key={s.id} value={s.id}>{s.title}</option>)}</optgroup>}
      </select></label>}
      {scoped && task && <div className="wb-attribution"><TaskOwner task={task} job={job} models={models}/>
        <span className={'badge sub ' + task.status}>{SUB_STATUS_LABEL[task.status]}</span></div>}
      {scoped && attempt && attempt.n > 1 && <p>{msg("第 {0} 次尝试", attempt.n)}</p>}
      {tab === 'changes' && !discussion && isJob && job.subtasks.length > 0 && <p>{msg("显示已汇入本轮的改动。进行中的改动可在「进度」中查看。")}</p>}
    </div>
    <div key={btwTab ? 'btw' : sourceKey + '/' + shownFiles} id="wb-content" role="tabpanel" aria-labelledby={'wb-tab-' + tab} className={'wb-content' + (contextTab ? ' wb-context-content' : '')}>
      {tab === 'repo' ? (repoContext && typeof window !== 'undefined' && typeof window.baton?.getRepoContext === 'function'
        ? <RepoContextDrawer {...repoContext} embedded/> : <p className="wb-notice">{msg("当前环境暂不支持仓库现场。")}</p>)
        : tab === 'memory' ? (memoryBrief ? <ConversationMemoryPanel brief={memoryBrief}/> : <p className="wb-notice">{msg("当前环境暂不支持记忆简报。")}</p>)
        : btwTab ? (sideQuestions ? <SideQuestionPanel side={sideQuestions} models={models}/> : <p className="wb-notice">{msg("当前对话暂不支持侧问。")}</p>)
        : discussion && tab === 'tasks' ? <DiscussionTree job={job} models={models} conversationBusy={conversationBusy}
          onLocate={id => onLocateOpinion?.(id)} onSnapshot={() => { onScope('job'); onFileView?.('project'); onTab('files') }}/>
        : discussion && tab === 'changes' ? <DiscussionSummary job={job} models={models} conversationBusy={conversationBusy} full={full}
          view={discussionView} onView={setDiscussionView} onExecute={() => onExecute?.()}
          onFullCompare={() => { setDiscussionView('compare'); setSize('full') }}/>
        : tab === 'records' ? (discussion ? <DiscussionRecords job={job} models={models}/> : <RunRecords job={job} models={models} strategies={strategies}/>)
        : tab === 'tasks' ? <><AcceptancePanel job={job}/><TaskTree job={job} turns={turns} models={models} onInspect={onInspectTask} onJump={onJump}
          focus={focusTask} onFocusHandled={onFocusHandled}/></>
        : tab === 'files' && previewSnippet ? <WorkbenchFiles scope={scope} live={live} editable={editable} store={tabStore}
          snippet={previewSnippet} onCloseSnippet={() => onClearPreview?.()}/>
        : tab === 'files' && shownFiles === 'conversation' ? <ConversationFiles turns={turns} files={files} models={models} onJump={onJump}/>
        : tab === 'files' && discussion ? <>
          <DiscussionReferences job={job} models={models} onOpen={path => setOpenFile({ path, nonce: Date.now() })}/>
          <WorkbenchFiles scope={scope} live={live} editable={editable} store={tabStore} open={openFile}/></>
        : tab === 'files' ? <WorkbenchFiles scope={scope} live={live} editable={editable} store={tabStore} open={isProject ? linkedFile : undefined}/>
        : <><MergeBar job={job} onHandleRepo={isProject ? undefined : () => onScope('project')}/>
          <RepoGitPanel jobId={job.id} defaultOpen={isProject} blockedPaths={blockedPaths} revision={job.status}/>
          <WorkbenchChanges scope={scope} live={live} canRevert={reviewDraft}/></>}
    </div>
  </PanelShell>
}
