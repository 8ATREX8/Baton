import { msg } from '../../shared/locale'
import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react'
import { groupModels, modelReasoning } from '../../shared/modelReasoning'
import type { ModelRef } from '../../shared/types'
import { connectionLabel, effortLabel, type Models } from './ui'
import Chip from './ui/Chip'
import './reasoning-effort.css'

export interface ReasoningEffortInput {
  models: Models | null
  value?: ModelRef
  disabled?: boolean
  onChange: (ref: ModelRef) => void
}

/** The renderer's catalog contains only enabled, callable model options. Never synthesize a variant ID. */
function choicesFor(models: Models | null, ref?: ModelRef) {
  if (!ref) return
  const rows = models?.[ref.agent] ?? []
  const selected = rows.find(row => row.id === ref.model)
  if (!selected) return
  const protocol = selected.protocol ?? rows.find(row => row.protocol)?.protocol
  const group = groupModels(rows, protocol).find(family => family.options.includes(selected))
  if (!group) return
  const selectedEffort = modelReasoning(selected, protocol)?.effort
  const options = new Map<string | undefined, { id: string; label: string; short: string }>()
  for (const model of group.options) {
    const effort = modelReasoning(model, protocol)?.effort
    if (options.has(effort) && model.id !== selected.id) continue
    const label = effortLabel(effort)
    options.set(effort, { id: model.id, label, short: effort ? label.split(' (')[0] : msg('默认') })
  }
  return { key: JSON.stringify([ref.agent, group.id]), agent: ref.agent, label: group.label,
    groupHasEfforts: group.hasEfforts, selectedEffort, options: [...options.values()] }
}

const WIDTH = 284, VIEW_MARGIN = 8

export default function ReasoningEffortPicker({ models, value, disabled, onChange, opensAbove }: ReasoningEffortInput & { opensAbove: boolean }) {
  const id = useId()
  const wrap = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const range = useRef<HTMLInputElement>(null)
  const [openFor, setOpenFor] = useState<string>()
  const [geometry, setGeometry] = useState({ left: 0, above: opensAbove })
  const selection = choicesFor(models, value)
  const selected = selection?.options.findIndex(option => option.id === value?.model) ?? -1
  const available = !!selection?.groupHasEfforts && selection.options.length > 1 && selected >= 0
  const expanded = available && !disabled && openFor === selection?.key

  function position() {
    const anchor = wrap.current?.getBoundingClientRect()
    if (!anchor) return
    const width = Math.min(WIDTH, window.innerWidth - VIEW_MARGIN * 2)
    const left = Math.min(Math.max(anchor.right - width, VIEW_MARGIN), window.innerWidth - width - VIEW_MARGIN) - anchor.left
    const below = window.innerHeight - anchor.bottom
    const above = anchor.top
    const preferredSpace = opensAbove ? above : below
    setGeometry({ left, above: preferredSpace >= 190 ? opensAbove : above > below })
  }
  function close(focus: boolean) {
    setOpenFor(undefined)
    if (focus) trigger.current?.focus({ preventScroll: true })
  }

  useLayoutEffect(() => {
    if (expanded) range.current?.focus({ preventScroll: true })
  }, [expanded])
  useEffect(() => {
    if (!expanded) return
    const outside = (e: Event) => { if (!wrap.current?.contains(e.target as Node)) close(false) }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('focusin', outside)
    window.addEventListener('resize', position)
    return () => {
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('focusin', outside)
      window.removeEventListener('resize', position)
    }
  }, [expanded, opensAbove])

  if (!selection || !value || selected < 0) return null
  const { agent, options } = selection
  const current = options[selected]
  const currentText = selection.groupHasEfforts ? current.label : msg('不可调')
  const tooltip = available ? msg('选择下一条消息的推理强度')
    : selection.groupHasEfforts ? msg('此模型当前只有一个已启用的推理档位') : msg('此模型没有可调整的推理强度')
  function open() {
    if (disabled || !available || !selection) return
    position()
    setOpenFor(selection.key)
  }
  function pick(index: number) {
    const option = options[Math.max(0, Math.min(options.length - 1, index))]
    if (option && option.id !== value!.model) onChange({ agent, model: option.id })
  }
  function sliderKey(e: KeyboardEvent<HTMLInputElement>) {
    if (e.nativeEvent.isComposing || e.keyCode === 229 || e.altKey || e.ctrlKey || e.metaKey) return
    const index = e.key === 'ArrowRight' || e.key === 'ArrowUp' ? selected + 1
      : e.key === 'ArrowLeft' || e.key === 'ArrowDown' ? selected - 1 : e.key === 'Home' ? 0 : e.key === 'End' ? options.length - 1 : undefined
    if (index === undefined) return
    e.preventDefault()
    e.stopPropagation()
    pick(index)
  }

  const progress = options.length > 1 ? (selected / (options.length - 1)) * 100 : 100
  const modelTitle = connectionLabel(models, agent) + ' · ' + selection.label
  const manySteps = options.length > 5
  return <div className="ui-menu-wrap reasoning-effort" ref={wrap} title={!available ? tooltip : undefined}>
    <Chip ref={trigger} className="reasoning-effort-trigger" label={msg("推理")} value={available ? current.short : currentText} icon="gauge"
      chevron={available} title={tooltip} disabled={disabled || !available}
      aria-label={msg('推理强度：') + currentText} aria-haspopup={available ? 'dialog' : undefined}
      aria-expanded={available ? expanded : undefined} aria-controls={expanded ? id : undefined}
      onClick={() => expanded ? close(false) : open()}
      onKeyDown={e => {
        if (e.nativeEvent.isComposing || e.keyCode === 229) return
        if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
          e.preventDefault()
          e.stopPropagation()
          if (expanded) range.current?.focus()
          else open()
        } else if (e.key === 'Escape' && expanded) {
          e.preventDefault()
          e.stopPropagation()
          close(true)
        }
      }}/>
    {expanded && <div role="dialog" id={id} aria-label={msg("调整推理强度")} className={'ui-menu reasoning-effort-pop ' + (geometry.above ? 'top-start' : 'bottom-start')}
      style={{ left: geometry.left }} onKeyDown={e => {
        if (e.nativeEvent.isComposing || e.keyCode === 229 ||
            (e.key !== 'Escape' && !(e.key === 'Enter' && e.target === range.current))) return
        e.preventDefault()
        e.stopPropagation()
        close(true)
      }}>
      <div className="reasoning-effort-heading">
        <div className="reasoning-effort-top">
          <strong>{msg("推理强度")}</strong>
          <span className="reasoning-effort-value" title={current.label}>{current.label}</span>
        </div>
        <span className="reasoning-effort-model" title={modelTitle}>{modelTitle}</span>
      </div>
      <div className="reasoning-effort-body">
        <div className="reasoning-effort-slider-wrap">
          <input type="range" min={0} max={options.length - 1} step={1} value={selected} ref={range}
            style={{ '--effort-progress': `${progress}%` } as CSSProperties}
            aria-label={msg("推理强度档位")} aria-valuetext={current.label} onKeyDown={sliderKey}
            onChange={e => pick(e.currentTarget.valueAsNumber)}/>
        </div>
        <div className="reasoning-effort-steps" role="group" aria-label={msg("可用档位")}
          data-many={manySteps ? 'true' : undefined}
          style={!manySteps ? ({ '--effort-cols': options.length } as CSSProperties) : undefined}>
          {options.map((option, i) => <button type="button" key={option.id} aria-pressed={i === selected}
            aria-label={msg('选择 ') + option.label} title={option.label} onClick={() => pick(i)}><span>{option.short}</span></button>)}
        </div>
        <small className="reasoning-effort-foot">{msg("从下一条消息起生效，不改连接默认档位。")}</small>
      </div>
    </div>}
  </div>
}
