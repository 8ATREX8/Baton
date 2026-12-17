import { msg } from '../../../shared/locale'
import './kit.css'

const KEY_SYMBOL: Record<string, string> = {
  Enter: '↵', Escape: 'Esc', ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→', get Space() { return msg('空格') }
}
const ARIA_KEY: Record<string, string> = { Ctrl: 'Control', Esc: 'Escape', Space: 'Space' }

/** 'Ctrl+Shift+F' → ['Ctrl', 'Shift', 'F']. A lone '+' stays a key of its own. */
export function shortcutKeys(shortcut: string): string[] {
  if (shortcut === '+') return ['+']
  return shortcut.split('+').map(key => key.trim()).filter(Boolean)
}

/** The value for aria-keyshortcuts, which spells modifiers the way the platform names them. */
export function ariaShortcut(shortcut: string): string {
  return shortcutKeys(shortcut).map(key => ARIA_KEY[key] ?? key).join('+')
}

/**
 * A visible hint for a keyboard shortcut. It is hidden from screen readers: the control it describes
 * carries the same shortcut in aria-keyshortcuts, so it is announced once, with the control.
 */
export default function Kbd({ keys, className }: { keys: string; className?: string }) {
  return <span className={'ui-kbd' + (className ? ' ' + className : '')} aria-hidden="true">
    {shortcutKeys(keys).map((key, i) => <kbd key={i}>{KEY_SYMBOL[key] ?? key}</kbd>)}
  </span>
}
