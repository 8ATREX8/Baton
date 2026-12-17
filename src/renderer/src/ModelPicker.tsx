import { msg } from '../../shared/locale'
import { useEffect, useRef, useState } from 'react'
import type { ModelOption, ModelRef } from '../../shared/types'
import { familyRepresentative, groupModels } from '../../shared/modelReasoning'
import { effortLabel, modelTierLabel, connectionLabel, modelName, type Models } from './ui'
import { AgentAvatar, Icon } from './icons'
import './model-picker.css'

const sameRef = (a?: ModelRef, b?: ModelRef) => !!a && !!b && a.agent === b.agent && a.model === b.model
const COLLAPSED_KEY = 'baton.pickerCollapsed'
const RECENT_KEY = 'baton.recentModels'
/** More model families than this across all connections, and the picker offers a search box. */
export const SEARCH_THRESHOLD = 5
export const RECENT_LIMIT = 3
/** The side card for reasoning effort, plus the gap to the main popover. */
const SIDE_WIDTH = 220, SIDE_GAP = 6
/** Hover opens the effort card after a short pause and keeps it open while the pointer crosses the gap. */
const HOVER_OPEN_MS = 120, HOVER_CLOSE_MS = 260

/** Folded connection groups are remembered; with no record, more than two connections start folded except the selected one. */
function initialCollapsed(agents: string[], selected?: string): Set<string> {
  try {
    const saved = JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? 'null')
    if (Array.isArray(saved)) return new Set(saved.filter((a): a is string => typeof a === 'string'))
  } catch { /* fall through to the default */ }
  return new Set(agents.length > 2 ? agents.filter(a => a !== selected) : [])
}

const isRef = (r: unknown): r is ModelRef => !!r && typeof (r as ModelRef).agent === 'string' && typeof (r as ModelRef).model === 'string'
export function readRecent(): ModelRef[] {
  try {
    const saved = JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]')
    return Array.isArray(saved) ? saved.filter(isRef).map(({ agent, model }) => ({ agent, model })) : []
  } catch { return [] }
}
/** Puts a chosen model first, drops repeats and models no longer offered, and keeps the newest few. */
export function rememberRecent(ref: ModelRef, models: Models | null): ModelRef[] {
  const offered = (r: ModelRef) => !!models?.[r.agent]?.some(m => m.id === r.model)
  const next = [ref, ...readRecent().filter(r => !sameRef(r, ref))].filter(offered).slice(0, RECENT_LIMIT)
  try { localStorage.setItem(RECENT_KEY, JSON.stringify(next)) } catch { /* only a convenience */ }
  return next
}

type Group = { id: string; label: string; hasEfforts: boolean; options: ModelOption[] }
type Side = 'right' | 'left' | 'inline'

/**
 * A popover model chooser in the spirit of AionUi: one pill in the composer, models grouped by
 * connection, so any number of connections (Codex, Claude, third-party CLIs or APIs) fit the same list.
 * Long lists get a search box, recent choices sit at the top, and reasoning effort opens in a side card
 * beside the list (or in place of it when the window is too narrow for two columns).
 */
export default function ModelPicker({ models, labels = models, value, onChange, label, showLabel = true, familiesOnly = false, auto, onManage, onCompare }: {
  models: Models | null
  labels?: Models | null // Names for a saved selection that is no longer selectable.
  value?: ModelRef
  onChange: (ref: ModelRef | undefined) => void
  /** Prefix shown in the pill and used as its accessible name, e.g. 主导 or 模型. */
  label: string
  showLabel?: boolean
  familiesOnly?: boolean
  /** Offer an "automatic" choice (value undefined) with a short explanation. */
  auto?: { title: string; detail: string }
  /** Open the connection settings, where new models are added. */
  onManage?: () => void
  onCompare?: () => void
}) {
  const [open, setOpen] = useState(false)
  const [up, setUp] = useState(false)
  const [listHeight, setListHeight] = useState(340)
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  const [family, setFamily] = useState<{ agent: string; id: string; side: Side; top: number; via: 'hover' | 'action' } | null>(null)
  const [query, setQuery] = useState('')
  const [recent, setRecent] = useState<ModelRef[]>([])
  const lastFamily = useRef('')
  const root = useRef<HTMLDivElement>(null)
  const pop = useRef<HTMLDivElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const sideList = useRef<HTMLDivElement>(null)
  const search = useRef<HTMLInputElement>(null)
  const hover = useRef<{ open?: number; close?: number }>({})
  /** After the effort list closes by key or click, focus goes back to the row's effort button. */
  const focusBack = useRef(false)
  const agents = Object.keys(models ?? {}).filter(a => models?.[a]?.length)
  const families = agents.map(agent => ({ agent, groups: groupModels(models![agent]) }))
  const searchable = families.reduce((n, f) => n + f.groups.length, 0) > SEARCH_THRESHOLD
  const q = searchable ? query.trim().toLowerCase() : ''

  function clearHover() {
    window.clearTimeout(hover.current.open)
    window.clearTimeout(hover.current.close)
    hover.current = {}
  }
  function toggle() {
    // Open on the side with more room and cap the list so the two footer actions always stay in the window.
    const r = root.current!.getBoundingClientRect()
    const below = window.innerHeight - r.bottom, above = r.top
    const flip = below < 435 && above > below
    setUp(flip)
    setListHeight(Math.max(140, Math.min(380, (flip ? above : below) - 120)))
    if (!open) {
      setCollapsed(initialCollapsed(agents, value?.agent))
      setRecent(readRecent())
    }
    setFamily(null)
    setQuery('')
    clearHover()
    lastFamily.current = ''
    setOpen(o => !o)
  }
  function fold(agent: string) {
    setCollapsed(previous => {
      const next = new Set(previous)
      if (!next.delete(agent)) next.add(agent)
      try { localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...next])) } catch { /* only a convenience */ }
      return next
    })
  }
  function close(refocus = true) {
    clearHover()
    setOpen(false)
    if (refocus) root.current?.querySelector<HTMLButtonElement>('.picker-trigger')?.focus()
  }

  /** Beside the list when the window has room (right first), otherwise in place of it. */
  function openFamily(agent: string, id: string, row: HTMLElement | null | undefined, via: 'hover' | 'action') {
    const box = pop.current?.getBoundingClientRect(), base = root.current?.getBoundingClientRect()
    const need = SIDE_WIDTH + SIDE_GAP
    const side: Side = !box ? 'inline' : window.innerWidth - box.right >= need ? 'right' : box.left >= need ? 'left' : 'inline'
    // Level with the row, kept inside the window (the card's height is estimated from its option count).
    const count = families.find(f => f.agent === agent)?.groups.find(g => g.id === id)?.options.length ?? 1
    const height = 44 + count * 34
    const rowTop = row?.getBoundingClientRect().top ?? 0
    const top = base ? Math.min(Math.max(8, rowTop - 6), window.innerHeight - 8 - height) - base.top : 0
    lastFamily.current = agent + ':' + id
    setFamily({ agent, id, side, top, via })
  }
  function closeFamily(back = true) {
    clearHover()
    focusBack.current = back
    setFamily(null)
  }

  useEffect(() => {
    if (!open) return
    const outside = (e: MouseEvent) => { if (!root.current?.contains(e.target as Node)) close(false) }
    const key = (e: KeyboardEvent) => {
      if (e.isComposing) return
      const inSearch = e.target === search.current
      if (e.key === 'Escape') {
        // Innermost first: the effort card, then the search words, then the popover itself.
        e.preventDefault()
        if (family) closeFamily()
        else if (query) { setQuery(''); search.current?.focus() }
        else close()
      } else if (e.key === 'ArrowLeft' && family && !inSearch) {
        e.preventDefault()
        closeFamily()
      }
    }
    document.addEventListener('mousedown', outside)
    document.addEventListener('keydown', key)
    return () => { document.removeEventListener('mousedown', outside); document.removeEventListener('keydown', key) }
  }, [open, family, query])

  // Opening focuses the selection, like a native menu.
  useEffect(() => {
    if (!open) return
    ;(list.current?.querySelector<HTMLElement>('[aria-selected=true]') ?? list.current?.querySelector<HTMLElement>('[role=option], .picker-group-head'))?.focus()
  }, [open])
  // The effort list takes focus when a click or a key opened it (not a passing pointer); closing it by key or click
  // puts focus back on the row's effort button.
  useEffect(() => {
    if (!open) return
    if (family) {
      if (family.via === 'hover') return
      const options = family.side === 'inline' ? list.current : sideList.current
      ;(options?.querySelector<HTMLElement>('[aria-selected=true]') ?? options?.querySelector<HTMLElement>('[data-default]') ??
        options?.querySelector<HTMLElement>('[role=option]'))?.focus()
    } else if (focusBack.current && lastFamily.current) {
      focusBack.current = false
      list.current?.querySelector<HTMLElement>('[data-family="' + CSS.escape(lastFamily.current) + '"]')?.focus()
    }
  }, [family])

  useEffect(() => () => clearHover(), [])

  const active = family && families.find(f => f.agent === family.agent)?.groups.find(g => g.id === family.id)
  const inline = !!active && family!.side === 'inline'
  const choose = (ref: ModelRef | undefined) => {
    if (ref) setRecent(rememberRecent(ref, models))
    onChange(ref)
    close(false)
  }

  /** Groups that match the search words: the connection's name, a family's name, or any option's ID, tier or effort. */
  function matches(agent: string, g: Group) {
    if (!q) return true
    const text = [connectionLabel(models, agent), g.label, g.id, ...g.options.flatMap(m =>
      [m.id, m.label, modelTierLabel(m), m.reasoning?.effort ? effortLabel(m.reasoning.effort) : ''])]
    return text.some(t => t && t.toLowerCase().includes(q))
  }
  const shown = families.map(f => ({ ...f, groups: f.groups.filter(g => matches(f.agent, g)) })).filter(f => !q || f.groups.length)

  // Model-only selection keeps the active exact variant when selecting its own family; another family uses its default.
  const familyChoice = (agent: string, group: Group) =>
    (value?.agent === agent ? group.options.find(option => option.id === value.model) : undefined) ?? familyRepresentative(group.options)
  const chosenFamily = familiesOnly && value && families.find(f => f.agent === value.agent)?.groups
    .find(group => group.options.some(option => option.id === value.model))
  // Recent choices that are still offered follow the same family selection rule.
  const recentShown = q ? [] : recent.flatMap(ref => {
    const g = families.find(f => f.agent === ref.agent)?.groups.find(g => g.options.some(m => m.id === ref.model))
    if (!g) return []
    const m = familiesOnly ? familyChoice(ref.agent, g) : g.options.find(o => o.id === ref.model)!
    return [{ agent: ref.agent, m, g }]
  }).filter((r, i, all) => all.findIndex(o => o.agent === r.agent && o.m.id === r.m.id) === i)

  // Arrow keys move between group headers and options, like a native menu; typing a letter goes to the search box.
  function move(e: React.KeyboardEvent) {
    if (e.key === 'ArrowRight' && document.activeElement instanceof HTMLButtonElement) {
      const expand = document.activeElement.closest('.picker-family-row')?.querySelector<HTMLButtonElement>('[data-family]')
      if (expand) { e.preventDefault(); expand.click(); return }
    }
    if (searchable && search.current && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey && e.key !== ' ' && !e.nativeEvent.isComposing) {
      search.current.focus()
      return
    }
    step(e, list.current)
  }
  function step(e: React.KeyboardEvent, container: HTMLElement | null) {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
    e.preventDefault()
    const items = [...(container?.querySelectorAll<HTMLElement>('[role=option], [data-family], .picker-group-head') ?? [])]
    const i = items.indexOf(document.activeElement as HTMLElement)
    items[(i + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length]?.focus()
  }
  function searchKey(e: React.KeyboardEvent) {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      list.current?.querySelector<HTMLElement>('[role=option]')?.focus()
    } else if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
      // Enter takes the first match, so a search can end in one keystroke.
      const first = list.current?.querySelector<HTMLButtonElement>('[role=option]')
      if (first) { e.preventDefault(); first.click() }
    }
  }

  function option(agent: string, m: ModelOption, name: string, showTier = true, detail?: string, isDefault?: boolean) {
    const ref = { agent, model: m.id }, selected = sameRef(value, ref)
    return <button type="button" key={m.id} role="option" aria-selected={selected} className="picker-option" onClick={() => choose(ref)} title={m.id}
      data-default={isDefault || undefined}>
      <span className="picker-text">{name}{detail && <small>{detail}</small>}</span>
      {showTier && <span className={'tier ' + m.tier} title={msg("同一连接中，派单档位数字越大，代表模型能力越强")}>{modelTierLabel(m)}</span>}
      {selected ? <Icon name="check" size={14} className="picker-check"/> : <span className="picker-check-space"/>}
    </button>
  }
  function effortOptions(agent: string, g: Group) {
    const representative = familyRepresentative(g.options).id
    return g.options.map(m => option(agent, m, effortLabel(m.reasoning?.effort) + (m.id === representative ? msg(' · 默认') : ''), false, undefined, m.id === representative))
  }

  // Hover opens the side card after a short pause; leaving the row or the card closes it after a grace period,
  // and entering either one again cancels the close.
  function hoverOpen(agent: string, id: string, row: HTMLElement) {
    if (inline) return
    window.clearTimeout(hover.current.close)
    if (family?.agent === agent && family.id === id) return
    window.clearTimeout(hover.current.open)
    hover.current.open = window.setTimeout(() => openFamily(agent, id, row, 'hover'), HOVER_OPEN_MS)
  }
  function hoverLeave() {
    window.clearTimeout(hover.current.open)
    // Only a card the pointer opened closes when the pointer leaves; one opened by click or key stays.
    if (family?.via !== 'hover') return
    window.clearTimeout(hover.current.close)
    hover.current.close = window.setTimeout(() => closeFamily(false), HOVER_CLOSE_MS)
  }
  const hoverStay = () => window.clearTimeout(hover.current.close)

  function familyRow(agent: string, g: Group) {
    const chosen = value?.agent === agent ? g.options.find(m => m.id === value.model) : undefined
    const key = agent + ':' + g.id
    const expanded = !!family && !inline && lastFamily.current === key
    return <div className={'picker-family-row' + (expanded ? ' expanded' : '')} key={g.id}
      onMouseEnter={e => hoverOpen(agent, g.id, e.currentTarget)} onMouseLeave={hoverLeave}>
      {option(agent, familyRepresentative(g.options), g.label)}
      <button type="button" className="picker-strength" aria-haspopup="listbox" aria-label={msg('选择 ') + g.id + msg(' 推理强度')}
        aria-expanded={expanded} data-family={key}
        onClick={e => {
          clearHover()
          if (expanded && family?.via === 'action') closeFamily()
          else openFamily(agent, g.id, e.currentTarget.closest('.picker-family-row') as HTMLElement, 'action')
        }}>
        {chosen?.reasoning?.effort && <span className="picker-effort-badge">{effortLabel(chosen.reasoning.effort)}</span>}{msg("推理强度 ›")}</button>
    </div>
  }

  return <div className="model-picker" ref={root}>
    <button type="button" className="pill-field picker-trigger" aria-label={label} aria-haspopup="listbox" aria-expanded={open}
      onClick={toggle}>
      {value ? <AgentAvatar agent={value.agent} models={models} size={16}/> : <Icon name="sparkles" size={14}/>}
      {showLabel && <span className="picker-prefix">{label}</span>}
      <span className="picker-value">{value ? connectionLabel(labels, value.agent) + ' · ' + (chosenFamily ? chosenFamily.label : modelName(labels, value)) : auto?.title ?? msg('请选择')}</span>
      {value && models && !models[value.agent]?.some(m => m.id === value.model) && <small>{msg("不可选")}</small>}
      <Icon name="chevron" size={13}/>
    </button>
    {open && <div className={'picker-pop' + (up ? ' up' : '')} role="dialog" aria-label={msg('选择') + label} ref={pop}>
      {inline && <button type="button" className="picker-back" onClick={() => closeFamily()} aria-label={msg("返回模型列表")}><Icon name="arrowLeft" size={15}/>{active.label} {msg("· 推理强度")} <small className={'tier ' + active.options[0].tier}>{msg("模型")}{modelTierLabel(active.options[0])}</small></button>}
      {searchable && !inline && <div className="picker-search">
        <Icon name="search" size={14}/>
        <input ref={search} type="text" value={query} aria-label={msg("搜索模型")} placeholder={msg("搜索模型或连接…")} spellCheck={false}
          onChange={e => { setQuery(e.target.value); if (family) closeFamily(false) }} onKeyDown={searchKey}/>
        {query && <button type="button" className="picker-search-clear" aria-label={msg("清空搜索")}
          onClick={() => { setQuery(''); search.current?.focus() }}><Icon name="close" size={12}/></button>}
      </div>}
      <div className="picker-list" ref={list} role="listbox" aria-label={inline ? msg('推理强度') : label} onKeyDown={move}
        style={{ maxHeight: inline ? listHeight - 40 : searchable ? listHeight - 44 : listHeight }}>
        {inline ? effortOptions(family!.agent, active) : <>
        {auto && !q && <button type="button" role="option" aria-selected={!value} className="picker-option auto" onClick={() => choose(undefined)}>
          <span className="picker-auto-icon"><Icon name="sparkles" size={14}/></span>
          <span className="picker-text"><b>{auto.title}</b><small>{auto.detail}</small></span>
          {!value && <Icon name="check" size={14} className="picker-check"/>}
        </button>}
        {recentShown.length > 0 && <div className="picker-group picker-recent" role="group" aria-label={msg("最近常用")}>
          <div className="picker-group-title"><Icon name="clock" size={13}/>{msg("最近常用")}</div>
          {recentShown.map(({ agent, m, g }) => <div key={agent + ':' + m.id} className="picker-recent-row">
            {option(agent, m, g.label + (familiesOnly || !g.hasEfforts || !m.reasoning?.effort ? '' : ' · ' + effortLabel(m.reasoning.effort)),
              false, connectionLabel(models, agent))}
          </div>)}
        </div>}
        {shown.map(({ agent, groups }) => {
          // A search opens every group it matches without touching the saved folding.
          const folded = !q && collapsed.has(agent)
          const chosenHere = value?.agent === agent ? models![agent].find(m => m.id === value.model) : undefined
          return <div key={agent} className="picker-group" role="group" aria-label={connectionLabel(models, agent)}>
          <button type="button" className="picker-group-head" aria-expanded={!folded} onClick={() => { if (!q) fold(agent) }}
            title={q ? undefined : folded ? msg('展开') : msg('折叠')}>
            <Icon name="chevron" size={13} className="picker-fold"/>
            <AgentAvatar agent={agent} models={models} size={16}/>{connectionLabel(models, agent)}
            {folded && chosenHere && <span className="picker-group-chosen">{msg("已选")} {chosenHere.label}</span>}
            <span className="count">{groups.length}</span>
          </button>
          {!folded && groups.map(g => g.hasEfforts && !familiesOnly ? familyRow(agent, g) : option(agent, familiesOnly ? familyChoice(agent, g) : familyRepresentative(g.options), g.label))}
        </div>})}
        {q && !shown.length && <p className="picker-empty" role="status">{msg("没有匹配的模型")}</p>}
        {!agents.length && <p className="picker-empty">{msg("还没有可用的模型。先在设置里添加一个模型连接。")}</p>}</>}
      </div>
      {onCompare && <button type="button" className="picker-compare" onClick={() => { close(false); onCompare() }}>
        <Icon name="chart" size={14}/>{msg("查看模型成本对比")}</button>}
      {onManage && <button type="button" className="picker-manage" onClick={() => { close(false); onManage() }}>
        <Icon name="plus" size={14}/>{msg("添加或管理模型连接")}</button>}
    </div>}
    {open && active && !inline && <div className={'picker-side ' + family!.side + (up ? ' up' : '')} style={{ top: family!.top }}
      onMouseEnter={hoverStay} onMouseLeave={hoverLeave}>
      <div className="picker-side-head">{active.label}<small className={'tier ' + active.options[0].tier}>{msg("模型")}{modelTierLabel(active.options[0])}</small></div>
      <div className="picker-side-list" ref={sideList} role="listbox" aria-label={msg("推理强度")} onKeyDown={e => step(e, sideList.current)}>
        {effortOptions(family!.agent, active)}
      </div>
    </div>}
  </div>
}
