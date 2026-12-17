import { msg } from '../../shared/locale'
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import type { RepoGitDiffSection, RepoGitEntry, RepoGitStashEntry, RepoGitStatus } from '../../shared/repoGit'
import type { WorkbenchText } from '../../shared/workbench'
import { highlight, langForPath } from './codeHighlight'
import { Icon } from './icons'
import { cleanError, timeAgo } from './ui'
import { diffRows } from './WorkbenchFiles'
import './repo-git.css'

/**
 * The project folder's own Git state on the 改动 page: what is staged, changed, untracked or in conflict there,
 * and its stashes. Staged files or local files that overlap a round's changes block its merge, so this is where
 * the user clears them: stage, unstage, or stash and later restore. Nothing here discards local work.
 */
export default function RepoGitPanel(props: RepoGitPanelProps) {
  // Older builds and tests that stub only part of the bridge have no repository reads: show nothing.
  if (typeof window === 'undefined' || typeof window.baton?.repoGitStatus !== 'function') return null
  return <Panel {...props}/>
}

interface RepoGitPanelProps {
  jobId: string
  /** Opened at once on the project scope, where a blocked merge sends the user; a one-line summary elsewhere. */
  defaultOpen: boolean
  /** Paths named by the current merge blockers, marked so the user sees which files to clear. */
  blockedPaths?: ReadonlySet<string>
  /** Something that should trigger a fresh read, such as the round's status after a merge. */
  revision?: string
}

type Section = RepoGitDiffSection
type Preview = { path: string; section: Section; nonce: number }

const STATUS_LABEL: Record<RepoGitEntry['status'], string> = {
  get M() { return msg('修改') }, get A() { return msg('新增') }, get D() { return msg('删除') }, get R() { return msg('重命名') }, get C() { return msg('复制') }, get T() { return msg('类型变化') }, get '?'() { return msg('未跟踪') }, get U() { return msg('冲突') }
}

/** Both sides of a rename: Git needs the old path too to unstage or stash it as one change. */
const pathsOf = (entry: RepoGitEntry) => [entry.path, ...(entry.originalPath ? [entry.originalPath] : [])]

function stashTime(entry: RepoGitStashEntry) {
  const at = entry.createdAt ? Date.parse(entry.createdAt) : NaN
  return Number.isFinite(at) ? timeAgo(at) : undefined
}

function Panel({ jobId, defaultOpen, blockedPaths, revision }: RepoGitPanelProps) {
  const [open, setOpen] = useState(defaultOpen)
  const [status, setStatus] = useState<RepoGitStatus>()
  const [loadError, setLoadError] = useState('')
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [preview, setPreview] = useState<Preview>()
  const [note, setNote] = useState<string | null>(null)
  const id = useId()
  const live = useRef(true)
  useEffect(() => { live.current = true; return () => { live.current = false } }, [])

  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      const next = await window.baton.repoGitStatus(jobId)
      if (!live.current) return
      setStatus(next)
      setLoadError('')
    } catch (err) {
      if (live.current) setLoadError(cleanError(err))
    } finally {
      if (live.current) setLoading(false)
    }
  }, [jobId])
  useEffect(() => { void refresh() }, [refresh, revision])

  // A preview stays open only while its file is still in that section; a write may have moved it.
  useEffect(() => {
    if (!preview || !status) return
    if (!status[preview.section].some(e => e.path === preview.path)) setPreview(undefined)
  }, [status])

  /** Runs one write, keeps the panel from a second click meanwhile, and shows the state Git reports back. */
  async function write(run: () => Promise<RepoGitStatus>) {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const next = await run()
      if (!live.current) return
      setStatus(next)
      setPreview(p => p && { ...p, nonce: p.nonce + 1 })
      return true
    } catch (err) {
      if (!live.current) return
      setError(cleanError(err))
      // A failed stash pop or stage can still have changed something: show what Git now has.
      void refresh()
    } finally {
      if (live.current) setBusy(false)
    }
  }

  const counts = status && [
    status.unmerged.length && msg('冲突 ') + status.unmerged.length,
    status.staged.length && msg('已暂存 ') + status.staged.length,
    status.unstaged.length && msg('未暂存 ') + status.unstaged.length,
    status.untracked.length && msg('未跟踪 ') + status.untracked.length,
    status.stashes.length && msg('储藏 ') + status.stashes.length
  ].filter(Boolean).join(' · ')
  const local = status ? status.staged.length + status.unstaged.length + status.untracked.length : 0
  const changed = status ? local + status.unmerged.length : 0
  const attention = !!status && (status.staged.length > 0 || status.operationInProgress || status.unmerged.length > 0)
  const locked = !!status?.operationInProgress
  const branch = status ? status.detached ? msg('分离 HEAD') : status.branch || msg('未知分支') : ''

  function stashAll() {
    const message = note?.trim()
    void write(() => window.baton.repoGitStash(jobId, message ? { message } : undefined)).then(ok => { if (ok) setNote(null) })
  }

  return <section className={'rg' + (open ? ' open' : '') + (attention ? ' attention' : '')} aria-label={msg("主仓库 Git 状态")}>
    <div className="rg-head">
      <button type="button" className="rg-toggle" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}
        title={open ? msg('收起主仓库状态') : msg('展开主仓库的暂存区与储藏')}>
        <Icon name="chevron" size={12} className="rg-caret"/>
        <b>{msg("主仓库")}</b>
        {status && <span className="rg-branch" title={status.detached ? msg('当前不在任何分支上') : msg('主仓库当前分支')}>{branch}</span>}
        <span className="rg-counts">{loadError && !status ? msg('无法读取主仓库状态')
          : !status ? msg('正在读取…') : locked ? msg('有未完成的 Git 操作') + (counts ? ' · ' + counts : '') : counts || msg('工作区干净')}</span>
      </button>
      {open && <button type="button" className="wb-tool" aria-label={msg("刷新主仓库状态")} title={msg("重新读取主仓库状态")} disabled={loading}
        onClick={() => void refresh()}><Icon name="retry" size={13}/></button>}
    </div>
    {open && <div className="rg-body" id={id}>
      {error && <p className="rg-error" role="alert">{error}</p>}
      {!status ? <p className={'wb-notice' + (loadError ? ' wb-error' : '')} role="status">{loadError || msg('正在读取主仓库状态…')}</p> : <>
        {locked && <div className="rg-warning" role="note">
          <Icon name="info" size={14}/>
          <p><b>{msg("主仓库有未完成的 Git 操作")}</b>
            {!!status.operationMarkers?.length && <>{msg("（")}{status.operationMarkers.join(msg("、"))}{msg("）")}</>}
            {status.unmerged.length > 0 && <>{msg("，")}{status.unmerged.length} {msg("个文件有未解决的冲突")}</>}{msg("。 请先在终端或编辑器中完成或中止它（如")} <code>git merge --abort</code>{msg("），储藏与恢复已暂停。")}</p>
        </div>}
        {!changed ? <p className="rg-clean" role="status"><Icon name="check" size={13}/>{msg("主仓库工作区干净，无本地改动。")}</p> : <>
          {local > 0 && <div className="rg-toolbar">
            <span>{changed} {msg("个文件有改动")}</span>
            {note !== null && <input className="rg-note" aria-label={msg("储藏备注")} placeholder={msg("备注（可留空）")} maxLength={120} value={note} autoFocus
              onChange={e => setNote(e.target.value)} onKeyDown={e => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); stashAll() }
                // Esc clears the note rather than closing the panel.
                if (e.key === 'Escape') { e.stopPropagation(); setNote(null) }
              }}/>}
            <button type="button" className="wb-btn" aria-expanded={note !== null} disabled={busy || locked}
              onClick={() => setNote(note === null ? '' : null)}>{note === null ? msg('加备注') : msg('不加备注')}</button>
            <button type="button" className="wb-btn" disabled={busy || locked} title={msg("把已暂存、未暂存和未跟踪的改动都存进一条储藏记录，之后可以恢复")}
              onClick={stashAll}><Icon name="download" size={12}/>{msg("储藏全部本地改动")}</button>
          </div>}
          {status.unmerged.length > 0 && <Group title={msg("未合并冲突")} tone="bad" entries={status.unmerged}
            hint={msg("在编辑器中解决冲突后，再暂存这些文件以完成合并。")} blockedPaths={blockedPaths}/>}
          {status.staged.length > 0 && <Group title={msg("已暂存")} tone="warn" section="staged" entries={status.staged} blockedPaths={blockedPaths}
            preview={preview} jobId={jobId} onPreview={setPreview}
            actions={<button type="button" className="wb-btn" disabled={busy} onClick={() => void write(() => window.baton.repoGitUnstage(jobId))}>{msg("全部取消暂存")}</button>}
            rowActions={entry => <>
              <button type="button" className="wb-btn" disabled={busy} aria-label={msg('取消暂存：') + entry.path}
                onClick={() => void write(() => window.baton.repoGitUnstage(jobId, pathsOf(entry)))}>{msg("取消暂存")}</button>
              <button type="button" className="wb-btn" disabled={busy || locked} aria-label={msg('仅储藏此文件：') + entry.path}
                onClick={() => void write(() => window.baton.repoGitStash(jobId, { paths: pathsOf(entry) }))}>{msg("仅储藏此文件")}</button>
            </>}/>}
          {status.unstaged.length > 0 && <Group title={msg("未暂存")} section="unstaged" entries={status.unstaged} blockedPaths={blockedPaths}
            preview={preview} jobId={jobId} onPreview={setPreview}
            actions={<>
              <button type="button" className="wb-btn" disabled={busy}
                onClick={() => void write(() => window.baton.repoGitStage(jobId, status.untracked.length ? status.unstaged.map(e => e.path) : undefined))}>{msg("全部暂存")}</button>
              <button type="button" className="wb-btn" disabled={busy || locked}
                onClick={() => void write(() => window.baton.repoGitStash(jobId, { paths: status.unstaged.flatMap(pathsOf) }))}>{msg("全部储藏")}</button>
            </>}
            rowActions={entry => <>
              <button type="button" className="wb-btn" disabled={busy} aria-label={msg('暂存：') + entry.path}
                onClick={() => void write(() => window.baton.repoGitStage(jobId, [entry.path]))}>{msg("暂存")}</button>
              <button type="button" className="wb-btn" disabled={busy || locked} aria-label={msg('储藏：') + entry.path}
                onClick={() => void write(() => window.baton.repoGitStash(jobId, { paths: [entry.path] }))}>{msg("储藏")}</button>
            </>}/>}
          {status.untracked.length > 0 && <Group title={msg("未跟踪")} section="untracked" entries={status.untracked} blockedPaths={blockedPaths}
            preview={preview} jobId={jobId} onPreview={setPreview}
            actions={<button type="button" className="wb-btn" disabled={busy}
              onClick={() => void write(() => window.baton.repoGitStage(jobId, status.unstaged.length ? status.untracked.map(e => e.path) : undefined))}>{msg("全部暂存")}</button>}
            rowActions={entry => <>
              <button type="button" className="wb-btn" disabled={busy} aria-label={msg('暂存：') + entry.path}
                onClick={() => void write(() => window.baton.repoGitStage(jobId, [entry.path]))}>{msg("暂存")}</button>
              <button type="button" className="wb-btn" disabled={busy || locked} aria-label={msg('储藏：') + entry.path}
                onClick={() => void write(() => window.baton.repoGitStash(jobId, { paths: [entry.path] }))}>{msg("储藏")}</button>
            </>}/>}
        </>}
        {status.stashes.length > 0 && <section className="rg-group rg-stashes" aria-label={msg("储藏记录")}>
          <header className="rg-group-head"><b>{msg("储藏记录")}</b><small>{status.stashes.length}</small></header>
          <ul>{status.stashes.map(entry => <li key={entry.ref} className="rg-stash">
            <code>{entry.ref}</code>
            <span className="rg-stash-message" title={entry.message}>{entry.message}</span>
            {stashTime(entry) && <small>{stashTime(entry)}</small>}
            <button type="button" className="wb-btn" disabled={busy || locked} aria-label={msg('恢复储藏：') + entry.ref}
              title={msg("把这条储藏的改动放回主仓库，成功后删除这条记录；有冲突时记录保留")}
              onClick={() => void write(() => window.baton.repoGitStashPop(jobId, entry.ref))}>{msg("恢复")}</button>
          </li>)}</ul>
        </section>}
        {status.truncated && <p className="wb-notice">{msg("文件较多，仅列出前一部分。")}</p>}
      </>}
    </div>}
  </section>
}

function Group({ title, tone, section, entries, hint, blockedPaths, actions, rowActions, preview, jobId, onPreview }: {
  title: string; tone?: 'warn' | 'bad'; section?: Section; entries: RepoGitEntry[]; hint?: string; blockedPaths?: ReadonlySet<string>
  actions?: ReactNode; rowActions?: (entry: RepoGitEntry) => ReactNode
  preview?: Preview; jobId?: string; onPreview?: (preview: Preview | undefined) => void
}) {
  return <section className={'rg-group' + (tone ? ' ' + tone : '')} aria-label={title}>
    <header className="rg-group-head"><b>{title}</b><small>{entries.length}</small>{actions && <span className="rg-group-actions">{actions}</span>}</header>
    {hint && <p className="rg-hint">{hint}</p>}
    <ul>{entries.map(entry => {
      const showing = !!section && preview?.section === section && preview.path === entry.path
      const blocking = !!blockedPaths && pathsOf(entry).some(p => blockedPaths.has(p))
      const name = <>
        <span className={'wb-status s' + entry.status} title={STATUS_LABEL[entry.status]}>{entry.status}</span>
        <FileName entry={entry}/>
        {blocking && <span className="rg-blocking" title={msg("这个文件阻止了本轮合并")}>{msg("阻塞合并")}</span>}
      </>
      return <li key={entry.path} className={'rg-row' + (showing ? ' on' : '')}>
        <div className="rg-line">
          {section ? <button type="button" className="rg-file" aria-expanded={showing} title={msg('查看差异：') + entry.path}
            onClick={() => onPreview?.(showing ? undefined : { path: entry.path, section, nonce: 0 })}>{name}</button>
            : <span className="rg-file">{name}</span>}
          {rowActions && <span className="rg-actions">{rowActions(entry)}</span>}
        </div>
        {showing && jobId && <DiffPreview jobId={jobId} preview={preview!} onClose={() => onPreview?.(undefined)}/>}
      </li>
    })}</ul>
  </section>
}

/** The name first and its folder dimmed; a rename shows where it came from. */
function FileName({ entry }: { entry: RepoGitEntry }) {
  const cut = entry.path.lastIndexOf('/')
  return <span className="wb-filename rg-name">
    <b>{entry.path.slice(cut + 1)}</b>
    {entry.originalPath ? <i title={entry.originalPath + ' → ' + entry.path}>{entry.originalPath} → {entry.path}</i>
      : cut > 0 && <i>{entry.path.slice(0, cut)}</i>}
  </span>
}

const LIMIT = 400

function DiffPreview({ jobId, preview, onClose }: { jobId: string; preview: Preview; onClose: () => void }) {
  const [state, setState] = useState<{ data?: WorkbenchText; error?: string }>({})
  const [limit, setLimit] = useState(LIMIT)
  const { path, section, nonce } = preview
  useEffect(() => {
    let live = true
    setState({})
    window.baton.repoGitDiff(jobId, path, section).then(data => { if (live) setState({ data }) },
      err => { if (live) setState({ error: cleanError(err) }) })
    return () => { live = false }
  }, [jobId, path, section, nonce])
  const rows = useMemo(() => diffRows(state.data?.text ?? ''), [state.data?.text])
  const lang = langForPath(path)
  return <div className="rg-diff" role="region" aria-label={path + msg(' 的差异')}>
    <div className="rg-diff-head">
      <small>{section === 'staged' ? msg('已暂存的改动') : section === 'unstaged' ? msg('未暂存的改动') : msg('新文件内容')}</small>
      <button type="button" className="wb-tool" aria-label={msg("关闭差异")} title={msg("关闭差异")} onClick={onClose}><Icon name="close" size={13}/></button>
    </div>
    {state.error ? <p className="wb-notice wb-error" role="status">{state.error}</p>
      : !state.data ? <p className="wb-notice" role="status">{msg("正在读取差异…")}</p>
      : !rows.length ? <p className="wb-notice">{msg("没有可显示的逐行改动。")}</p> : <>
        <div className="wb-lines rg-lines">{rows.slice(0, limit).map((row, i) => <div key={i} className={'wb-line wb-' + row.kind}
          data-old-line={row.oldLine} data-new-line={row.newLine}>
          {row.kind === 'hunk' || row.kind === 'meta' ? <span>{row.text}</span> : <>
            <span className="wb-gutter">{row.oldLine}</span><span className="wb-gutter">{row.newLine}</span>
            <code>{row.text[0]}{highlight(row.text.slice(1), lang).map((part, j) => typeof part === 'string' ? part
              : <span key={j} className={'syntax-' + part.ink}>{part.text}</span>)}</code></>}
        </div>)}</div>
        {rows.length > limit && <button type="button" className="wb-more" onClick={() => setLimit(n => n + LIMIT)}>{msg("展开后续行")}</button>}
        {state.data.truncated && <p className="wb-notice">{msg("差异过大，仅显示开头。")}</p>}
      </>}
  </div>
}

/** Paths a blocked merge names among the blockers this panel can clear: staged files and overlapping local files. */
export function repoBlockedPaths(blockers: readonly { reason: string; items: { path: string; relatedPath?: string;
  local?: { path: string; originalPath?: string } }[] }[] | undefined): ReadonlySet<string> | undefined {
  const groups = blockers?.filter(g => g.reason === 'staged-changes' || g.reason === 'path-overlap')
  if (!groups?.length) return
  return new Set(groups.flatMap(g => g.items.flatMap(item =>
    [item.path, item.relatedPath, item.local?.path, item.local?.originalPath].filter((p): p is string => !!p))))
}
