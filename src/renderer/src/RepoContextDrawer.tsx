import { msg, formatLocale } from '../../shared/locale'
import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent } from 'react'
import type { RepoContextMode, RepoContextSnapshot } from '../../shared/types'
import { formatRepoContextPrompt } from '../../shared/repoContext'
import { Icon } from './icons'
import { cleanError, timeAgo } from './ui'
import { useCopied } from './useCopied'
import './repo-context.css'

const MODE_OPTIONS: { value: RepoContextMode; label: string; short: string; desc: string }[] = [
  { value: 'off', get label() { return msg('不附带') }, short: '', get desc() { return msg('仅在此抽屉查看，不注入消息') } },
  { value: 'local', get label() { return msg('仅本地 Git') }, get short() { return msg('本地') }, get desc() { return msg('附带主仓分支、未提交改动与本地最近提交') } },
  { value: 'remote', get label() { return msg('含远端与 PR') }, get short() { return msg('含远端') }, get desc() { return msg('附带本地现场、远端最近提交与 GitHub Open PR') } }
]

export interface RepoContextDrawerProps {
  repoPath: string
  conversationId?: string
  mode: RepoContextMode
  onModeChange: (next: RepoContextMode) => void
  /** When set, attachment controls are disabled and the drawer remains read-only preview/copy only. */
  attachDisabledReason?: string
  align?: 'left' | 'right'
  /** Render inside the workbench instead of the new-conversation popover. */
  embedded?: boolean
}

/**
 * Live host-side repository snapshot drawer (branch, HEAD, dirty counts, remote commits, GitHub Open PRs)
 * plus per-message attachment mode selector. Hidden where the bridge has no `getRepoContext`.
 */
export default function RepoContextDrawer(props: RepoContextDrawerProps) {
  if (typeof window === 'undefined' || typeof window.baton?.getRepoContext !== 'function') return null
  return <RepoContextPanel {...props}/>
}

function RepoContextPanel({ repoPath, conversationId, mode, onModeChange, attachDisabledReason, align = 'right', embedded = false }: RepoContextDrawerProps) {
  const [open, setOpen] = useState(false)
  const expanded = embedded || open
  const [previewRemote, setPreviewRemote] = useState(false)
  const [snapshot, setSnapshot] = useState<RepoContextSnapshot>()
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [copied, copy] = useCopied()
  const wrap = useRef<HTMLDivElement>(null)
  const toggle = useRef<HTMLButtonElement>(null)
  const reqId = useRef(0)
  const live = useRef(true)
  const id = useId()

  const attachDisabled = !!attachDisabledReason
  const effectiveMode: RepoContextMode = attachDisabled ? 'off' : mode
  const includeRemote = attachDisabled ? previewRemote : mode === 'remote'

  useEffect(() => {
    live.current = true
    return () => { live.current = false }
  }, [])

  // Reset cached snapshot when switching projects or conversations so stale repo data never flashes.
  useEffect(() => {
    reqId.current++
    setSnapshot(undefined)
    setError('')
    setLoading(false)
  }, [repoPath, conversationId])

  const load = useCallback(async (remote: boolean, forceRefresh = false) => {
    const seq = ++reqId.current
    setLoading(true)
    setError('')
    try {
      const next = await window.baton.getRepoContext({
        repoPath,
        ...(conversationId && { conversationId }),
        includeRemote: remote,
        ...(forceRefresh && { forceRefresh: true })
      })
      if (live.current && reqId.current === seq) setSnapshot(next)
    } catch (err) {
      if (live.current && reqId.current === seq) setError(cleanError(err))
    } finally {
      if (live.current && reqId.current === seq) setLoading(false)
    }
  }, [repoPath, conversationId])

  useEffect(() => {
    if (!expanded) return
    void load(includeRemote, false)
  }, [expanded, includeRemote, load])

  useEffect(() => {
    if (embedded || !open) return
    const outside = (e: Event) => {
      if (!wrap.current?.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', outside)
    return () => document.removeEventListener('pointerdown', outside)
  }, [open, embedded])

  function close() {
    setOpen(false)
    toggle.current?.focus({ preventScroll: true })
  }

  function onPanelKeyDown(e: KeyboardEvent) {
    if (e.key !== 'Escape') return
    e.preventDefault()
    e.stopPropagation()
    close()
  }

  const activeMeta = MODE_OPTIONS.find(o => o.value === effectiveMode) ?? MODE_OPTIONS[0]
  const dirtyTotal = snapshot
    ? snapshot.dirty.staged + snapshot.dirty.unstaged + snapshot.dirty.untracked + snapshot.dirty.unmerged
    : 0
  const alerts: string[] = []
  if (snapshot?.warnings.length) alerts.push(...snapshot.warnings)
  if (snapshot?.remote?.fetchError && !alerts.includes(snapshot.remote.fetchError)) alerts.push(msg('远端刷新：') + snapshot.remote.fetchError)
  if (snapshot?.pullRequests?.error && !alerts.includes(snapshot.pullRequests.error)) alerts.push(msg('PR 查询：') + snapshot.pullRequests.error)

  return <div className={'repo-ctx' + (embedded ? ' embedded' : align === 'left' ? ' align-left' : '')} ref={wrap}>
    {!embedded && <button type="button" ref={toggle}
      className={'repo-ctx-toggle' + (open ? ' on' : '') + (effectiveMode !== 'off' ? ' attached' : '')}
      aria-expanded={open} aria-controls={id} aria-haspopup="dialog"
      aria-label={msg('仓库现场') + (activeMeta.short ? msg("：") + activeMeta.short : '')}
      title={attachDisabledReason
        ? msg('查看宿主只读仓库现场（') + attachDisabledReason + msg("）")
        : effectiveMode !== 'off' ? msg('查看仓库现场（下条消息将附带：') + activeMeta.label + msg("）") : msg('查看宿主只读仓库现场，或选择随消息附带')}
      onClick={() => open ? close() : setOpen(true)}>
      <Icon name="merge" size={13}/>
      <span>{msg("仓库现场")}</span>
      {activeMeta.short && <span className="repo-ctx-badge">{activeMeta.short}</span>}
    </button>}
    {expanded && <section className="repo-ctx-panel" id={id} role={embedded ? 'region' : 'dialog'} aria-label={msg("仓库现场")} onKeyDown={embedded ? undefined : onPanelKeyDown}>
      <header className="repo-ctx-head">
        <b>{msg("仓库现场")}</b>
        {snapshot && <span className="repo-ctx-time" title={new Date(snapshot.collectedAt).toLocaleString(formatLocale())}>
          {timeAgo(snapshot.collectedAt)}
        </span>}
        {!embedded && <button type="button" className="wb-tool repo-ctx-close" aria-label={msg("关闭仓库现场")} title={msg("关闭（Esc）")} onClick={close}>
          <Icon name="close" size={14}/>
        </button>}
      </header>
      <div className="repo-ctx-controls">
        <span className="repo-ctx-control-label">{msg("本次附带")}</span>
        <div className="repo-ctx-modes" role="radiogroup" aria-label={msg("本次附带仓库现场")}>
          {MODE_OPTIONS.map(opt => <button key={opt.value} type="button" role="radio"
            aria-checked={effectiveMode === opt.value} disabled={attachDisabled}
            title={attachDisabledReason ?? opt.desc}
            className={effectiveMode === opt.value ? 'on' : undefined}
            onClick={() => { if (!attachDisabled) onModeChange(opt.value) }}>
            {opt.label}
          </button>)}
        </div>
        {attachDisabledReason && <div className="repo-ctx-attach-disabled">
          <p className="repo-ctx-attach-note" role="note">{attachDisabledReason}</p>
          <label className="repo-ctx-remote-preview">
            <input type="checkbox" checked={previewRemote} onChange={e => setPreviewRemote(e.target.checked)}/>
            <span>{msg("预览远端与 PR")}</span>
          </label>
        </div>}
      </div>
      <div className="repo-ctx-body">
        {error && <p className="repo-ctx-error" role="alert">{error}</p>}
        {alerts.length > 0 && <div className="repo-ctx-warn" role="status">
          {alerts.map((msg, i) => <p key={i}>{msg}</p>)}
        </div>}
        {loading && !snapshot ? <p className="repo-ctx-empty" role="status">{msg("正在读取仓库现场…")}</p> : snapshot ? <>
          <section className="repo-ctx-section" aria-label={msg("主仓状态")}>
            <h4>{msg("主仓")}</h4>
            <div className="repo-ctx-kv">
              <span className="repo-ctx-branch">{snapshot.branch || 'HEAD'}</span>
              {snapshot.headSha && <code className="repo-ctx-sha">{snapshot.headSha}</code>}
              {snapshot.headSubject && <span className="repo-ctx-subject">{snapshot.headSubject}</span>}
            </div>
            {snapshot.upstream && <p className="repo-ctx-meta">{msg("上游")} <code>{snapshot.upstream}</code>
              {snapshot.ahead !== undefined && <> {msg("· 领先")} {snapshot.ahead} {msg("/ 落后")} {snapshot.behind ?? 0}</>}
            </p>}
            <p className="repo-ctx-meta">{msg("未提交：")}{dirtyTotal === 0 ? msg('工作区干净') : msg("暂存 {0} · 未暂存 {1} · 未跟踪 {2}", snapshot.dirty.staged, snapshot.dirty.unstaged, snapshot.dirty.untracked) +
                (snapshot.dirty.unmerged > 0 ? msg(" · 冲突 {0}", snapshot.dirty.unmerged) : '')}
            </p>
            {snapshot.dirty.samplePaths.length > 0 && <ul className="repo-ctx-paths" aria-label={msg("未提交改动样例路径")}>
              {snapshot.dirty.samplePaths.map(path => <li key={path}><code>{path}</code></li>)}
            </ul>}
          </section>

          {snapshot.worktree && <section className="repo-ctx-section" aria-label={msg("对话工作副本")}>
            <h4>{msg("对话工作副本")}</h4>
            <div className="repo-ctx-kv">
              <span className="repo-ctx-branch">{snapshot.worktree.branch}</span>
              <code className="repo-ctx-sha">{snapshot.worktree.headSha}</code>
              <span className="repo-ctx-meta">{msg("未提交")} {snapshot.worktree.dirtyCount} {msg("项")}</span>
            </div>
          </section>}

          {snapshot.recentCommits.length > 0 && <section className="repo-ctx-section" aria-label={msg("本地最近提交")}>
            <h4>{msg("本地最近提交")}</h4>
            <ul className="repo-ctx-commits">
              {snapshot.recentCommits.slice(0, 5).map(c => <li key={c.sha}>
                <code>{c.sha}</code><span>{c.subject}</span>
              </li>)}
            </ul>
          </section>}

          {snapshot.remote && <section className="repo-ctx-section" aria-label={msg("远端最近提交")}>
            <h4>{msg("远端近况")}<small>{snapshot.remote.fetched ? msg('已刷新') : msg('仅本机跟踪引用')}{snapshot.remote.remoteRef ? ' · ' + snapshot.remote.remoteRef : ''}</small>
            </h4>
            {snapshot.remote.commits.length > 0 ? <ul className="repo-ctx-commits">
              {snapshot.remote.commits.slice(0, 5).map(c => <li key={c.sha}>
                <code>{c.sha}</code><span>{c.subject}</span>
              </li>)}
            </ul> : <p className="repo-ctx-empty">{msg("暂无远端提交记录。")}</p>}
          </section>}

          {snapshot.pullRequests && <section className="repo-ctx-section" aria-label="GitHub Open PR">
            <h4>GitHub Open PR <small>{snapshot.pullRequests.repo}</small></h4>
            {snapshot.pullRequests.items.length > 0 ? <ul className="repo-ctx-prs">
              {snapshot.pullRequests.items.map(pr => <li key={pr.number}>
                <span className="repo-ctx-pr-num">#{pr.number}</span>
                {pr.draft && <span className="repo-ctx-pr-draft">{msg("草稿")}</span>}
                <span className="repo-ctx-pr-title">{pr.title}</span>
                <code className="repo-ctx-pr-ref">{pr.headRef} → {pr.baseRef}</code>
              </li>)}
            </ul> : <p className="repo-ctx-empty">{snapshot.pullRequests.error ? msg('未能读取 Open PR（见上方提示）。') : msg('当前没有 Open PR。')}</p>}
          </section>}

          {!includeRemote && !snapshot.remote && !snapshot.pullRequests && <p className="repo-ctx-hint">
            {attachDisabled ? msg('勾选上方「预览远端与 PR」可刷新远端最近提交与 GitHub Open PR。') : msg('切换到「含远端与 PR」可刷新远端最近提交与 GitHub Open PR。')}
          </p>}
        </> : !error && <p className="repo-ctx-empty">{msg("暂无仓库现场数据。")}</p>}
      </div>
      <footer className="repo-ctx-foot">
        <button type="button" className="turn-action" disabled={loading}
          onClick={() => void load(includeRemote, true)}>
          <Icon name="retry" size={13}/>{loading ? msg('刷新中…') : msg('立即刷新')}
        </button>
        <button type="button" className="turn-action" disabled={!snapshot}
          onClick={() => { if (snapshot) copy(formatRepoContextPrompt(snapshot)) }}>
          <Icon name={copied ? 'check' : 'copy'} size={13}/>{copied ? msg('已复制摘要') : msg('复制摘要')}
        </button>
      </footer>
    </section>}
  </div>
}

/** Removable composer pill shown above the bottom bar when repo context is attached to the next message. */
export function RepoContextAttachedChip({ mode, disabled, onRemove }: {
  mode: RepoContextMode
  disabled?: boolean
  onRemove: () => void
}) {
  if (mode === 'off') return null
  const label = mode === 'remote' ? msg('仓库现场 · 含远端') : msg('仓库现场 · 本地')
  return <div className="repo-ctx-attached" role="group" aria-label={msg("随消息附带的仓库现场")}>
    <span className="mention-ref repo-ctx-chip"
      title={mode === 'remote' ? msg('发送时将附带本地 Git、远端最近提交与 Open PR 摘要') : msg('发送时将附带本地 Git 仓库现场摘要')}>
      <Icon name="merge" size={12}/>
      <span className="mention-ref-title">{label}</span>
      <button type="button" className="mention-ref-remove" aria-label={msg("移除附带的仓库现场")} disabled={disabled}
        onMouseDown={e => e.preventDefault()} onClick={onRemove}>
        <Icon name="close" size={11}/>
      </button>
    </span>
  </div>
}
