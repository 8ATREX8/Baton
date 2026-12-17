import { msg } from '../../shared/locale'
import { Fragment, useEffect, useRef, useState } from 'react'
import type { ModelOption, ModelRef } from '../../shared/types'
import { familyRepresentative, groupModels } from '../../shared/modelReasoning'
import { connectionLabel, effortLabel, modelName, type Models } from './ui'
import { AgentAvatar, Icon } from './icons'
import './model-picker.css'

const MAX = 3
const sameRef = (a: ModelRef, b: ModelRef) => a.agent === b.agent && a.model === b.model

/**
 * Discussion participants: the chosen 2–3 models as chips, and one popover listing every connection's
 * models (grouped like the model picker) with check marks, so the choice is visible at a glance.
 */
export default function ParticipantPicker({ models, value, onChange, onManage }: {
  models: Models | null; value: ModelRef[]; onChange: (refs: ModelRef[]) => void; onManage?: () => void
}) {
  const [open, setOpen] = useState(false)
  const [up, setUp] = useState(false)
  const [listHeight, setListHeight] = useState(340)
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const root = useRef<HTMLDivElement>(null)
  const agents = Object.keys(models ?? {}).filter(a => models?.[a]?.length)
  const families = agents.map(agent => ({ agent, groups: groupModels(models![agent]) }))
  const chosen = (ref: ModelRef) => value.some(v => sameRef(v, ref))

  useEffect(() => {
    if (!open) return
    const close = (e: MouseEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false) }
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); setOpen(false) } }
    document.addEventListener('mousedown', close)
    document.addEventListener('keydown', key)
    root.current?.querySelector<HTMLElement>('.picker-list [role=option]')?.focus()
    return () => { document.removeEventListener('mousedown', close); document.removeEventListener('keydown', key) }
  }, [open])

  function toggleOpen() {
    const r = root.current!.getBoundingClientRect()
    const below = window.innerHeight - r.bottom, above = r.top
    const flip = below < 420 && above > below
    setUp(flip)
    setListHeight(Math.max(140, Math.min(380, (flip ? above : below) - 110)))
    // Families holding a chosen model start open.
    setExpanded(new Set(families.flatMap(({ agent, groups }) =>
      groups.filter(g => g.hasEfforts && g.options.some(m => chosen({ agent, model: m.id }))).map(g => agent + ':' + g.id))))
    setOpen(o => !o)
  }
  function toggle(ref: ModelRef) {
    if (chosen(ref)) onChange(value.filter(v => !sameRef(v, ref)))
    else if (value.length < MAX) onChange([...value, ref])
  }
  function fold(id: string) {
    setExpanded(previous => {
      const next = new Set(previous)
      if (!next.delete(id)) next.add(id)
      return next
    })
  }
  function check(agent: string, m: ModelOption, name: string, nested = false) {
    const ref = { agent, model: m.id }, on = chosen(ref)
    return <button type="button" key={m.id} role="option" aria-selected={on} disabled={!on && value.length >= MAX}
      className={'picker-option' + (nested ? ' nested' : '')} onClick={() => toggle(ref)} title={on ? msg('取消选择') : value.length >= MAX ? msg('最多选 3 个') : m.id}>
      <span className={'picker-box' + (on ? ' on' : '')} aria-hidden="true">{on && <Icon name="check" size={11}/>}</span>
      <span className="picker-text">{name}</span>
    </button>
  }

  return <div className="participant-picker" ref={root}>
    <span className="participant-label">{msg("参与讨论")}</span>
    {value.map(ref => {
      const name = connectionLabel(models, ref.agent) + ' · ' + modelName(models, ref)
      return <span key={ref.agent + ':' + ref.model} className="participant-chip">
        <AgentAvatar agent={ref.agent} models={models} size={16}/>{name}
        <button type="button" aria-label={msg('移除 ') + name} title={msg("移除")} onClick={() => toggle(ref)}><Icon name="close" size={12}/></button>
      </span>
    })}
    <button type="button" className="participant-add" aria-haspopup="listbox" aria-expanded={open} onClick={toggleOpen}>
      <Icon name={value.length >= MAX ? 'swap' : 'plus'} size={13}/>{value.length >= MAX ? msg('更换') : value.length ? msg('添加') : msg('选择模型')}
    </button>
    <span className={'participant-hint' + (value.length < 2 ? ' short' : '')}>
      {value.length < 2 ? msg('还需选 ') + (2 - value.length) + msg(' 个') : value.length + '/' + MAX}</span>
    {open && <div className={'picker-pop participant-pop' + (up ? ' up' : '')} role="dialog" aria-label={msg("选择参与讨论的模型")}>
      <div className="picker-head">{msg("选 2–3 个模型，各自独立作答")}<span>{value.length}/{MAX}</span></div>
      <div className="picker-list" role="listbox" aria-multiselectable="true" aria-label={msg("参与讨论的模型")} style={{ maxHeight: listHeight }}>
        {families.map(({ agent, groups }) => <div key={agent} className="picker-group" role="group" aria-label={connectionLabel(models, agent)}>
          <div className="picker-group-title"><AgentAvatar agent={agent} models={models} size={16}/>{connectionLabel(models, agent)}</div>
          {groups.map(g => {
            if (!g.hasEfforts) return check(agent, g.options[0], g.label)
            const id = agent + ':' + g.id, isOpen = expanded.has(id)
            const picked = g.options.filter(m => chosen({ agent, model: m.id })).length
            const defaultId = familyRepresentative(g.options).id
            return <Fragment key={g.id}>
              <button type="button" className="picker-option family" aria-expanded={isOpen} onClick={() => fold(id)}>
                <Icon name="chevron" size={13} className="picker-fold"/>
                <span className="picker-text">{g.label}</span>
                <small>{picked ? msg('已选 ') + picked : g.options.length + msg(' 种推理强度')}</small>
              </button>
              {isOpen && g.options.map(m => check(agent, m, effortLabel(m.reasoning?.effort) + (m.id === defaultId ? msg(' · 默认') : ''), true))}
            </Fragment>
          })}
        </div>)}
        {!agents.length && <p className="picker-empty">{msg("还没有可用的模型。先在设置里添加一个模型连接。")}</p>}
      </div>
      {onManage && <button type="button" className="picker-manage" onClick={() => { setOpen(false); onManage() }}>
        <Icon name="plus" size={14}/>{msg("添加或管理模型连接")}</button>}
    </div>}
  </div>
}
