import { expect, it } from 'vitest'
import {
  API_CONNECTION_PRESETS,
  applyConnectionPreset,
  createConnectionFromPreset,
  findConnectionPreset
} from './connectionPresets'
import { providerName } from './providers'
import { protocolCapabilities } from './protocolCapabilities'

const LOOPBACK_HOST = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/i

it('defines all 8 curated mainstream presets with valid protocol, provider brand, billing and safe base URL', () => {
  expect(API_CONNECTION_PRESETS.map(p => p.id)).toEqual([
    'deepseek',
    'xai-grok',
    'openai-api',
    'anthropic-api',
    'openrouter',
    'moonshot-kimi',
    'qwen-dashscope',
    'ollama'
  ])

  const ids = new Set<string>()
  for (const preset of API_CONNECTION_PRESETS) {
    expect(ids.has(preset.id)).toBe(false)
    ids.add(preset.id)
    expect(preset.label.trim()).toBeTruthy()
    expect(preset.name.trim()).toBeTruthy()
    expect(preset.hint.trim()).toBeTruthy()
    expect(preset.provider).toBe(preset.provider.trim().toLowerCase())
    expect(providerName(preset.provider)).not.toBe(preset.provider)
    expect(protocolCapabilities[preset.protocol].transport).toBe('http')
    expect(preset.baseUrl.endsWith('/')).toBe(false)

    const url = new URL(preset.baseUrl)
    expect(url.username).toBe('')
    expect(url.password).toBe('')
    expect(url.search).toBe('')
    expect(url.hash).toBe('')
    if (preset.requiresApiKey) {
      expect(url.protocol).toBe('https:')
      expect(preset.billing).toBe('api')
    } else {
      expect(url.protocol).toBe('http:')
      expect(LOOPBACK_HOST.test(url.hostname)).toBe(true)
      expect(preset.billing).toBe('local')
    }
  }
})

it('maps each preset to the expected protocol, provider and baseUrl', () => {
  const byId = Object.fromEntries(API_CONNECTION_PRESETS.map(p => [p.id, p]))
  expect(byId['deepseek']).toMatchObject({ protocol: 'openai-api', provider: 'deepseek', baseUrl: 'https://api.deepseek.com/v1', requiresApiKey: true })
  expect(byId['xai-grok']).toMatchObject({ protocol: 'openai-api', provider: 'xai', baseUrl: 'https://api.x.ai/v1', requiresApiKey: true })
  expect(byId['openai-api']).toMatchObject({ protocol: 'openai-api', provider: 'openai', baseUrl: 'https://api.openai.com/v1', requiresApiKey: true })
  expect(byId['anthropic-api']).toMatchObject({ protocol: 'anthropic-api', provider: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', requiresApiKey: true })
  expect(byId['openrouter']).toMatchObject({ protocol: 'openai-api', provider: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1', requiresApiKey: true })
  expect(byId['moonshot-kimi']).toMatchObject({ protocol: 'openai-api', provider: 'moonshot', baseUrl: 'https://api.moonshot.cn/v1', requiresApiKey: true })
  expect(byId['qwen-dashscope']).toMatchObject({ protocol: 'openai-api', provider: 'qwen', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', requiresApiKey: true })
  expect(byId['ollama']).toMatchObject({ protocol: 'openai-api', provider: 'local', baseUrl: 'http://localhost:11434/v1', billing: 'local', requiresApiKey: false })
  expect(findConnectionPreset('anthropic-api')).toBe(byId['anthropic-api'])
  expect(findConnectionPreset('non-existent')).toBeUndefined()
})

it('creates a clean draft and applies preset switches while clearing stale CLI args and mismatched catalog models', () => {
  const deepseek = findConnectionPreset('deepseek')!
  const ollama = findConnectionPreset('ollama')!
  const draft = createConnectionFromPreset(deepseek, 'conn-demo')
  expect(draft).toEqual({
    id: 'conn-demo',
    name: 'DeepSeek',
    provider: 'deepseek',
    protocol: 'openai-api',
    baseUrl: 'https://api.deepseek.com/v1',
    billing: 'api',
    tierCount: 1,
    models: []
  })

  // Switching preset clears stale CLI fields and models discovered from a different endpoint.
  const switched = applyConnectionPreset(
    {
      ...draft,
      executable: 'custom.exe',
      args: ['--flag'],
      models: [{ id: 'deepseek-chat', label: 'DeepSeek Chat', enabled: true, level: 'single' }],
      defaultReasoning: { 'deepseek-chat': 'deepseek-chat' }
    },
    ollama
  )
  expect(switched).toMatchObject({
    id: 'conn-demo',
    name: 'Ollama',
    provider: 'local',
    protocol: 'openai-api',
    baseUrl: 'http://localhost:11434/v1',
    billing: 'local',
    executable: undefined,
    args: undefined,
    models: [],
    defaultReasoning: undefined
  })

  // Re-applying the same endpoint keeps already-discovered models intact.
  const withLocalModel = { ...switched, models: [{ id: 'qwen2.5-coder:14b', label: 'qwen2.5-coder:14b', enabled: true, level: 'single' as const }] }
  expect(applyConnectionPreset(withLocalModel, ollama).models).toHaveLength(1)
})
