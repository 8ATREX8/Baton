// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AgentAvailability, ModelConnection, Settings } from '../../shared/types'
import { AvailabilityContext } from './AvailabilityBar'
import SettingsDialog from './SettingsDialog'

let host: HTMLDivElement, root: Root
const connections: ModelConnection[] = [
  { id:'one', name:'首选', provider:'same', protocol:'claude-cli', models:[], tierCount:1 },
  { id:'two', name:'备用', provider:'same', protocol:'codex-cli', models:[], tierCount:1 },
  { id:'api', name:'按量', provider:'same', protocol:'openai-api', models:[], tierCount:1 }
]
const rows: AgentAvailability[] = [
  {agent:'one', state:'ok', dailyUsage:{usd:0.1, tokens:1200}},
  {agent:'two', state:'ok', dailyUsage:{usd:0, tokens:500, unknownUsd:true}},
  {agent:'api', state:'ok', dailyUsage:{usd:0.2, tokens:100, estimated:true}}
]
const onSave = vi.fn(async (_settings: Settings) => {})
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  onSave.mockClear()
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})
const render = (override: Partial<Settings> = {}) => act(async () => {
  root.render(<AvailabilityContext.Provider value={{rows,checked:true,connections,error:'',update:vi.fn()}}>
    <SettingsDialog settings={{activeStrategyId:'balanced',maxParallel:2,repos:{},...override}}
      strategies={[]} models={null} connections={connections} jobs={[]} repo="" initialSection="budget"
      onConnections={vi.fn()} onSave={onSave} onStrategies={vi.fn()} onClose={vi.fn()}/>
  </AvailabilityContext.Provider>)
})
const field = (label: string) => host.querySelector<HTMLInputElement>('[aria-label="' + label + '"]')!
const enter = (label: string, value: string) => act(async () => {
  const el = field(label)
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(el,value)
  el.dispatchEvent(new Event('input',{bubbles:true}))
})
const save = () => act(async () => {
  Array.from(host.querySelectorAll('button')).find(button => button.textContent?.trim() === '保存')!.click()
})

it('saves both limits per connection, shows live usage and offers paid-mode avoidance for CLI only', async () => {
  await render({avoidClaudeOverage:false})
  expect(host.querySelectorAll('.budget-card')).toHaveLength(3)
  expect(host.querySelectorAll('.budget-card input[type=checkbox]')).toHaveLength(2)
  expect(field('首选 自动避开付费额度').checked).toBe(false)
  expect(field('备用 自动避开付费额度').checked).toBe(true)
  expect(host.textContent).toContain('今日已用 1,200')
  expect(host.textContent).toContain('今日估算 $0.2')
  await act(async () => field('首选 自动避开付费额度').click())
  await enter('首选 每日 Token 上限','1200')
  await enter('备用 每日美元上限','1')
  expect(host.textContent).toContain('费用不完整')
  expect(host.textContent).toContain('已达每日 Token 上限')
  await enter('备用 每日美元上限','')
  await enter('按量 每日美元上限','0.25')
  await enter('按量 每日 Token 上限','500')
  await save()
  expect(onSave.mock.calls[0][0].connectionBudgets).toEqual({
    one:{avoidOverage:true,dailyTokens:1200},api:{dailyUsd:0.25,dailyTokens:500}
  })
})

it('preserves the old shared limit, validates the draft before saving and distinguishes zero from unlimited', async () => {
  await render({claudeDailyBudgetUsd:3,connectionBudgets:{api:{dailyUsd:5}}})
  expect(host.textContent).toContain('Anthropic 共享上限')
  await enter('按量 每日美元上限','')
  await enter('首选 每日 Token 上限','1.5')
  await save()
  expect(host.textContent).toContain('非负整数')
  expect(onSave).not.toHaveBeenCalled()
  await enter('首选 每日 Token 上限','0')
  expect(host.textContent).toContain('上限为 0，已暂停调用')
  await save()
  expect(onSave.mock.calls[0][0]).toMatchObject({claudeDailyBudgetUsd:3, connectionBudgets:{one:{dailyTokens:0}}})
  expect(onSave.mock.calls[0][0].connectionBudgets?.api).toBeUndefined()
})
