import { msg } from '../../shared/locale'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ApprovalRequest } from '../../shared/types'
import type { HistoryRow } from '../../shared/jobSync'
import { JOB_STATUS_LABEL, cleanError, timeAgo } from './ui'
import { Icon, ModeIcon } from './icons'
import { folderKey } from './projects'
import WindowedRows from './WindowedRows'
import { GROUP_LABEL, groupConversations, groupOf, isNeedDismissed, needReason, needTokens, waitsForMerge, pendingEdit,
  type DismissedNeeds, type GroupId } from './historyGroups'
import { useDismissedNeeds } from './hooks/useDismissedNeeds'
import { chatDraftKey, clearDraft, hasComposerDraft, useDraftBadgeVersion } from './composerDrafts'
import { clearSideQuestions } from './sideQuestionsStore'

type Scope = 'project' | 'all'
const SEARCH_DELAY_MS = 150
const enabledMenuItems = (menu: HTMLElement) => [...menu.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)')]
const isImeKey = (event: KeyboardEvent) => event.isComposing || event.keyCode === 229
const ACTIVE = ['queued', 'planning', 'running']
type Row = { group: GroupId; count: number } | { turns: HistoryRow[]; index: number }
const folderName = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() ?? path

/** Keep the menu inside the history scrollport so opening it never adds scrollable rows. */
function placeHistoryMenu(popup: HTMLDivElement) {
  const row = popup.parentElement
  if (!row) return
  const anchor = row.getBoundingClientRect()
  const scrollport = row.closest<HTMLElement>('.history-nav')
  const bounds = scrollport?.getBoundingClientRect()
  const gap = 2, inset = 4
  const top = Math.max(0, bounds?.top ?? 0) + inset
  const bottom = Math.min(window.innerHeight, bounds?.bottom ?? window.innerHeight) - inset
  const height = popup.scrollHeight + 2 * popup.clientTop
  const below = Math.max(0, Math.floor(bottom - anchor.bottom - gap))
  const above = Math.max(0, Math.floor(anchor.top - top - gap))
  const opensAbove = height > below && above > below
  const available = opensAbove ? above : below
  // In an unusually short sidebar, overlay the row rather than offering an unusably short strip.
  const overlay = available < 32 && height > available
  const maxHeight = overlay ? Math.max(0, Math.floor(bottom - top)) : available
  popup.style.maxHeight = maxHeight + 'px'
  popup.style.top = (overlay ? top - anchor.top : opensAbove ? -Math.min(height, maxHeight) - gap : anchor.height + gap) + 'px'
}

/**
 * The sidebar history: this project's conversations by default, searchable, with rename, archive and delete. What waits on
 * the user comes first, then what is running, then the rest by day.
 */
export default function ConversationList({ conversations, current, repo, onOpen, onDeleted, approvals = [],
  dismissedNeeds, onDismissNeed, onRestoreNeed }: {
  conversations: HistoryRow[][]; current?: HistoryRow[]; repo: string
  approvals?: ApprovalRequest[]
  dismissedNeeds?: DismissedNeeds
  onDismissNeed?: (id: string, tokens: readonly string[]) => void
  onRestoreNeed?: (id: string) => void
  onOpen: (turns: HistoryRow[]) => void; onDeleted: (turns: HistoryRow[]) => void
}) {
  const localNeeds = useDismissedNeeds(dismissedNeeds ? undefined : conversations)
  const dismissed = dismissedNeeds ?? localNeeds.dismissed
  const dismissNeedEntry = onDismissNeed ?? localNeeds.dismiss
  const restoreNeedEntry = onRestoreNeed ?? localNeeds.restore
  const [scope, setScope] = useState<Scope>(() => localStorage.getItem('baton.historyScope') === 'all' ? 'all' : 'project')
  const [query, setQuery] = useState('')
  // Rows show a 草稿 mark for unsent input; re-render only when a conversation gains or loses its badge.
  useDraftBadgeVersion()
  const [menu, setMenu] = useState<string | null>(null)
  const [renaming, setRenaming] = useState<string | null>(null)
  const archiving = useRef(new Set<string>())
  const [pendingArchive, setPendingArchive] = useState<ReadonlySet<string>>(new Set())
  const [archiveError, setArchiveError] = useState('')
  const menuRef = useRef<HTMLDivElement>(null)
  const focusFirstAction = useRef(false)
  const nav = useRef<HTMLElement>(null)
  const [focusIndex, setFocusIndex] = useState<number>()
  // While the pointer or focus is in the list, rows keep the group they were shown in, so nothing moves under them.
  const [holding, setHolding] = useState({ pointer: false, focus: false })
  const pinned = useRef(new Map<string, GroupId>())
  useLayoutEffect(() => {
    if (focusIndex === undefined) return
    nav.current?.querySelector<HTMLButtonElement>(`[data-history-index="${focusIndex}"]`)?.focus()
  }, [focusIndex])

  useLayoutEffect(() => {
    const popup = menuRef.current
    if (!popup) return
    placeHistoryMenu(popup)
    if (focusFirstAction.current) {
      focusFirstAction.current = false
      enabledMenuItems(popup)[0]?.focus({ preventScroll: true })
    }
  })

  useEffect(() => {
    if (!menu) return
    const popup = menuRef.current
    const scrollport = nav.current?.closest('.history-nav')
    const reposition = () => { if (popup?.isConnected) placeHistoryMenu(popup) }
    const resize = scrollport && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(reposition) : undefined
    if (scrollport) resize?.observe(scrollport)
    const dismiss = () => setMenu(null)
    window.addEventListener('resize', reposition)
    scrollport?.addEventListener('scroll', dismiss)
    const outside = (e: MouseEvent) => {
      if (!popup?.contains(e.target as Node) && !popup?.parentElement?.querySelector('.task-more')?.contains(e.target as Node)) dismiss()
    }
    const escape = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || isImeKey(e)) return
      if (popup?.parentElement?.contains(document.activeElement)) {
        popup.parentElement.querySelector<HTMLButtonElement>('.task-more')?.focus({ preventScroll: true })
        e.preventDefault()
      }
      dismiss()
    }
    document.addEventListener('mousedown', outside)
    document.addEventListener('keydown', escape)
    return () => {
      resize?.disconnect()
      window.removeEventListener('resize', reposition)
      scrollport?.removeEventListener('scroll', dismiss)
      document.removeEventListener('mousedown', outside)
      document.removeEventListener('keydown', escape)
    }
  }, [menu])

  function changeScope(next: Scope) {
    setScope(next)
    localStorage.setItem('baton.historyScope', next)
  }

  const q = query.trim().toLowerCase()
  const [matches, setMatches] = useState<{ query: string; ids?: Set<string> }>()
  const search = window.baton?.searchJobs
  const settled = matches?.query === q ? matches : undefined
  const latestRows = useRef(conversations)
  const refreshSearch = useRef<(() => void) | undefined>(undefined)
  useEffect(() => {
    if (!q || !search) return
    let live = true, running = false
    let timer: number | undefined, scanned: HistoryRow[][] | undefined
    const refresh = () => {
      if (!live || running || timer !== undefined || scanned === latestRows.current) return
      timer = window.setTimeout(() => {
        timer = undefined
        scanned = latestRows.current
        running = true
        void search(q).then(ids => {
          if (live) setMatches({ query: q, ids: new Set(ids) })
        }, () => {
          if (live) setMatches(prev => prev?.query === q && prev.ids ? prev : { query: q })
        }).finally(() => { running = false; refresh() })
      }, SEARCH_DELAY_MS)
    }
    refreshSearch.current = refresh
    refresh()
    return () => { live = false; window.clearTimeout(timer); refreshSearch.current = undefined }
  }, [q, search])
  useEffect(() => {
    // Stream updates request a refresh without restarting the query debounce or hiding prior matches.
    latestRows.current = conversations
    refreshSearch.current?.()
  }, [conversations])
  // A search looks through every project; otherwise the list follows the chosen scope.
  const everywhere = !!q || scope === 'all' || !repo
  const listed = conversations.filter(turns =>
    (everywhere || folderKey(turns[0].repoPath) === folderKey(repo)) &&
    (!q || turns.some(j => settled?.ids?.has(j.id) ||
      j.title.toLowerCase().includes(q) || j.prompt.toLowerCase().includes(q))))
  const searchPending = Boolean(q && search && !settled)

  const held = holding.pointer || holding.focus
  const groups = groupConversations(listed, approvals, new Date(), held ? pinned.current : undefined, dismissed)
  if (!held) pinned.current = new Map(groups.flatMap(g => g.conversations.map(turns => [turns[0].id, g.id] as const)))
  const ordered = groups.flatMap(g => g.conversations)
  const rows: Row[] = []
  for (const g of groups) {
    rows.push({ group: g.id, count: g.conversations.length })
    for (const turns of g.conversations) rows.push({ turns, index: rows.length - groups.indexOf(g) - 1 })
  }
  const reveal = focusIndex === undefined ? undefined : rows.findIndex(row => 'turns' in row && row.index === focusIndex)

  function openMenu(id: string, keyboard: boolean) {
    focusFirstAction.current = keyboard && menu !== id
    setMenu(open => open === id ? null : id)
  }

  function dismissNeed(turns: HistoryRow[]) {
    const id = turns[0].id
    const tokens = needTokens(turns)
    setMenu(null)
    if (!tokens.length) return
    const next = { ...dismissed, [id]: tokens }
    pinned.current.set(id, groupOf(turns, approvals, new Date(), next))
    dismissNeedEntry(id, tokens)
  }

  function restoreNeed(turns: HistoryRow[]) {
    const id = turns[0].id
    setMenu(null)
    if (!(id in dismissed)) return
    const next = { ...dismissed }
    delete next[id]
    pinned.current.set(id, groupOf(turns, approvals, new Date(), next))
    restoreNeedEntry(id)
  }

  async function rename(turns: HistoryRow[], title: string) {
    setRenaming(null)
    if (!title.trim() || title.trim() === turns[0].title) return
    try { await window.baton.renameConversation(turns[0].id, title) }
    catch (err) { alert(cleanError(err)) }
  }

  async function archive(turns: HistoryRow[]) {
    const id = turns[0].conversationId ?? turns[0].id
    if (archiving.current.has(id) || turns.some(turn => ACTIVE.includes(turn.status))) return
    archiving.current.add(id)
    setPendingArchive(new Set(archiving.current))
    setArchiveError('')
    try {
      await window.baton.setConversationArchived(id, true)
      setMenu(open => open === turns[0].id ? null : open)
    } catch (err) { setArchiveError(msg('存档失败：') + cleanError(err)) }
    finally {
      archiving.current.delete(id)
      setPendingArchive(new Set(archiving.current))
    }
  }

  async function remove(turns: HistoryRow[]) {
    setMenu(null)
    const pending = turns.some(waitsForMerge)
    if (!confirm(msg('删除对话「') + turns[0].title + msg("」？\n\n") + (pending ? msg('其中还没合并的代码改动会一起丢弃。\n') : '') +
      msg('对话和运行记录删除后无法恢复，用量仍会计入统计。'))) return
    try {
      await window.baton.deleteConversation(turns[0].id)
      const key = turns[0].conversationId ?? turns[0].id
      clearDraft(chatDraftKey(key))
      clearSideQuestions(key)
      restoreNeedEntry(turns[0].id)
      onDeleted(turns)
    } catch (err) { alert(cleanError(err)) }
  }

  return <nav ref={nav} className="recent-nav" aria-label={msg("对话")}
    onPointerEnter={() => setHolding(h => ({ ...h, pointer: true }))} onPointerLeave={() => setHolding(h => ({ ...h, pointer: false }))}
    onFocus={e => {
      setHolding(h => h.focus ? h : { ...h, focus: true })
      if (focusIndex !== undefined && (e.target as HTMLElement).dataset.historyIndex !== String(focusIndex)) setFocusIndex(undefined)
    }}
    onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) { setFocusIndex(undefined); setHolding(h => ({ ...h, focus: false })) } }}>
    <div className="history-head">
      <h2 className="side-section-title">{msg("对话")}{listed.length > 0 && <span className="count">{listed.length}</span>}</h2>
      {q && <span className="history-scope-note">{msg("全部项目")}</span>}
      {repo && !q && <div className="history-scope" role="group" aria-label={msg("显示范围")}>
        <button aria-pressed={scope === 'project'} onClick={() => changeScope('project')} title={msg('只看 ') + folderName(repo) + msg(' 的对话')}>{msg("本项目")}</button>
        <button aria-pressed={scope === 'all'} onClick={() => changeScope('all')}>{msg("全部")}</button>
      </div>}
    </div>
    {conversations.length > 0 && <label className="history-search">
      <Icon name="search" size={13}/>
      <input value={query} placeholder={msg("筛选对话")} aria-label={msg("搜索对话")} title={msg("按标题、提问或回复筛选全部项目")} onChange={e => setQuery(e.target.value)}
        onKeyDown={e => { if (e.key === 'Escape' && !isImeKey(e.nativeEvent)) setQuery('') }}/>
      {query && <button className="history-clear" aria-label={msg("清除搜索")} onClick={() => setQuery('')}><Icon name="close" size={12}/></button>}
    </label>}
    {archiveError && <div className="error-box" role="alert">{archiveError}</div>}
    {!conversations.length ? <p className="history-empty">{msg("发出第一条消息后，对话会出现在这里。")}</p>
      : !listed.length ? <p className="history-empty" role={q ? 'status' : undefined}>{
        q ? searchPending ? msg('正在搜索对话…') : settled && !settled.ids ? msg('未能搜索回复正文，请重试。') : msg('没有找到匹配的对话。')
          : msg('这个项目还没有对话。')}
        {!q && <button className="link" onClick={() => changeScope('all')}>{msg("查看全部项目")}</button>}</p> : null}
    <WindowedRows key={JSON.stringify([scope, q, repo])} rows={rows} rowKey={row => 'turns' in row ? row.turns[0].id : 'group:' + row.group}
      estimate={36} reveal={reveal === -1 ? undefined : reveal} renderRow={row => {
      if (!('turns' in row)) return <h3 key={'group:' + row.group} className={'history-group ' + row.group}>
        {GROUP_LABEL[row.group]}<span className="count">{row.count}</span></h3>
      const { turns, index } = row
      const first = turns[0], last = turns[turns.length - 1]
      const id = first.id
      const need = needReason(turns, approvals, dismissed)
      const canDismiss = need?.kind === 'merge' || need?.kind === 'failed' || need?.kind === 'verify'
      const statusLabel = pendingEdit(last) ? msg('待验证') : JOB_STATUS_LABEL[last.status]
      const dismissedHere = !need && isNeedDismissed(turns, dismissed)
      const active = current === turns
      const running = turns.some(j => ACTIVE.includes(j.status))
      const archivePending = pendingArchive.has(first.conversationId ?? id)
      const otherProject = everywhere && (!repo || folderKey(first.repoPath) !== folderKey(repo))
      const draft = !active && hasComposerDraft(first.conversationId ?? first.id)
      if (renaming === id) return <input key={id} className="task-rename" defaultValue={first.title} autoFocus aria-label={msg("对话名称")}
        onFocus={e => e.currentTarget.select()} onBlur={e => void rename(turns, e.currentTarget.value)}
        onKeyDown={e => {
          if (e.key === 'Enter') e.currentTarget.blur()
          if (e.key === 'Escape') setRenaming(null)
        }}/>
      return <div key={id} className={'task-row' + (active ? ' active' : '') + (menu === id ? ' menu-open' : '')}
        onContextMenu={e => {
          e.preventDefault()
          setMenu(id)
        }}>
        <button className={'task-item' + (active ? ' active' : '')} aria-current={active ? 'true' : undefined} onClick={() => onOpen(turns)}
          data-history-index={index} onDoubleClick={() => setRenaming(id)}
          onKeyDown={e => {
            if ((e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) && !isImeKey(e.nativeEvent)) {
              e.preventDefault()
              openMenu(id, true)
              return
            }
            const target = { Home: 0, End: ordered.length - 1, ArrowUp: index - 1, ArrowDown: index + 1 }[e.key]
            if (target === undefined || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return
            e.preventDefault()
            setFocusIndex(Math.max(0, Math.min(ordered.length - 1, target)))
          }}
          title={first.prompt + ' · ' + statusLabel + (otherProject ? msg('\n项目：') + first.repoPath : '') + (draft ? msg('\n有未发送的草稿') : '')}>
          <ModeIcon mode={last.mode}/>
          <span className="task-title">{first.title}{otherProject && <small className="task-project">{folderName(first.repoPath)}</small>}</span>
          {draft && <span className="draft-chip" title={msg("有未发送的草稿")}>{msg("草稿")}</span>}
          {need?.kind === 'approval' ? <span className="approval-count">{msg("待授权")} {need.count}</span>
            : need ? <span className="need-chip">{need.kind === 'verify' ? msg('待验证') : need.kind === 'merge' ? msg('待合并') : msg('未完成')}</span>
            : <span className="task-time">{timeAgo(last.createdAt)}</span>}
          <span className={'dot ' + last.status} aria-label={statusLabel}/>
        </button>
        <button className="task-more" aria-label={msg('更多操作：') + first.title} aria-haspopup="menu" aria-expanded={menu === id}
          onClick={e => openMenu(id, e.detail === 0)}><Icon name="more" size={15}/></button>
        {menu === id && <div className="task-menu" role="menu" ref={menuRef} onKeyDown={e => {
          if (isImeKey(e.nativeEvent) || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return
          const items = enabledMenuItems(e.currentTarget)
          if (!items.length) return
          e.preventDefault()
          const index = items.indexOf(document.activeElement as HTMLButtonElement)
          const target = e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1
            : e.key === 'ArrowDown' ? (index + 1) % items.length : (index + items.length - 1) % items.length
          items[target]?.focus()
        }}>
          {canDismiss && <button role="menuitem"
            title={need.kind === 'merge'
              ? msg('移出「需要你处理」，不丢弃代码改动；有新改动或失败时会重新提醒')
              : msg('移出「需要你处理」；有新失败或改动时会重新提醒')}
            onClick={() => dismissNeed(turns)}>
            <Icon name="bellOff" size={14}/>{need.kind === 'verify' ? msg('忽略待验证') : need.kind === 'merge' ? msg('忽略待合并') : msg('忽略未完成')}
          </button>}
          {dismissedHere && <button role="menuitem" title={msg("放回「需要你处理」置顶分组")} onClick={() => restoreNeed(turns)}>
            <Icon name="bell" size={14}/>{msg("恢复处理提醒")}</button>}
          <button role="menuitem" onClick={() => { setMenu(null); setRenaming(id) }}><Icon name="edit" size={14}/>{msg("重命名")}</button>
          <button role="menuitem" disabled={running || archivePending}
            title={running ? msg('对话正在运行或排队，结束后才能存档') : msg('存档后可在「设置 → 已存档对话」恢复')}
            onClick={() => void archive(turns)}><Icon name="archive" size={14}/>{archivePending ? msg('正在存档…') : msg('存档')}</button>
          <button role="menuitem" className="danger" disabled={running || archivePending} title={running ? msg('对话还在运行，请先停止') : undefined}
            onClick={() => void remove(turns)}><Icon name="trash" size={14}/>{msg("删除")}</button>
        </div>}
      </div>
    }}/>
  </nav>
}
