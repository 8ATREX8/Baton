import { expect, it } from 'vitest'
import { parseClaude } from './claude'
import { parseCodex } from './codex'
import { geminiArgs, geminiParser } from './gemini'
import { antigravityParser } from './antigravity'
import { jsonlEvents } from './jsonl'
import { classifyFailure, httpError } from './failure'
import { apiEndpoint, httpToolCall, parseAnswerText, schemaValue } from './protocol'
import { toolCall } from './events'

it('maps equivalent tool arguments across four native CLIs, JSONL and both HTTP envelopes', () => {
  const args = { path: 'doc.txt', content: 'file contents' }
  const openai = httpToolCall({ id: '1', function: { name: 'write_file', arguments: JSON.stringify(args) } }, 'openai-api')
  const anthropic = httpToolCall({ id: '1', name: 'write_file', input: args }, 'anthropic-api')
  expect(openai).toEqual({ id: '1', name: 'write_file', args })
  expect(anthropic).toEqual(openai)
  const events = [
    ...parseClaude({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Write', input: { file_path: args.path, content: args.content } }] } }),
    ...parseCodex({ type: 'item.started', item: { type: 'mcp_tool_call', tool: 'write_file', arguments: args } }),
    ...geminiParser()({ type: 'tool_use', tool_name: 'write_file', parameters: { file_path: args.path, content: args.content } }),
    ...antigravityParser()({ event: 'step_update', step_update: { step_index: 1, step_type: 'tool', state: 'ACTIVE',
      tool_info: { name: 'write_file', parameters: { file: args.path, content: args.content } } } }),
    ...jsonlEvents({ type: 'tool', name: 'write_file', arguments: args }, 'vendor'),
    toolCall(openai.name, openai.args), toolCall(anthropic.name, anthropic.args)
  ]
  expect(events).toEqual(['Write', ...Array(6).fill('write_file')].map(name => ({ kind: 'tool', name, detail: 'doc.txt' })))
})

it.each([
  [400, 'quota parameter is invalid', 'protocol'], [422, 'rate_limit flag is invalid', 'protocol'],
  [401, 'unauthorized', 'auth'], [403, 'forbidden', 'permission'], [429, 'slow down', 'rate-limit'],
  [429, 'You hit your request rate limit', 'rate-limit'], [429, 'Usage limit for requests per minute', 'rate-limit'],
  [429, 'quota exceeded', 'rate-limit'], [429, 'insufficient_quota', 'quota'],
  [408, 'timeout', 'transport'], [503, 'quota service offline', 'transport']
] as const)('uses HTTP %i ahead of diagnostic wording', (status, message, kind) => {
  expect(classifyFailure(httpError(status, message))).toMatchObject({ kind, status })
})

it('gives Gemini CLI one model argument per callable tier and refuses an effort it has no argument for', () => {
  expect(geminiArgs('gemini-3-flash-low').slice(-2)).toEqual(['--model', 'gemini-3-flash-low'])
  expect(geminiArgs('gemini-3-flash-high')).not.toEqual(geminiArgs('gemini-3-flash-low'))
  expect(() => geminiArgs('gemini-3-flash', undefined, 'high')).toThrow('不能单独指定推理强度')
})

it('rejects malformed tool arguments before executing either protocol', () => {
  const openai = (args: unknown) => httpToolCall({ id: 't', function: { name: 'read_file', arguments: args } }, 'openai-api')
  for (const args of ['[1]', 'null', '{', { path: 'file' }]) expect(() => openai(args)).toThrow(/参数/)
  expect(() => httpToolCall({ id: 't', name: 'read_file', input: [] }, 'anthropic-api')).toThrow(/参数/)
  expect(() => httpToolCall({ name: 'read_file', input: {} }, 'anthropic-api')).toThrow(/ID/)
})

it('decodes only complete JSON text and validates the original nested schema', () => {
  const schema = { type: 'object', required: ['count'], properties: { count: { type: 'integer', minimum: 1 } }, additionalProperties: false }
  for (const text of ['{"count":1}', '\x60\x60\x60json\n{"count":1}\n\x60\x60\x60']) expect(schemaValue(parseAnswerText(text), schema)).toBe(true)
  for (const text of ['prose {"count":1}', '{"count":0}', '{"count":1,"extra":2}', 'null']) expect(schemaValue(parseAnswerText(text), schema)).toBe(false)
  expect(apiEndpoint('http://127.0.0.2:5000/v1').hostname).toBe('127.0.0.2')
  expect(() => apiEndpoint('http://remote.example/v1')).toThrow(/HTTPS/)
})

it('applies declared cardinality limits and counts Unicode characters in structured replies',()=>{
  expect(schemaValue(['a','b'],{type:'array',maxItems:2})).toBe(true)
  expect(schemaValue(['a','b','c'],{type:'array',maxItems:2})).toBe(false)
  expect(schemaValue('🧪'.repeat(30),{type:'string',maxLength:30})).toBe(true)
  expect(schemaValue('试'.repeat(31),{type:'string',maxLength:30})).toBe(false)
})
