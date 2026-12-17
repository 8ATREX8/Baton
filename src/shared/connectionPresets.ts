import { msg } from './locale'
import type { BillingKind, ConnectionProtocol, ModelConnection } from './types'

export type ApiConnectionProtocol = Extract<ConnectionProtocol, 'openai-api' | 'anthropic-api'>

export interface ConnectionPreset {
  id: string
  /** Button label shown in Settings -> Model Connections. */
  label: string
  /** Short guidance shown under the label or inside the new-connection editor. */
  hint: string
  /** Default connection name written to the draft. */
  name: string
  /** Lowercase provider identifier used for cross-vendor review & provider branding. */
  provider: string
  protocol: ApiConnectionProtocol
  baseUrl: string
  billing: BillingKind
  requiresApiKey: boolean
}

/**
 * Curated one-click API presets for out-of-the-box setup.
 * Users only need to supply an API key (or confirm the local port for Ollama) and click「自动获取模型」.
 */
export const API_CONNECTION_PRESETS: readonly ConnectionPreset[] = [
  {
    id: 'deepseek',
    label: 'DeepSeek',
    get hint() { return msg('填入 API Key 后自动获取 DeepSeek 模型') },
    name: 'DeepSeek',
    provider: 'deepseek',
    protocol: 'openai-api',
    baseUrl: 'https://api.deepseek.com/v1',
    billing: 'api',
    requiresApiKey: true
  },
  {
    id: 'xai-grok',
    label: 'xAI Grok',
    get hint() { return msg('填入 xAI API Key 后自动获取 Grok 模型') },
    name: 'xAI Grok',
    provider: 'xai',
    protocol: 'openai-api',
    baseUrl: 'https://api.x.ai/v1',
    billing: 'api',
    requiresApiKey: true
  },
  {
    id: 'openai-api',
    label: 'OpenAI API',
    get hint() { return msg('填入 OpenAI API Key 后自动获取官方模型') },
    name: 'OpenAI API',
    provider: 'openai',
    protocol: 'openai-api',
    baseUrl: 'https://api.openai.com/v1',
    billing: 'api',
    requiresApiKey: true
  },
  {
    id: 'anthropic-api',
    label: 'Anthropic API',
    get hint() { return msg('填入 Anthropic API Key，使用官方 Messages 协议') },
    name: 'Anthropic API',
    provider: 'anthropic',
    protocol: 'anthropic-api',
    baseUrl: 'https://api.anthropic.com/v1',
    billing: 'api',
    requiresApiKey: true
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    get hint() { return msg('聚合网关，填入 OpenRouter Key 即可发现多家模型') },
    name: 'OpenRouter',
    provider: 'openrouter',
    protocol: 'openai-api',
    baseUrl: 'https://openrouter.ai/api/v1',
    billing: 'api',
    requiresApiKey: true
  },
  {
    id: 'moonshot-kimi',
    label: 'Kimi / Moonshot',
    get hint() { return msg('默认国内节点，国际版可将地址改为 https://api.moonshot.ai/v1') },
    name: 'Kimi (Moonshot)',
    provider: 'moonshot',
    protocol: 'openai-api',
    baseUrl: 'https://api.moonshot.cn/v1',
    billing: 'api',
    requiresApiKey: true
  },
  {
    id: 'qwen-dashscope',
    get label() { return msg('通义千问') },
    get hint() { return msg('默认百炼国内兼容地址，国际站可改为 dashscope-intl.aliyuncs.com') },
    get name() { return msg('通义千问') },
    provider: 'qwen',
    protocol: 'openai-api',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    billing: 'api',
    requiresApiKey: true
  },
  {
    id: 'ollama',
    get label() { return msg('本机 Ollama') },
    get hint() { return msg('本机免 API Key，确认端口（默认 11434）后即可获取已拉取模型') },
    name: 'Ollama',
    provider: 'local',
    protocol: 'openai-api',
    baseUrl: 'http://localhost:11434/v1',
    billing: 'local',
    requiresApiKey: false
  }
] as const

export function findConnectionPreset(id: string): ConnectionPreset | undefined {
  return API_CONNECTION_PRESETS.find(preset => preset.id === id)
}

/** Build a new unsaved ModelConnection draft pre-filled from a preset. */
export function createConnectionFromPreset(preset: ConnectionPreset, id: string): ModelConnection {
  return {
    id,
    name: preset.name,
    provider: preset.provider,
    protocol: preset.protocol,
    baseUrl: preset.baseUrl,
    billing: preset.billing,
    tierCount: 1,
    models: []
  }
}

/** Apply a preset onto an unsaved connection draft inside the editor without retaining stale CLI/catalog fields. */
export function applyConnectionPreset(draft: ModelConnection, preset: ConnectionPreset): ModelConnection {
  const endpointChanged = draft.protocol !== preset.protocol || draft.baseUrl !== preset.baseUrl
  return {
    ...draft,
    name: preset.name,
    provider: preset.provider,
    protocol: preset.protocol,
    baseUrl: preset.baseUrl,
    billing: preset.billing,
    executable: undefined,
    args: undefined,
    ...(endpointChanged ? { models: [], defaultReasoning: undefined } : {})
  }
}
