import type { ModelConnection } from '../../../shared/types'
import { ModelError } from './failure'

export const missingAnswer = '模型没有返回有效的结构化结果'
export const invalidAnswer = '模型的结构化回答与任务契约不符'

/** Only text channels decode JSON. A decoded string in a JSONL value is already a value. */
export function parseAnswerText(text: string): unknown {
  try { return JSON.parse(text.trim().replace(/^\x60\x60\x60(?:json)?\s*([\s\S]*?)\s*\x60\x60\x60$/i, '$1')) }
  catch { return undefined }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** OpenAI strict output requires all declared properties at every object level. Keep Baton validation optional. */
export function strictResponseSchemaJson(schema: object): string {
  return JSON.stringify(schema, (_key, node) => {
    if (node?.type !== 'object' || node.additionalProperties !== false || !node.properties) return node
    const required: string[] = node.required ?? []
    const missing = Object.keys(node.properties).filter(key => !required.includes(key))
    return missing.length ? { ...node, required:[...required, ...missing] } : node
  })
}

/** The JSON Schema subset emitted by Baton for plans, reviews, tools and discussions. */
type Schema = { type?: string; enum?: unknown[]; properties?: Record<string, Schema>; items?: Schema; required?: string[]; additionalProperties?: boolean; minimum?: number; maximum?: number; maxItems?: number; maxLength?: number }
export function schemaValue(value: unknown, s: Schema): boolean {
  if (value === undefined || (s.enum && !s.enum.includes(value))) return false
  switch (s.type) {
    case 'object': {
      if (!isRecord(value)) return false
      const props = s.properties ?? {}
      return (s.required ?? []).every(k => Object.hasOwn(value,k)) && Object.entries(value).every(([k,v]) =>
        Object.hasOwn(props,k) ? schemaValue(v,props[k]) : s.additionalProperties !== false)
    }
    case 'array': return Array.isArray(value) && value.length <= (s.maxItems ?? Infinity) && value.every(v => !s.items || schemaValue(v,s.items))
    case 'string': return typeof value === 'string' && (s.maxLength === undefined || Array.from(value).length <= s.maxLength)
    case 'boolean': return typeof value === 'boolean'
    case 'integer': case 'number': return typeof value === 'number' && Number.isFinite(value) &&
      (s.type !== 'integer' || Number.isInteger(value)) && value >= (s.minimum ?? -Infinity) && value <= (s.maximum ?? Infinity)
    case 'null': return value === null
    default: return true
  }
}

export function modelArguments(connection: ModelConnection | undefined, selected?: string) {
  const reasoning = connection?.models.find(m => m.id === selected)?.reasoning
  return reasoning && !reasoning.effortInId ? { model: reasoning.model, effort: reasoning.effort } : { model: selected }
}

/** Both saving a connection and using it must accept the same endpoint. */
export function apiEndpoint(value: string): URL {
  let url: URL
  try { url = new URL(value) } catch { throw new ModelError('protocol', '请输入完整的 API 基础地址，例如 https://api.example.com/v1') }
  if (url.username || url.password || url.hash || url.search) throw new ModelError('protocol', 'API 地址不能包含凭据、查询参数或片段')
  const loopback = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/i.test(url.hostname)
  if (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) throw new ModelError('protocol', '远程 API 需要 HTTPS，本机地址可以使用 HTTP')
  return url
}

/** Decode the OpenAI function envelope and Anthropic tool_use block to the same local call. */
export function httpToolCall(wire: unknown, protocol: 'openai-api' | 'anthropic-api') {
  if (!isRecord(wire) || typeof wire.id !== 'string' || !wire.id) throw new ModelError('protocol', 'API 工具调用缺少 ID')
  const fn = protocol === 'openai-api' ? wire.function : wire
  if (!isRecord(fn) || typeof fn.name !== 'string' || !fn.name) throw new ModelError('protocol', 'API 工具调用缺少名称')
  let args = fn.input
  if (protocol === 'openai-api') {
    if (typeof fn.arguments !== 'string') throw new ModelError('protocol', 'API 工具参数需要 JSON 字符串')
    try { args = JSON.parse(fn.arguments) } catch { throw new ModelError('protocol', 'API 工具参数不是有效的 JSON') }
  }
  if (!isRecord(args)) throw new ModelError('protocol', 'API 工具参数必须是对象')
  return { id: wire.id, name: fn.name, args }
}
