import { msg } from '../../shared/locale'
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import type { HistoryRow } from '../../shared/jobSync'
import { Icon, ModeIcon, type IconName } from './icons'
import Kbd from './ui/Kbd'
import { timeAgo } from './ui'
import './palette.css'

export interface PaletteCommand {
  id: string
  label: string
  /** Extra words that should find this command, e.g. 「主题 深色 浅色」. */
  keywords?: string
  keys?: string
  icon?: IconName
  run: () => void
}

type Item = { kind: 'command'; command: PaletteCommand } | { kind: 'conversation'; turns: HistoryRow[] }
const RECENT = 6, FOUND = 20

/**
 * Ctrl+K: one box to find a conversation or run a command. Arrow keys move, Enter runs, Esc closes and hands
 * focus back to where it was. Commands come first; conversations match on their title and first message, and on
 * their full text where the main process can search it.
 */
export default function CommandPalette({ commands, conversations, onOpen, onClose }: {
  commands: PaletteCommand[]; conversations: HistoryRow[][]
  onOpen: (turns: HistoryRow[]) => void; onClose: () => void
}) {
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const [found, setFound] = useState<{ query: string; ids: Set<string> }>()
  const input = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const back = useRef<Element | null>(document.activeElement)
  const id = useId()
  const q = query.trim().toLowerCase()

  useEffect(() => { input.current?.focus() }, [])
  useEffect(() => {
    if (!q || !window.baton?.searchJobs) return
    let live = true
    void window.baton.searchJobs(q).then(ids => { if (live) setFound({ query: q, ids: new Set(ids) }) }, () => {})
    return () => { live = false }
  }, [q])

  const items = useMemo<Item[]>(() => {
    const matching = q ? commands.filter(c => (c.label + ' ' + (c.keywords ?? '')).toLowerCase().includes(q)) : commands
    const chats = (q ? conversations.filter(turns => turns.some(t => (found?.query === q && found.ids.has(t.id)) ||
      (t.title + '\n' + t.prompt).toLowerCase().includes(q))) : conversations).slice(0, q ? FOUND : RECENT)
    return [...matching.map(command => ({ kind: 'command' as const, command })), ...chats.map(turns => ({ kind: 'conversation' as const, turns }))]
  }, [q, commands, conversations, found])
  const current = Math.min(active, Math.max(0, items.length - 1))
  useEffect(() => { setActive(0) }, [q])
  useEffect(() => { list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest' }) }, [current])

  function close(restore = true) {
    onClose()
    if (restore && back.current instanceof HTMLElement && back.current.isConnected) back.current.focus({ preventScroll: true })
  }
  function run(item: Item | undefined) {
    if (!item) return
    // A command or a conversation decides where focus goes next, so it is not put back.
    close(false)
    if (item.kind === 'command') item.command.run()
    else onOpen(item.turns)
  }
  /** Esc or Ctrl+K again closes the palette and puts focus back where it was. */
  function onKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    const last = items.length - 1
    if (e.key === 'ArrowDown') setActive(current >= last ? 0 : current + 1)
    else if (e.key === 'ArrowUp') setActive(current <= 0 ? last : current - 1)
    else if (e.key === 'Home' && e.ctrlKey) setActive(0)
    else if (e.key === 'End' && e.ctrlKey) setActive(last)
    else if (e.key === 'Enter') run(items[current])
    else if (e.key === 'Escape' || (e.key.toLowerCase() === 'k' && (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey)) close()
    else if (e.key === 'Tab') { /* focus stays in the palette */ }
    else return
    e.preventDefault()
    e.stopPropagation()
  }

  const commandCount = items.filter(i => i.kind === 'command').length
  const option = (item: Item, index: number) => {
    const selected = index === current
    const common = { id: id + '-' + index, role: 'option', 'aria-selected': selected, className: 'palette-item' + (selected ? ' active' : ''),
      onMouseMove: () => { if (!selected) setActive(index) }, onMouseDown: (e: { preventDefault: () => void }) => e.preventDefault(),
      onClick: () => run(item) } as const
    if (item.kind === 'command') {
      const c = item.command
      return <div key={'c:' + c.id} {...common} data-command={c.id}>
        <Icon name={c.icon ?? 'chevron'} size={15}/><span className="palette-label">{c.label}</span>{c.keys && <Kbd keys={c.keys}/>}
      </div>
    }
    const first = item.turns[0], last = item.turns[item.turns.length - 1]
    return <div key={'j:' + first.id} {...common} data-conversation={first.id}>
      <ModeIcon mode={last.mode}/><span className="palette-label">{first.title}</span>
      <span className="palette-meta">{first.repoPath.split(/[\\/]/).filter(Boolean).pop()} · {timeAgo(last.createdAt)}</span>
    </div>
  }

  return <div className="palette-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) close() }}>
    <div className="palette" role="dialog" aria-modal="true" aria-label={msg("命令面板")}>
      <label className="palette-search"><Icon name="search" size={16}/>
        <input ref={input} value={query} onChange={e => setQuery(e.target.value)} onKeyDown={onKeyDown}
          placeholder={msg("搜索对话，或输入命令：新对话、统计、权限…")} aria-label={msg("搜索对话或命令")} role="combobox" aria-expanded="true"
          aria-controls={id + '-list'} aria-activedescendant={items.length ? id + '-' + current : undefined} aria-autocomplete="list"/>
        <Kbd keys="Esc"/>
      </label>
      <div ref={list} id={id + '-list'} role="listbox" aria-label={msg("结果")} className="palette-list">
        {!items.length && <p className="palette-empty">{msg("没有匹配的命令或对话。")}</p>}
        {commandCount > 0 && <div className="palette-section" role="presentation">{msg("命令")}</div>}
        {items.slice(0, commandCount).map(option)}
        {items.length > commandCount && <div className="palette-section" role="presentation">{q ? msg('对话') : msg('最近的对话')}</div>}
        {items.slice(commandCount).map((item, i) => option(item, commandCount + i))}
      </div>
      <p className="palette-foot" aria-hidden="true"><Kbd keys="ArrowUp"/><Kbd keys="ArrowDown"/>{msg("选择")}<Kbd keys="Enter"/>{msg("执行")}<Kbd keys="Esc"/>{msg("关闭")}</p>
    </div>
  </div>
}
