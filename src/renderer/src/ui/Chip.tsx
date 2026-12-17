import type { ButtonHTMLAttributes, ReactNode, Ref } from 'react'
import { Icon, type IconName } from '../icons'
import './kit.css'

export type ChipTone = 'default' | 'mode' | 'attention' | 'running'

/**
 * A compact button that shows one setting or one count: a muted category name, then its current value.
 * The composer's mode, model, rule and permission controls and the title bar's panel switches are chips.
 */
export default function Chip({ ref, label, value, icon, tone = 'default', chevron = false, className, children, ...button }: {
  ref?: Ref<HTMLButtonElement>
  /** The category, e.g. 权限. Optional when the value explains itself. */
  label?: string
  value?: ReactNode
  icon?: IconName
  tone?: ChipTone
  /** Draw a down arrow when the chip opens a menu. */
  chevron?: boolean
  children?: ReactNode
} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'value'>) {
  return <button ref={ref} type="button" {...button}
    className={'ui-chip' + (tone === 'default' ? '' : ' ' + tone) + (className ? ' ' + className : '')}>
    {icon && <Icon name={icon} size={13}/>}
    {label && <span className="ui-chip-label">{label}</span>}
    {value !== undefined && <span className="ui-chip-value">{value}</span>}
    {children}
    {chevron && <Icon name="chevron" size={11} className="ui-chip-chevron"/>}
  </button>
}
