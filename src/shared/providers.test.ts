import { expect, it } from 'vitest'
import { providerName } from './providers'
import { dispatchPresets, PROVIDER_FIRST } from './dispatchPresets'
import { displayModelName, effortLabel } from '../renderer/src/ui'
import type { ModelOption } from './types'

it('shows brands instead of provider identifiers, and a custom provider by its connection name', () => {
  const options: Record<string, ModelOption[]> = {
    codex: [{ id: 'sol', label: 'Sol', tier: 'mid', provider: 'openai', connectionName: 'Codex' }],
    acme: [{ id: 'nova', label: 'Nova', tier: 'mid', provider: 'acme-ai', connectionName: '南星' }]
  }
  expect(providerName('openai')).toBe('OpenAI')
  expect(providerName('anthropic', options)).toBe('Anthropic')
  expect(providerName('acme-ai', options)).toBe('南星')
  expect(providerName('unknown', options)).toBe('unknown')
  expect(dispatchPresets(options, 'openai').find(s => s.id === PROVIDER_FIRST)?.name).toBe('供应商优先 · OpenAI')
  expect(dispatchPresets(options, 'acme-ai', true).find(s => s.allowedProvider)?.name).toBe('仅使用 · 南星')
})

it('names reasoning efforts one way: catalog words and older built-in labels read the same', () => {
  expect(displayModelName('GPT-6.2 Astra · max')).toBe('GPT-6.2 Astra · 最高推理')
  expect(displayModelName('GPT-6.2 Sol · high')).toBe('GPT-6.2 Sol · 高推理')
  expect(displayModelName('GPT-6.2 Astra · 高推理')).toBe('GPT-6.2 Astra · 高推理')
  expect(displayModelName('Nova · DeepMode')).toBe('Nova · DeepMode')
  expect(displayModelName('Sonnet')).toBe('Sonnet')
  expect(effortLabel('max')).toBe('最高 (max)')
  expect(effortLabel(undefined)).toBe('连接默认')
})
