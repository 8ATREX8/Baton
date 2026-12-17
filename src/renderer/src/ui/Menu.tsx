import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react'
import { Icon } from '../icons'
import './kit.css'

export interface MenuItem<T extends string> {
  value: T
  label: string
  description?: string
  disabled?: boolean
  /** Why the item cannot be picked, shown as its tooltip. */
  disabledReason?: string
}

/** Everything a trigger needs to open the menu and describe it to assistive technology. */
export interface MenuTriggerProps {
  ref: RefObject<HTMLButtonElement | null>
  'aria-haspopup': 'menu'
  'aria-expanded': boolean
  'aria-controls'?: string
  disabled?: boolean
  onClick: () => void
  onKeyDown: (e: KeyboardEvent<HTMLButtonElement>) => void
}

export type MenuPlacement = 'top-start' | 'top-end' | 'bottom-start' | 'bottom-end'

/** Typing with an input method sends key events for its own candidate list; a menu must not act on them. */
function composing(e: KeyboardEvent) {
  return e.nativeEvent.isComposing || e.keyCode === 229
}

/**
 * A popup list opened from a trigger the caller draws (usually a Chip). With `value` it is a single choice:
 * items are radio items and the chosen one is checked. Without it, each item is an action.
 *
 * Keyboard: ↑/↓ on the trigger open it; inside, ↑/↓ move, Home/End jump, Enter or Space picks, 1–9 pick by
 * position when `numbered`, Esc closes and hands focus back to the trigger. Tab moves focus on as usual, which closes it.
 */
export default function Menu<T extends string>({ label, heading, items, value, numbered = false, placement = 'top-end', disabled = false, onSelect, trigger, footer }: {
  /** Accessible name of the list. */
  label: string
  /** Optional visible heading above the items. */
  heading?: string
  items: MenuItem<T>[]
  value?: T
  numbered?: boolean
  placement?: MenuPlacement
  disabled?: boolean
  onSelect: (value: T) => void
  trigger: (props: MenuTriggerProps) => ReactNode
  /** Optional secondary section rendered below the primary items (e.g. chat web search inside permissions). */
  footer?: (close: () => void) => ReactNode
}) {
  const [open, setOpen] = useState(false)
  const focusOnOpen = useRef<'chosen' | 'last'>('chosen')
  const triggerRef = useRef<HTMLButtonElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const wrap = useRef<HTMLDivElement>(null)
  const id = useId()
  const radio = value !== undefined
  const expanded = open && !disabled

  const enabledButtons = () => Array.from(list.current?.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]:not(:disabled)') ?? [])

  useLayoutEffect(() => {
    if (!expanded) return
    const buttons = enabledButtons()
    const chosen = list.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]:not(:disabled)')
    const target = focusOnOpen.current === 'last' ? buttons.at(-1) : chosen ?? buttons[0]
    target?.focus({ preventScroll: true })
  }, [expanded])

  useEffect(() => {
    if (!expanded) return
    // Clicking or tabbing anywhere else closes the menu without picking anything.
    const outside = (e: Event) => { if (!wrap.current?.contains(e.target as Node)) setOpen(false) }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('focusin', outside)
    return () => { document.removeEventListener('pointerdown', outside); document.removeEventListener('focusin', outside) }
  }, [expanded])

  function openMenu(focus: 'chosen' | 'last') {
    if (disabled) return
    focusOnOpen.current = focus
    setOpen(true)
  }
  function close() {
    setOpen(false)
    triggerRef.current?.focus({ preventScroll: true })
  }
  function pick(item: MenuItem<T>) {
    if (item.disabled) return
    close()
    // Choosing what is already chosen changes nothing, so the caller is not told about it.
    if (!radio || item.value !== value) onSelect(item.value)
  }

  function onListKey(e: KeyboardEvent<HTMLDivElement>) {
    if (composing(e) || e.altKey || e.ctrlKey || e.metaKey) return
    const buttons = enabledButtons()
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement)
    const move = (to: number) => buttons[(to + buttons.length) % buttons.length]?.focus()
    if (e.key === 'ArrowDown') move(index + 1)
    else if (e.key === 'ArrowUp') move(index < 0 ? -1 : index - 1)
    else if (e.key === 'Home') move(0)
    else if (e.key === 'End') move(-1)
    else if (e.key === 'Escape') close()
    // Tab is left to the browser: focus moving out of the menu closes it, as does a click elsewhere.
    else if (numbered && /^[1-9]$/.test(e.key)) {
      const item = items[Number(e.key) - 1]
      if (!item || item.disabled) return
      pick(item)
    } else if (e.key === 'Enter' || e.key === ' ') {
      const activeBtn = buttons[index]
      const item = items.find(it => it.value === activeBtn?.dataset.value)
      if (item) pick(item)
      else if (activeBtn) activeBtn.click()
      else return
    } else return
    e.preventDefault()
    e.stopPropagation()
  }

  const triggerProps: MenuTriggerProps = {
    ref: triggerRef, 'aria-haspopup': 'menu', 'aria-expanded': expanded, 'aria-controls': expanded ? id : undefined, disabled,
    onClick: () => expanded ? setOpen(false) : openMenu('chosen'),
    onKeyDown: e => {
      if (composing(e) || expanded) return
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault()
        openMenu(e.key === 'ArrowUp' ? 'last' : 'chosen')
      }
    }
  }

  return <div className={'ui-menu-wrap'} ref={wrap}>
    {trigger(triggerProps)}
    {expanded && <div className={'ui-menu ' + placement} role="menu" id={id} aria-label={label} ref={list} onKeyDown={onListKey}>
      {heading && <div className="ui-menu-heading" aria-hidden="true">{heading}</div>}
      {items.map((item, i) => {
        const checked = radio && item.value === value
        return <button type="button" key={item.value} data-value={item.value} role={radio ? 'menuitemradio' : 'menuitem'}
          aria-checked={radio ? checked : undefined} tabIndex={-1} disabled={item.disabled} title={item.disabled ? item.disabledReason : undefined}
          aria-keyshortcuts={numbered && i < 9 ? String(i + 1) : undefined} onClick={() => pick(item)}>
          {numbered && i < 9 && <kbd aria-hidden="true">{i + 1}</kbd>}
          <span className="ui-menu-text"><b>{item.label}</b>{item.description && <small>{item.description}</small>}</span>
          {checked && <Icon name="check" size={14}/>}
        </button>
      })}
      {footer?.(close)}
    </div>}
  </div>
}
