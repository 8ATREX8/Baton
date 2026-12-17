// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { BatonApi, ModelConnection } from '../../shared/types'
import { API_CONNECTION_PRESETS } from '../../shared/connectionPresets'
import ConnectionsPanel from './ConnectionsPanel'

let host: HTMLDivElement, root: Root
const discover = vi.fn<BatonApi['discoverModels']>()
const save = vi.fn<BatonApi['saveConnection']>()
const deleteConnection = vi.fn<BatonApi['deleteConnection']>()

const existingConnections: ModelConnection[] = [
  {
    id: 'codex',
    name: 'Codex',
    provider: 'openai',
    protocol: 'codex-cli',
    tierCount: 3,
    models: [{ id: 'gpt-6-luna', label: 'GPT-6 Luna', enabled: true, level: 'low' }]
  },
  {
    id: 'custom-api',
    name: 'Existing API',
    provider: 'deepseek',
    protocol: 'openai-api',
    baseUrl: 'https://proxy.example.com/v1',
    billing: 'api',
    hasApiKey: true,
    tierCount: 1,
    models: [{ id: 'deepseek-chat', label: 'DeepSeek Chat', enabled: true, level: 'single' }]
  }
]

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('baton', {
    discoverModels: discover,
    saveConnection: save,
    deleteConnection,
    getArcAgi2: vi.fn().mockRejectedValue(Error('offline')),
    getOctathlon: vi.fn().mockRejectedValue(Error('offline'))
  })
  save.mockImplementation(async c => [...existingConnections.filter(item => item.id !== c.id), structuredClone(c)])
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  vi.resetAllMocks()
  vi.unstubAllGlobals()
})

const click = (node: Element) => act(async () => (node as HTMLElement).click())
const buttonByText = (text: string) => [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === text)!
const fieldByLabel = <T extends HTMLInputElement | HTMLSelectElement>(labelText: string): T => {
  const label = [...host.querySelectorAll('label')].find(l => l.firstChild?.textContent?.trim() === labelText)
  if (!label) throw new Error('Missing label: ' + labelText)
  return label.querySelector<T>('input, select')!
}
async function typeInto(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

async function renderPanel(connections = existingConnections, changed = vi.fn(async () => {})) {
  await act(async () => {
    root.render(<ConnectionsPanel connections={connections} strategies={[]} jobs={[]} changed={changed}/>)
  })
  return changed
}

it('展示全部 8 个主流模型一键预设，点击后自动填充名称、厂商、协议、计费与基础地址并定位到下一步输入框', async () => {
  await renderPanel()

  const section = host.querySelector('[aria-label="主流模型一键预设"]')!
  expect(section).not.toBeNull()
  const cards = [...section.querySelectorAll<HTMLButtonElement>('.connection-preset-card')]
  expect(cards.map(c => c.dataset.preset)).toEqual(API_CONNECTION_PRESETS.map(p => p.id))

  for (const preset of API_CONNECTION_PRESETS) {
    const card = host.querySelector<HTMLButtonElement>(`.connection-preset-card[data-preset="${preset.id}"]`)!
    expect(card.textContent).toContain(preset.label)
    await click(card)

    expect(host.querySelector('.connection-editor h3')?.textContent).toBe('新增模型连接')
    expect(fieldByLabel<HTMLInputElement>('连接名称').value).toBe(preset.name)
    expect(fieldByLabel<HTMLInputElement>('厂商标识').value).toBe(preset.provider)
    expect(fieldByLabel<HTMLSelectElement>('连接方式').value).toBe('api')
    expect(fieldByLabel<HTMLSelectElement>('协议').value).toBe(preset.protocol)
    expect(fieldByLabel<HTMLSelectElement>('计费方式').value).toBe(preset.billing)
    expect(fieldByLabel<HTMLInputElement>('API 基础地址').value).toBe(preset.baseUrl)
    expect(host.querySelector('.connection-preset-tip')?.textContent).toContain(preset.hint)
    expect(host.querySelector(`[data-preset-pill="${preset.id}"]`)?.getAttribute('aria-pressed')).toBe('true')

    const expectedFocus = preset.requiresApiKey
      ? fieldByLabel<HTMLInputElement>('API Key')
      : fieldByLabel<HTMLInputElement>('API 基础地址')
    expect(document.activeElement).toBe(expectedFocus)

    await click(buttonByText('返回连接列表'))
  }
})

it('使用 DeepSeek 预设填 Key 可发现并保存模型，使用本机 Ollama 预设可免 Key 发现并保存，模型启用归到模型设置', async () => {
  const changed = await renderPanel()

  // 1) Cloud API preset (DeepSeek) with API key.
  await click(host.querySelector('.connection-preset-card[data-preset="deepseek"]')!)
  await typeInto(fieldByLabel<HTMLInputElement>('API Key'), 'sk-deepseek-test')
  discover.mockResolvedValueOnce([{ id: 'deepseek-chat', label: 'DeepSeek Chat' }])
  await click(buttonByText('自动获取模型'))

  expect(discover).toHaveBeenLastCalledWith(
    expect.objectContaining({
      name: 'DeepSeek',
      provider: 'deepseek',
      protocol: 'openai-api',
      baseUrl: 'https://api.deepseek.com/v1',
      billing: 'api'
    }),
    'sk-deepseek-test'
  )

  expect(host.querySelector('[aria-label="启用选项 deepseek-chat"]')).toBeNull()
  expect(host.querySelector('.tier-advice')).toBeNull()
  await click(buttonByText('保存连接'))

  expect(save).toHaveBeenLastCalledWith(
    expect.objectContaining({
      name: 'DeepSeek',
      provider: 'deepseek',
      protocol: 'openai-api',
      baseUrl: 'https://api.deepseek.com/v1',
      billing: 'api',
      models: []
    }),
    'sk-deepseek-test', {kind:'connection',discovered:[{id:'deepseek-chat',label:'DeepSeek Chat'}]}
  )
  expect(changed).toHaveBeenCalledTimes(1)

  // 2) Local preset (Ollama) without API key.
  await click(host.querySelector('.connection-preset-card[data-preset="ollama"]')!)
  discover.mockResolvedValueOnce([{ id: 'qwen2.5-coder:14b', label: 'qwen2.5-coder:14b' }])
  await click(buttonByText('自动获取模型'))

  expect(discover).toHaveBeenLastCalledWith(
    expect.objectContaining({
      name: 'Ollama',
      provider: 'local',
      protocol: 'openai-api',
      baseUrl: 'http://localhost:11434/v1',
      billing: 'local'
    }),
    undefined
  )

  expect(host.querySelector('[aria-label="启用选项 qwen2.5-coder:14b"]')).toBeNull()
  await click(buttonByText('保存连接'))

  expect(save).toHaveBeenLastCalledWith(
    expect.objectContaining({
      name: 'Ollama',
      provider: 'local',
      protocol: 'openai-api',
      baseUrl: 'http://localhost:11434/v1',
      billing: 'local',
      models: []
    }),
    undefined, {kind:'connection',discovered:[{id:'qwen2.5-coder:14b',label:'qwen2.5-coder:14b'}]}
  )
})

it('空白新增连接页内可切换快捷预设并清空旧目录，手动修改地址后自动取消预设高亮', async () => {
  await renderPanel()
  await click(buttonByText('新增连接'))
  expect(host.querySelector('[aria-label="快捷预设"]')).not.toBeNull()
  expect(fieldByLabel<HTMLInputElement>('连接名称').value).toBe('')

  await click(host.querySelector('[data-preset-pill="anthropic-api"]')!)
  expect(fieldByLabel<HTMLSelectElement>('协议').value).toBe('anthropic-api')
  expect(fieldByLabel<HTMLInputElement>('厂商标识').value).toBe('anthropic')
  expect(fieldByLabel<HTMLInputElement>('API 基础地址').value).toBe('https://api.anthropic.com/v1')
  await typeInto(fieldByLabel<HTMLInputElement>('API Key'), 'sk-ant-demo')

  discover.mockResolvedValueOnce([{ id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6' }])
  await click(buttonByText('自动获取模型'))
  expect(host.textContent).toContain('已获取 1 个模型')

  // Switching to Kimi clears stale Anthropic models and entered key.
  await click(host.querySelector('[data-preset-pill="moonshot-kimi"]')!)
  expect(fieldByLabel<HTMLSelectElement>('协议').value).toBe('openai-api')
  expect(fieldByLabel<HTMLInputElement>('厂商标识').value).toBe('moonshot')
  expect(fieldByLabel<HTMLInputElement>('API 基础地址').value).toBe('https://api.moonshot.cn/v1')
  expect(fieldByLabel<HTMLInputElement>('API Key').value).toBe('')
  expect(host.textContent).not.toContain('已获取 1 个模型')

  // Editing baseUrl manually clears preset active state and tip note.
  await typeInto(fieldByLabel<HTMLInputElement>('API 基础地址'), 'https://api.moonshot.ai/v1')
  expect(host.querySelector('[data-preset-pill="moonshot-kimi"]')?.getAttribute('aria-pressed')).toBe('false')
  expect(host.querySelector('.connection-preset-tip')).toBeNull()
})

it('编辑既有连接时不展示快捷预设栏，保持厂商只读、原地址与密钥保留语义无回归', async () => {
  await renderPanel()
  await click(host.querySelector('[aria-label="编辑 Existing API 连接"]')!)

  expect(host.querySelector('.connection-editor h3')?.textContent).toBe('编辑模型连接')
  expect(host.querySelector('[aria-label="快捷预设"]')).toBeNull()
  expect(host.querySelector('.connection-preset-tip')).toBeNull()

  const providerInput = fieldByLabel<HTMLInputElement>('厂商标识')
  const baseUrlInput = fieldByLabel<HTMLInputElement>('API 基础地址')
  expect(providerInput.readOnly).toBe(true)
  expect(providerInput.value).toBe('deepseek')
  expect(baseUrlInput.value).toBe('https://proxy.example.com/v1')

  await click(buttonByText('保存连接'))
  expect(save).toHaveBeenLastCalledWith(
    expect.objectContaining({
      id: 'custom-api',
      name: 'Existing API',
      provider: 'deepseek',
      protocol: 'openai-api',
      baseUrl: 'https://proxy.example.com/v1'
    }),
    undefined, {kind:'connection',discovered:undefined}
  )
})

it('手动新增 API 连接时，在 API 协议间切换保留已输入的 API Key，并将拉取结果/报错就近展示在自动获取按钮下方', async () => {
  await renderPanel()
  await click(buttonByText('新增连接'))

  await typeInto(fieldByLabel<HTMLInputElement>('API 基础地址'), 'https://api.example.com/v1')
  await typeInto(fieldByLabel<HTMLInputElement>('API Key'), '  sk-keep-me  ')

  // Switching between openai-api and anthropic-api preserves the typed API Key.
  const protocolSelect = fieldByLabel<HTMLSelectElement>('协议')
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(protocolSelect, 'anthropic-api')
    protocolSelect.dispatchEvent(new Event('change', { bubbles: true }))
  })
  expect(fieldByLabel<HTMLInputElement>('API Key').value).toBe('  sk-keep-me  ')

  // Clicking 自动获取模型 works without filling name/provider first, sends trimmed key, and renders feedback right below the button row.
  discover.mockRejectedValueOnce(new Error('HTTP 401'))
  await click(buttonByText('自动获取模型'))
  expect(discover).toHaveBeenLastCalledWith(
    expect.objectContaining({ name: '', provider: '', protocol: 'anthropic-api', baseUrl: 'https://api.example.com/v1' }),
    'sk-keep-me'
  )

  const discoverHead = buttonByText('自动获取模型').closest('.connections-head')!
  const alertEl = host.querySelector('[role="alert"]')!
  expect(alertEl.textContent).toContain('HTTP 401')
  expect(discoverHead.nextElementSibling).toBe(alertEl)

  discover.mockResolvedValueOnce([{ id: 'claude-test', label: 'Claude Test' }])
  await click(buttonByText('自动获取模型'))
  const statusEl = discoverHead.nextElementSibling!
  expect(statusEl.getAttribute('role')).toBe('status')
  expect(statusEl.textContent).toContain('已获取 1 个模型')

  // Switching from API to CLI clears the in-memory API key.
  const modeSelect = fieldByLabel<HTMLSelectElement>('连接方式')
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(modeSelect, 'cli')
    modeSelect.dispatchEvent(new Event('change', { bubbles: true }))
  })
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(modeSelect, 'api')
    modeSelect.dispatchEvent(new Event('change', { bubbles: true }))
  })
  expect(fieldByLabel<HTMLInputElement>('API Key').value).toBe('')
})
