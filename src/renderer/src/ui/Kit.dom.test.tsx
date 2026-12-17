// @vitest-environment happy-dom
import { act, createRef, useState, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { JobStatus, SubtaskStatus } from '../../../shared/types'
import Chip from './Chip'
import Kbd, { ariaShortcut, shortcutKeys } from './Kbd'
import Menu, { type MenuItem } from './Menu'
import StatusIcon, { STATUS_KIND_LABEL, jobStatusKind, subtaskStatusKind } from './StatusIcon'

let host: HTMLDivElement, root: Root
const render = (node: ReactNode) => act(async () => root.render(node))
const click = (el: Element) => act(async () => (el as HTMLElement).click())
const key = (el: Element, k: string, init: KeyboardEventInit = {}) =>
  act(async () => { el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init })) })
const $ = <T extends Element = HTMLElement>(selector: string) => host.querySelector<T & HTMLElement>(selector)
const items = () => Array.from(host.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]'))
const focused = () => document.activeElement as HTMLElement | null

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})

const PERMISSIONS: MenuItem<'auto' | 'ask' | 'acceptEdits' | 'plan'>[] = [
  { value: 'auto', label: '自动', description: '安全操作直接继续' },
  { value: 'ask', label: '手动确认' },
  { value: 'acceptEdits', label: '接受编辑', disabled: true, disabledReason: '这个连接不能自动接受编辑' },
  { value: 'plan', label: '计划' }
]

/** A permission chip wired the way the composer will use it, with the choice kept in state. */
function PermissionMenu({ onSelect, disabled }: { onSelect: (v: string) => void; disabled?: boolean }) {
  const [mode, setMode] = useState<typeof PERMISSIONS[number]['value']>('ask')
  return <>
    <Menu label="权限模式" heading="权限模式" items={PERMISSIONS} value={mode} numbered disabled={disabled}
      onSelect={v => { setMode(v); onSelect(v) }}
      trigger={props => <Chip {...props} label="权限" value={PERMISSIONS.find(p => p.value === mode)!.label} chevron/>}/>
    <button type="button" id="elsewhere">别处</button>
  </>
}

it('Kbd draws each key with readable symbols and stays out of the accessibility tree', async () => {
  expect(shortcutKeys('Ctrl+Shift+F')).toEqual(['Ctrl', 'Shift', 'F'])
  expect(shortcutKeys('+')).toEqual(['+'])
  expect(ariaShortcut('Ctrl+K')).toBe('Control+K')
  expect(ariaShortcut('Esc')).toBe('Escape')
  await render(<Kbd keys="Ctrl+Enter"/>)
  const kbd = $('.ui-kbd')!
  expect(kbd.getAttribute('aria-hidden')).toBe('true')
  expect(Array.from(kbd.querySelectorAll('kbd'), k => k.textContent)).toEqual(['Ctrl', '↵'])
})

it('StatusIcon maps every job and subtask status to one of six shapes, with a spoken label', async () => {
  const jobs: Record<JobStatus, string> = { queued: 'waiting', planning: 'running', running: 'running', review: 'attention',
    merged: 'passed', answered: 'passed', failed: 'failed', cancelled: 'idle', discarded: 'idle' }
  for (const [status, kind] of Object.entries(jobs)) expect(jobStatusKind(status as JobStatus)).toBe(kind)
  const subtasks: Record<SubtaskStatus, string> = { waiting: 'waiting', running: 'running', verifying: 'running', passed: 'passed',
    failed: 'failed', blocked: 'failed', cancelled: 'idle' }
  for (const [status, kind] of Object.entries(subtasks)) expect(subtaskStatusKind(status as SubtaskStatus)).toBe(kind)

  await render(<><StatusIcon kind="attention"/><StatusIcon kind="running" label="2 个子任务正在运行"/></>)
  const [attention, running] = Array.from(host.querySelectorAll('.ui-status'))
  expect(attention.getAttribute('role')).toBe('img')
  expect(attention.getAttribute('aria-label')).toBe(STATUS_KIND_LABEL.attention)
  expect(attention.classList.contains('attention')).toBe(true)
  expect(running.getAttribute('aria-label')).toBe('2 个子任务正在运行')
  expect(running.querySelector('svg')!.getAttribute('aria-hidden')).toBe('true')
})

it('Chip shows its category and value, takes a tone, forwards its ref and stays a plain button', async () => {
  const ref = createRef<HTMLButtonElement>()
  const onClick = vi.fn()
  await render(<><Chip ref={ref} label="改动" value="+86" tone="attention" onClick={onClick} aria-pressed="false"/>
    <Chip value="只读" disabled title="讨论始终只读"/></>)
  const [first, locked] = Array.from(host.querySelectorAll<HTMLButtonElement>('.ui-chip'))
  expect(ref.current).toBe(first)
  expect(first.type).toBe('button')
  expect(first.className).toBe('ui-chip attention')
  expect(first.querySelector('.ui-chip-label')!.textContent).toBe('改动')
  expect(first.querySelector('.ui-chip-value')!.textContent).toBe('+86')
  await click(first)
  expect(onClick).toHaveBeenCalledOnce()
  expect(locked.disabled).toBe(true)
  expect(locked.title).toBe('讨论始终只读')
  expect(locked.querySelector('.ui-chip-label')).toBeNull()
})

it('Menu opens on the chosen item, walks past disabled items, and picks with Enter', async () => {
  const onSelect = vi.fn()
  await render(<PermissionMenu onSelect={onSelect}/>)
  const trigger = $('.ui-chip')!
  expect(trigger.getAttribute('aria-haspopup')).toBe('menu')
  expect(trigger.getAttribute('aria-expanded')).toBe('false')

  await click(trigger)
  const menu = $('[role="menu"]')!
  expect(trigger.getAttribute('aria-expanded')).toBe('true')
  expect(trigger.getAttribute('aria-controls')).toBe(menu.id)
  expect(menu.getAttribute('aria-label')).toBe('权限模式')
  expect(items().map(b => b.getAttribute('role'))).toEqual(Array(4).fill('menuitemradio'))
  expect(focused()?.textContent).toContain('手动确认')
  expect(items()[1].getAttribute('aria-checked')).toBe('true')
  expect(items()[2].disabled).toBe(true)
  expect(items()[2].title).toBe('这个连接不能自动接受编辑')

  await key(focused()!, 'ArrowDown')
  expect(focused()?.textContent).toContain('计划')
  await key(focused()!, 'ArrowDown')
  expect(focused()?.textContent).toContain('自动')
  await key(focused()!, 'ArrowUp')
  expect(focused()?.textContent).toContain('计划')
  await key(focused()!, 'Home')
  expect(focused()?.textContent).toContain('自动')
  await key(focused()!, 'End')
  expect(focused()?.textContent).toContain('计划')

  await key(focused()!, 'Enter')
  expect(onSelect).toHaveBeenCalledWith('plan')
  expect($('[role="menu"]')).toBeNull()
  expect(focused()).toBe(trigger)
  expect(trigger.querySelector('.ui-chip-value')!.textContent).toBe('计划')
})

it('Menu picks by number, ignores disabled numbers, and does not report re-choosing the current item', async () => {
  const onSelect = vi.fn()
  await render(<PermissionMenu onSelect={onSelect}/>)
  await click($('.ui-chip')!)
  await key(focused()!, '3')
  expect(onSelect).not.toHaveBeenCalled()
  expect($('[role="menu"]')).not.toBeNull()
  await key(focused()!, '2')
  expect(onSelect).not.toHaveBeenCalled()
  expect($('[role="menu"]')).toBeNull()

  await click($('.ui-chip')!)
  await key(focused()!, '1')
  expect(onSelect).toHaveBeenCalledExactlyOnceWith('auto')
})

it('Menu closes on Esc with focus back on the trigger, and on an outside click without picking', async () => {
  const onSelect = vi.fn()
  await render(<PermissionMenu onSelect={onSelect}/>)
  const trigger = $('.ui-chip')!
  await click(trigger)
  await key(focused()!, 'Escape')
  expect($('[role="menu"]')).toBeNull()
  expect(focused()).toBe(trigger)

  await click(trigger)
  await act(async () => { $('#elsewhere')!.dispatchEvent(new Event('pointerdown', { bubbles: true })) })
  expect($('[role="menu"]')).toBeNull()
  await click(trigger)
  // Tab is the browser's: the menu does not swallow it, and focus landing outside closes the menu.
  const tab = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
  await act(async () => { focused()!.dispatchEvent(tab) })
  expect(tab.defaultPrevented).toBe(false)
  await act(async () => $('#elsewhere')!.focus())
  expect($('[role="menu"]')).toBeNull()
  expect(onSelect).not.toHaveBeenCalled()
})

it('Menu opens from the keyboard on the trigger and ignores keys sent while an input method is composing', async () => {
  const onSelect = vi.fn()
  await render(<PermissionMenu onSelect={onSelect}/>)
  const trigger = $('.ui-chip')!
  await key(trigger, 'ArrowDown', { isComposing: true })
  expect($('[role="menu"]')).toBeNull()
  await key(trigger, 'ArrowUp')
  expect(focused()?.textContent).toContain('计划')
  await key(focused()!, 'Enter', { isComposing: true })
  await key(focused()!, '1', { isComposing: true })
  expect($('[role="menu"]')).not.toBeNull()
  expect(onSelect).not.toHaveBeenCalled()
  await key(focused()!, 'Escape')
  await key(trigger, 'ArrowDown')
  expect(focused()?.textContent).toContain('手动确认')
})

it('a disabled Menu never opens', async () => {
  await render(<PermissionMenu onSelect={vi.fn()} disabled/>)
  const trigger = $<HTMLButtonElement>('.ui-chip')!
  expect(trigger.disabled).toBe(true)
  await click(trigger)
  await key(trigger, 'ArrowDown')
  expect($('[role="menu"]')).toBeNull()
})

it('an action Menu uses plain menu items and reports every pick', async () => {
  const onSelect = vi.fn()
  await render(<Menu label="更多操作" placement="bottom-end" items={[{ value: 'details', label: '运行详情' }, { value: 'discard', label: '丢弃' }]}
    onSelect={onSelect} trigger={props => <Chip {...props} icon="more" aria-label="更多操作"/>}/>)
  await click($('.ui-chip')!)
  expect($('[role="menu"]')!.classList.contains('bottom-end')).toBe(true)
  expect(items().map(b => [b.getAttribute('role'), b.hasAttribute('aria-checked')])).toEqual([['menuitem', false], ['menuitem', false]])
  expect(focused()?.textContent).toBe('运行详情')
  await click(items()[1])
  expect(onSelect).toHaveBeenCalledWith('discard')
  await click($('.ui-chip')!)
  await click(items()[1])
  expect(onSelect).toHaveBeenCalledTimes(2)
})
