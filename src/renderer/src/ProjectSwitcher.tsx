import { msg } from '../../shared/locale'
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import type { FolderCheck } from '../../shared/types'
import { filterProjects, parentLabel, projectEntries, type ProjectEntry, type ProjectStore } from './projects'
import NewProjectButton from './NewProjectButton'
import { Icon } from './icons'
import { timeAgo } from './ui'
import './project-switcher.css'

/**
 * A quick-open list of projects, in the manner of the recent-projects pickers in Zed and VS Code:
 * type to filter, arrows and Enter to switch. Opening a folder through the system dialog is the last resort,
 * not the first step.
 */
export default function ProjectSwitcher({ repo, jobs, store, onClose, onSelect, onBrowse, onCreated, onPin, onForget }: {
  repo: string; jobs: Parameters<typeof projectEntries>[1]; store: ProjectStore
  onClose: () => void; onSelect: (path: string) => void; onBrowse: () => void; onCreated: (path: string) => void
  onPin: (path: string) => void; onForget: (path: string) => void
}) {
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const [checks, setChecks] = useState<Record<string, FolderCheck>>({})
  const list = useRef<HTMLUListElement>(null)
  const entries = useMemo(() => projectEntries(store, jobs, repo), [store, jobs, repo])
  const shown = filterProjects(entries, query)
  const paths = entries.slice(0, 40).map(e => e.path).join('\n')

  // Mark folders that were moved or deleted, or are no longer Git repositories.
  useEffect(() => {
    let live = true
    for (const path of paths.split('\n').filter(Boolean)) {
      window.baton.checkFolder(path).then(check => { if (live) setChecks(c => ({ ...c, [path]: check })) }, () => {})
    }
    return () => { live = false }
  }, [paths])
  useEffect(() => setActive(0), [query])
  useEffect(() => {
    list.current?.querySelector('.ps-row.active')?.scrollIntoView({ block: 'nearest' })
  }, [active])

  function key(e: KeyboardEvent) {
    // Keys typed in the new-project dialog belong to that dialog.
    if ((e.target as HTMLElement).closest('dialog')) return
    if (e.key === 'Escape') { e.preventDefault(); onClose() }
    else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      if (shown.length) setActive(i => (i + (e.key === 'ArrowDown' ? 1 : shown.length - 1)) % shown.length)
    } else if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
      e.preventDefault()
      const pick = shown[active]
      if (pick) onSelect(pick.path)
      else if (!entries.length || query) onBrowse()
    }
  }

  const grouped = !query && entries.some(e => e.pinned)
  return <div className="ps-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) onClose() }}>
    <div className="ps" role="dialog" aria-modal="true" aria-label={msg("切换项目")} onKeyDown={key}>
      <div className="ps-search">
        <Icon name="search" size={15}/>
        <input autoFocus value={query} placeholder={msg("搜索项目名称或路径…")} aria-label={msg("搜索项目")} aria-controls="ps-list"
          onChange={e => setQuery(e.target.value)}/>
        <kbd>Esc</kbd>
      </div>
      <ul className="ps-list" id="ps-list" ref={list} aria-label={msg("项目")}>
        {shown.map((entry, i) => <Row key={entry.key} entry={entry} active={i === active} check={checks[entry.path]}
          heading={grouped && (i === 0 ? msg('已固定') : !entry.pinned && shown[i - 1].pinned ? msg('最近') : undefined)}
          onHover={() => setActive(i)} onSelect={() => onSelect(entry.path)} onPin={() => onPin(entry.path)} onForget={() => onForget(entry.path)}/>)}
        {!shown.length && <li className="ps-empty">{query ? msg('没有名称或路径包含「') + query + msg('」的项目。可以在下方打开文件夹。')
          : msg('还没有项目。打开一个已有的 Git 文件夹，或新建一个项目。')}</li>}
      </ul>
      <div className="ps-foot">
        <button type="button" className="mini-btn" onClick={onBrowse}><Icon name="folder" size={13}/>{msg("打开文件夹…")}</button>
        <NewProjectButton onCreated={onCreated}/>
        <span className="ps-hint">{msg("↑↓ 选择 · Enter 切换 · Ctrl+O 打开此面板")}</span>
      </div>
    </div>
  </div>
}

function Row({ entry, active, check, heading, onHover, onSelect, onPin, onForget }: {
  entry: ProjectEntry; active: boolean; check?: FolderCheck; heading?: string | false
  onHover: () => void; onSelect: () => void; onPin: () => void; onForget: () => void
}) {
  const missing = check && !check.exists, plain = check?.exists && !check.git
  return <>
    {heading && <li className="ps-heading" aria-hidden="true">{heading}</li>}
    <li className={'ps-row' + (active ? ' active' : '') + (entry.current ? ' current' : '') + (missing ? ' missing' : '')} onMouseMove={onHover}>
      <button type="button" className="ps-main" onClick={onSelect} title={entry.path} aria-current={entry.current || undefined}>
        <Icon name="folder" size={16}/>
        <span className="ps-text">
          <b>{entry.name}</b>
          <small>{parentLabel(entry.path)}</small>
        </span>
        <span className="ps-meta">
          {entry.running > 0 && <span className="ps-running"><i/>{entry.running + msg(' 个进行中')}</span>}
          {missing && <span className="ps-warn">{msg("找不到文件夹")}</span>}
          {plain && <span className="ps-warn">{msg("不是 Git 仓库")}</span>}
          {entry.conversations > 0 && <span>{entry.conversations + msg(' 个对话')}</span>}
          {entry.lastActive > 0 && <span>{timeAgo(entry.lastActive)}</span>}
        </span>
        {entry.current && <span className="ps-current"><Icon name="check" size={13}/>{msg("当前")}</span>}
      </button>
      <button type="button" className={'ps-act' + (entry.pinned ? ' on' : '')} onClick={onPin}
        title={entry.pinned ? msg('取消固定') : msg('固定到顶部')} aria-label={(entry.pinned ? msg('取消固定 ') : msg('固定 ')) + entry.name} aria-pressed={entry.pinned}>
        <Icon name="pin" size={13}/></button>
      <button type="button" className="ps-act" onClick={onForget} title={msg("从列表移除，不会删除文件夹")} aria-label={msg('从列表移除 ') + entry.name}>
        <Icon name="close" size={13}/></button>
    </li>
  </>
}
