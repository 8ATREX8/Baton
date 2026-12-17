// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { BatonApi, Settings, WebSearchKeyProvider } from '../../shared/types'
import SettingsDialog from './SettingsDialog'

const defaults: Settings = { activeStrategyId: 'balanced', maxParallel: 3, repos: {} }
let root: Root
let host: HTMLElement
let status: Record<WebSearchKeyProvider, boolean>
const save = vi.fn(async (_settings: Settings) => {})
const getWebSearchKeyStatus = vi.fn(async () => ({ ...status }))
const setWebSearchKey = vi.fn(async (provider: WebSearchKeyProvider, key: string | null) => { status[provider] = key !== null })

beforeEach(() => {
  vi.clearAllMocks()
  status = { tavily: false, brave: false }
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('confirm', vi.fn(() => true))
  vi.stubGlobal('baton', { getWebSearchKeyStatus, setWebSearchKey } satisfies Pick<BatonApi, 'getWebSearchKeyStatus' | 'setWebSearchKey'>)
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})

afterEach(async () => {
  await act(async () => { root.unmount() })
  host.remove()
  vi.unstubAllGlobals()
})

const render = (settings = defaults) => act(async () => root.render(
  <SettingsDialog settings={settings} strategies={[]} models={null} connections={[]} jobs={[]} repo=""
    onSave={save} onConnections={async () => {}} onStrategies={() => {}} onClose={() => {}}/>
))
const button = (label: string) => [...host.querySelectorAll('button')].find(el => el.textContent?.trim() === label)!
const click = (label: string) => act(async () => { button(label).click() })
const select = () => host.querySelector('select')!
const input = (type: 'password' | 'url') => host.querySelector<HTMLInputElement>('input[type=' + type + ']')!
const choose = (id: string) => act(async () => {
  const el = select()
  el.value = id
  el.dispatchEvent(new Event('change', { bubbles: true }))
})
const fill = (type: 'password' | 'url', value: string) => act(async () => {
  const el = input(type)
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value)
  el.dispatchEvent(new Event('input', { bubbles: true }))
})

it('offers the four engines in settings; the default stays unchanged when no custom provider is selected', async () => {
  await render()
  await click('联网搜索')
  expect([...select().options].map(el => el.value)).toEqual(['auto', 'tavily', 'brave', 'searxng'])
  expect(select().value).toBe('auto')
  expect(button('保存').disabled).toBe(true)
  expect(getWebSearchKeyStatus).not.toHaveBeenCalled()
  await choose('brave')
  await choose('auto')
  expect(button('保存').disabled).toBe(true)
})

it('validates a keyed selection and sends credentials only to the key setter', async () => {
  await render()
  await click('联网搜索')
  await choose('tavily')
  await click('保存')
  expect(save).not.toHaveBeenCalled()
  expect(host.textContent).toContain('请先保存 Tavily 的 API Key')
  await fill('password', 'synthetic-test-key')
  await click('保存 API Key')
  expect(setWebSearchKey).toHaveBeenCalledExactlyOnceWith('tavily', 'synthetic-test-key')
  expect(input('password').value).toBe('')
  await click('保存')
  expect(save).toHaveBeenCalledExactlyOnceWith({ ...defaults, webSearch: { provider: 'tavily' } })
  await click('清除 API Key')
  expect(setWebSearchKey).toHaveBeenLastCalledWith('tavily', null)
  expect(host.textContent).toContain('已清除 API Key')
})

it('isolates the two credentials and does not surface a rejected raw value', async () => {
  status.tavily = true
  await render()
  await click('联网搜索')
  await choose('tavily')
  expect(button('清除 API Key')).toBeDefined()
  await fill('password', 'tavily-typed')
  await choose('brave')
  expect(input('password').value).toBe('')
  expect(button('清除 API Key')).toBeUndefined()
  setWebSearchKey.mockRejectedValueOnce(new Error('brave-typed'))
  await fill('password', 'brave-typed')
  await click('保存 API Key')
  expect(host.querySelector('[role=alert]')?.textContent).toContain('无法保存 API Key')
  expect(host.textContent).not.toContain('brave-typed')
  expect(status).toEqual({ tavily: true, brave: false })
})

it('rejects invalid SearXNG addresses and normalises valid addresses with no credential API use', async () => {
  await render()
  await click('联网搜索')
  await choose('searxng')
  await fill('url', 'https://user:secret@search.example/?q=abc')
  await click('保存')
  expect(save).not.toHaveBeenCalled()
  expect(host.textContent).toContain('无凭据')
  await fill('url', 'https://search.example')
  await click('保存')
  expect(save).toHaveBeenCalledExactlyOnceWith({ ...defaults,
    webSearch: { provider: 'searxng', baseUrl: 'https://search.example/' } })
  expect(getWebSearchKeyStatus).not.toHaveBeenCalled()
  expect(setWebSearchKey).not.toHaveBeenCalled()
  await click('撤销修改')
  expect(select().value).toBe('auto')
})
