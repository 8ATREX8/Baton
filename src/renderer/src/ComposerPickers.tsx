import { presetText } from '../../shared/dispatchPresets'
import { msg } from '../../shared/locale'
import type { JobMode, Strategy } from '../../shared/types'
import { Icon, MODE_META } from './icons'
import Chip from './ui/Chip'
import Menu, { type MenuPlacement } from './ui/Menu'

const MODES = Object.keys(MODE_META) as JobMode[]

/** Wide composers expose the alternatives directly. The current mode keeps its keyboard menu. */
export function ModePicker({ mode, locked = false, disabled, placement = 'top-start', onChange }: {
  /** Locked while a turn of the conversation runs or waits: a switch applies from the next message. */
  mode: JobMode; locked?: boolean; disabled?: boolean; placement?: MenuPlacement; onChange?: (mode: JobMode) => void
}) {
  const meta = MODE_META[mode]
  if (locked) return <Chip className="mode-chip" tone="mode" icon={meta.icon} value={meta.label} disabled aria-label={msg('工作方式：') + meta.label}
    title={meta.label + msg("：") + meta.hint + msg('\n当前回合结束后可以切换工作方式。')}/>
  const current = <Menu label={msg("工作方式")} heading={msg("工作方式")} numbered value={mode} disabled={disabled} placement={placement} onSelect={m => onChange?.(m)}
    items={MODES.map(m => ({ value: m, label: MODE_META[m].label, description: MODE_META[m].hint }))}
    trigger={props => <Chip {...props} className="mode-chip" tone="mode" icon={meta.icon} value={meta.label} chevron
      aria-label={msg('工作方式：') + meta.label} title={meta.hint}/>}/>
  return <div className={'mode-switch selected-' + mode} role="group" aria-label={msg("切换工作方式")}>
    {current}
    {MODES.filter(next => next !== mode).map(next =>
      <button key={next} type="button" className={'mode-shortcut ' + next} disabled={disabled}
        aria-label={msg('切换到') + MODE_META[next].label} title={MODE_META[next].hint}
        onClick={event => {
          event.currentTarget.parentElement?.querySelector<HTMLButtonElement>('.mode-chip')?.focus()
          onChange?.(next)
        }}>
        <Icon name={MODE_META[next].icon} size={13}/>{MODE_META[next].label}
      </button>)}
  </div>
}

/**
 * The dispatch rule for 派单 messages. A strategy that was since deleted from settings stays listed while it
 * is the current one, so the chip never shows a value the menu cannot.
 */
export function StrategyPicker({ value, strategies, pending = false, disabled, disabledReason, placement = 'top-start', onChange }: {
  value: Pick<Strategy, 'id' | 'name'>; strategies: Strategy[]; pending?: boolean; disabled?: boolean; disabledReason?: string
  placement?: MenuPlacement
  onChange: (id: string) => void
}) {
  const items = [...(strategies.some(s => s.id === value.id) ? [] : [value]), ...strategies]
    .map(s => ({ value: s.id, label: presetText(s.id, s.name), description: 'description' in s ? presetText(s.id, (s as Strategy).description ?? '') : undefined }))
  const title = disabled && disabledReason ? disabledReason
    : msg('派单规则决定主导模型和各难度用哪些模型执行、验收。') + (pending ? msg('从下一条消息开始生效，已有回合不变。') : '')
  return <Menu label={msg("派单规则")} heading={msg("派单规则")} value={value.id} disabled={disabled} placement={placement} onSelect={onChange} items={items}
    trigger={props => <Chip {...props} className={'strategy-chip' + (pending ? ' pending' : '')} icon="route" label={msg("规则")} value={presetText(value.id, value.name)}
      chevron={!disabled} aria-label={msg('派单规则：') + presetText(value.id, value.name)} title={title}>
      {pending && <small className="strategy-pending">{msg("下条生效")}</small>}
    </Chip>}/>
}
