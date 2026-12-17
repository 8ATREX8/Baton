// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ModelOption } from '../../shared/types'
import ModelPicker, { RECENT_LIMIT } from './ModelPicker'
import type { Models } from './ui'

let host: HTMLDivElement, root: Root
beforeEach(() => {
  localStorage.clear()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const plain = (connectionName: string, id: string, label: string, tier: ModelOption['tier'] = 'mid'): ModelOption =>
  ({ id, label, tier, connectionName })
const effort = (connectionName: string, model: string, label: string, e: string, extra: Partial<ModelOption> = {}): ModelOption =>
  ({ id: model + '@' + e, label, tier: 'strong', connectionName, reasoning: { model, effort: e }, ...extra })
/** Seven families over two connections: enough for the search box. */
const many = (): Models => ({
  codex: [effort('Codex', 'gpt-5', 'GPT-5', 'low'), effort('Codex', 'gpt-5', 'GPT-5', 'medium', { familyDefault: true }),
    effort('Codex', 'gpt-5', 'GPT-5', 'high'), plain('Codex', 'o4-mini', 'o4 mini', 'cheap'), plain('Codex', 'codex-mini', 'Codex Mini')],
  claude: [plain('Claude', 'sonnet', 'Sonnet', 'strong'), plain('Claude', 'opus', 'Opus', 'strong'), plain('Claude', 'haiku', 'Haiku', 'cheap'),
    plain('Claude', 'claude-3-7', 'Claude 3.7')]
})
const few = (): Models => ({ codex: [plain('Codex', 'o4-mini', 'o4 mini'), plain('Codex', 'codex-mini', 'Codex Mini')] })

async function render(models: Models, over: Partial<Parameters<typeof ModelPicker>[0]> = {}) {
  const onChange = vi.fn()
  await act(async () => root.render(<ModelPicker models={models} label="模型" onChange={onChange}
    auto={{ title: '自动', detail: '按派单规则选择' }} {...over}/>))
  return onChange
}
const $ = <T extends Element = HTMLElement>(selector: string) => host.querySelector<T & HTMLElement>(selector)
const byLabel = (name: string) => $<HTMLButtonElement>(`[aria-label="${name}"]`)!
const click = (el: Element) => act(async () => (el as HTMLElement).click())
const key = (el: Element, k: string, init: KeyboardEventInit = {}) => act(async () => {
  el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init }))
})
const typeInto = (input: HTMLInputElement, text: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, text)
  input.dispatchEvent(new Event('input', { bubbles: true }))
})
/** The models listed under their connections (not the automatic choice or the recent row). */
const listed = () => [...host.querySelectorAll<HTMLElement>('.picker-list .picker-group:not(.picker-recent) [role=option]')].map(o => o.title)
const openPicker = () => click(byLabel('模型'))

it('shows a search box only for more than five model families and filters as you type, ignoring case', async () => {
  await render(few())
  await openPicker()
  expect($('[aria-label="搜索模型"]')).toBeNull()
  await openPicker()

  await render(many())
  await openPicker()
  const search = $<HTMLInputElement>('input[aria-label="搜索模型"]')!
  expect(search.placeholder).toBe('搜索模型或连接…')
  // Display name, case-insensitive.
  await typeInto(search, 'SONN')
  expect(listed()).toEqual(['sonnet'])
  // Raw model ID.
  await typeInto(search, 'claude-3')
  expect(listed()).toEqual(['claude-3-7'])
  // Connection name: the whole connection.
  await typeInto(search, 'codex')
  expect(listed()).toEqual(['gpt-5@medium', 'o4-mini', 'codex-mini'])
  // Tier label (派单档位).
  const tier = host.querySelector('.picker-list .tier')!.textContent!
  await typeInto(search, tier)
  expect(listed().length).toBeGreaterThan(0)
  // Nothing matches.
  await typeInto(search, 'zzz')
  expect(listed()).toEqual([])
  expect($('.picker-empty')!.textContent).toBe('没有匹配的模型')
})

it('opens every matching group while searching without changing the saved folding, and clears with the button', async () => {
  localStorage.setItem('baton.pickerCollapsed', JSON.stringify(['codex', 'claude']))
  await render(many())
  await openPicker()
  expect(listed()).toEqual([]) // both connections start folded, as saved
  const search = $<HTMLInputElement>('input[aria-label="搜索模型"]')!
  await typeInto(search, 'o')
  expect(listed()).toEqual(expect.arrayContaining(['o4-mini', 'opus']))
  // A header click during a search does not fold or save anything.
  await click(host.querySelector('.picker-group-head')!)
  expect(localStorage.getItem('baton.pickerCollapsed')).toBe(JSON.stringify(['codex', 'claude']))
  await click(byLabel('清空搜索'))
  expect(search.value).toBe('')
  expect(document.activeElement).toBe(search)
  expect(listed()).toEqual([])
  expect(localStorage.getItem('baton.pickerCollapsed')).toBe(JSON.stringify(['codex', 'claude']))
})

it('Esc clears the search words first and closes the popover on the next press; a letter typed in the list goes to search', async () => {
  await render(many())
  await openPicker()
  const focused = document.activeElement as HTMLElement
  expect(focused.getAttribute('role')).toBe('option')
  // Typing while the list has focus moves to the search box.
  await key(focused, 'h')
  const search = $<HTMLInputElement>('input[aria-label="搜索模型"]')!
  expect(document.activeElement).toBe(search)
  await typeInto(search, 'haiku')
  await key(search, 'Escape')
  expect(search.value).toBe('')
  expect($('[role=dialog]')).not.toBeNull()
  await key(search, 'Escape')
  expect($('[role=dialog]')).toBeNull()
  expect(document.activeElement).toBe(byLabel('模型'))
})

it('Enter in the search box takes the first match, and ArrowDown moves into the list', async () => {
  const onChange = await render(many())
  await openPicker()
  const search = $<HTMLInputElement>('input[aria-label="搜索模型"]')!
  await typeInto(search, 'opus')
  await key(search, 'ArrowDown')
  expect((document.activeElement as HTMLElement).title).toBe('opus')
  search.focus()
  await key(search, 'Enter')
  expect(onChange).toHaveBeenLastCalledWith({ agent: 'claude', model: 'opus' })
  expect($('[role=dialog]')).toBeNull()
})

it('remembers the last three models chosen, newest first, without repeats or the automatic choice', async () => {
  const models = many()
  const onChange = await render(models)
  const pick = async (title: string) => { await openPicker(); await click($(`.picker-list .picker-group:not(.picker-recent) [role=option][title="${title}"]`)!) }
  await pick('sonnet')
  await pick('opus')
  await pick('sonnet')
  await pick('haiku')
  await pick('o4-mini')
  await openPicker()
  await click($('.picker-option.auto')!)
  expect(onChange).toHaveBeenLastCalledWith(undefined)
  expect(JSON.parse(localStorage.getItem('baton.recentModels')!)).toEqual([
    { agent: 'codex', model: 'o4-mini' }, { agent: 'claude', model: 'haiku' }, { agent: 'claude', model: 'sonnet' }])
  expect(RECENT_LIMIT).toBe(3)

  // Shown under the automatic choice, with the connection named; picking one there chooses it in one step.
  await openPicker()
  const recent = $('[role=group][aria-label="最近常用"]')!
  const list = $('.picker-list')!
  expect(list.firstElementChild!.classList.contains('auto')).toBe(true)
  expect(list.children[1]).toBe(recent)
  expect([...recent.querySelectorAll<HTMLElement>('[role=option]')].map(o => o.title)).toEqual(['o4-mini', 'haiku', 'sonnet'])
  expect(recent.textContent).toContain('Claude')
  await click(recent.querySelector('[title="haiku"]')!)
  expect(onChange).toHaveBeenLastCalledWith({ agent: 'claude', model: 'haiku' })

  // Hidden while searching.
  await openPicker()
  await typeInto($<HTMLInputElement>('input[aria-label="搜索模型"]')!, 'o')
  expect($('[aria-label="最近常用"]')).toBeNull()
})

it('drops recent models that are no longer offered', async () => {
  localStorage.setItem('baton.recentModels', JSON.stringify([{ agent: 'gone', model: 'x' }, { agent: 'claude', model: 'retired' },
    { agent: 'claude', model: 'opus' }, 'junk']))
  const onChange = await render(many())
  await openPicker()
  expect([...host.querySelectorAll<HTMLElement>('[aria-label="最近常用"] [role=option]')].map(o => o.title)).toEqual(['opus'])
  await click($('[aria-label="最近常用"] [title="opus"]')!)
  expect(onChange).toHaveBeenCalledWith({ agent: 'claude', model: 'opus' })
  expect(JSON.parse(localStorage.getItem('baton.recentModels')!)).toEqual([{ agent: 'claude', model: 'opus' }])
})

it('opens reasoning effort in a side card beside the list on click, chooses one and closes; the row echoes the chosen effort', async () => {
  const onChange = await render(many(), { value: { agent: 'codex', model: 'gpt-5@high' } })
  await openPicker()
  const expand = byLabel('选择 gpt-5 推理强度')
  expect(expand.getAttribute('aria-haspopup')).toBe('listbox')
  expect(expand.dataset.family).toBe('codex:gpt-5')
  expect(expand.querySelector('.picker-effort-badge')!.textContent).toContain('high')
  await click(expand)
  const side = $('.picker-side')!
  expect(side.classList.contains('right')).toBe(true)
  // The main list stays where it was; the effort list is its own listbox beside it.
  expect($('.picker-list')!.getAttribute('aria-label')).toBe('模型')
  expect($('[aria-label="返回模型列表"]')).toBeNull()
  const efforts = [...side.querySelectorAll<HTMLElement>('[role=listbox][aria-label="推理强度"] [role=option]')]
  expect(efforts.map(o => o.title)).toEqual(['gpt-5@low', 'gpt-5@medium', 'gpt-5@high'])
  expect(efforts[1].textContent).toContain('默认')
  expect(document.activeElement).toBe(efforts[2]) // the chosen effort takes focus
  await click(efforts[0])
  expect(onChange).toHaveBeenLastCalledWith({ agent: 'codex', model: 'gpt-5@low' })
  expect($('[role=dialog]')).toBeNull()
  expect($('.picker-side')).toBeNull()
})

it('ArrowRight opens the side card from the row and ArrowLeft or Esc closes it, returning focus to the row', async () => {
  await render(many())
  await openPicker()
  const row = $('.picker-family-row [role=option]')!
  row.focus()
  await key(row, 'ArrowRight')
  const efforts = () => [...host.querySelectorAll<HTMLElement>('.picker-side [role=option]')]
  expect(efforts()).toHaveLength(3)
  expect(document.activeElement).toBe(efforts()[1]) // the default effort, since none is chosen yet
  await key(document.activeElement!, 'ArrowDown')
  expect(document.activeElement).toBe(efforts()[2])
  await key(document.activeElement!, 'ArrowLeft')
  expect($('.picker-side')).toBeNull()
  expect(document.activeElement).toBe(byLabel('选择 gpt-5 推理强度'))
  // Esc closes the card first and leaves the popover open.
  await key(document.activeElement!, 'ArrowRight')
  expect($('.picker-side')).not.toBeNull()
  await key(document.activeElement!, 'Escape')
  expect($('.picker-side')).toBeNull()
  expect($('[role=dialog]')).not.toBeNull()
})

it('hover opens the side card after a short pause and keeps it open while the pointer moves into it', async () => {
  vi.useFakeTimers()
  await render(many())
  await openPicker()
  const row = $('.picker-family-row')!
  const before = document.activeElement
  await act(async () => { row.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, relatedTarget: document.body })) })
  expect($('.picker-side')).toBeNull()
  await act(async () => { vi.advanceTimersByTime(150) })
  const side = $('.picker-side')!
  expect(side).not.toBeNull()
  // A passing pointer does not take focus away from where it was.
  expect(document.activeElement).toBe(before)
  // Leaving the row toward the card, then entering the card, keeps it open.
  await act(async () => { row.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: side })) })
  await act(async () => { side.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, relatedTarget: row })) })
  await act(async () => { vi.advanceTimersByTime(500) })
  expect($('.picker-side')).not.toBeNull()
  // Leaving the card for good closes it after the grace period.
  await act(async () => { side.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body })) })
  await act(async () => { vi.advanceTimersByTime(100) })
  expect($('.picker-side')).not.toBeNull()
  await act(async () => { vi.advanceTimersByTime(300) })
  expect($('.picker-side')).toBeNull()
})

it('flips the side card to the left when the right has no room, and falls back to the in-place list when neither side fits', async () => {
  const rect = (left: number, right: number) => ({ left, right, top: 100, bottom: 400, width: right - left, height: 300, x: left, y: 100, toJSON() {} }) as DOMRect
  let popBox = rect(700, 1040)
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    return this.classList.contains('picker-pop') ? popBox : rect(0, 0)
  })
  vi.stubGlobal('innerWidth', 1100)
  const onChange = await render(many())
  await openPicker()
  await click(byLabel('选择 gpt-5 推理强度'))
  expect($('.picker-side')!.classList.contains('left')).toBe(true)
  await key(document.activeElement!, 'Escape')

  // A narrow window: no room either side, so the effort list replaces the main list with a way back.
  popBox = rect(10, 350)
  vi.stubGlobal('innerWidth', 360)
  await click(byLabel('选择 gpt-5 推理强度'))
  expect($('.picker-side')).toBeNull()
  expect($('.picker-list')!.getAttribute('aria-label')).toBe('推理强度')
  expect([...host.querySelectorAll<HTMLElement>('[aria-label="推理强度"] [role=option]')]).toHaveLength(3)
  await click(byLabel('返回模型列表'))
  expect($('.picker-list')!.getAttribute('aria-label')).toBe('模型')
  expect(document.activeElement).toBe(byLabel('选择 gpt-5 推理强度'))
  await click(byLabel('选择 gpt-5 推理强度'))
  await click(host.querySelectorAll('[aria-label="推理强度"] [role=option]')[2])
  expect(onChange).toHaveBeenLastCalledWith({ agent: 'codex', model: 'gpt-5@high' })
})

it('keeps the footer actions and closes before running them', async () => {
  const onCompare = vi.fn(), onManage = vi.fn()
  await render(many(), { onCompare, onManage })
  await openPicker()
  await click([...host.querySelectorAll('button')].find(b => b.textContent === '查看模型成本对比')!)
  expect(onCompare).toHaveBeenCalledOnce()
  expect($('[role=dialog]')).toBeNull()
  await openPicker()
  await click([...host.querySelectorAll('button')].find(b => b.textContent === '添加或管理模型连接')!)
  expect(onManage).toHaveBeenCalledOnce()
})
