import type { AgentEvent, ChatWebSearchMode, DiscoveredModel, ModelConnection } from '../../../shared/types'
import type { AttachmentContent } from '../../attachments'
import { OUTPUT_DIR, OUTPUT_LIMITS } from '../../artifacts'
import { rasterType } from '../../../shared/media'
import { COMPACT_DONE_MARKER } from '../../../shared/dispatchTransport'
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { executeFileTool, executeWebTool, fileTools, isWebTool, maxChatWebCalls, webTools, type AskForOperation } from './apiWorkspace'
import { defaultWebSearch, type WebSearchClient } from '../webSearch'
import { PermissionDeniedError, type PermissionMode } from '../../../shared/permissionMode'
import { toolCall, toolResult, usage } from './events'
import { readChatSse } from './chatSse'
import type { ChatDelta } from '../../../shared/types'
import { httpError, ModelError } from './failure'
import { LocalRequestDeadline, type RunObservation } from './runDiagnostic'
import { apiEndpoint, httpToolCall, invalidAnswer, parseAnswerText, schemaValue, strictResponseSchemaJson } from './protocol'
import { catalogOptions, type CatalogModel } from '../../../shared/modelReasoning'
import type { AgentRunOptions } from './driver'
export { schemaValue } from './protocol'

function apiBase(c: ModelConnection) {
  const url = apiEndpoint(c.baseUrl || (c.protocol === 'anthropic-api' ? 'https://api.anthropic.com/v1' : 'https://api.openai.com/v1'))
  if (!url.pathname.endsWith('/')) url.pathname += '/'
  return url
}

interface ApiUsage extends Record<string, unknown> {
  input_tokens?: unknown
  output_tokens?: unknown
  prompt_tokens_details?: {cached_tokens?: unknown; cache_write_tokens?: unknown}
}

async function request(c: ModelConnection, key: string | undefined, url: URL, signal: AbortSignal, body?: object,
  preview?: (delta: ChatDelta) => void, trace?: RunObservation, receipt?: (usage?: ApiUsage, cost?: unknown, partial?: boolean) => void) {
  const base = apiBase(c)
  if (url.origin !== base.origin || url.username || url.password) throw new ModelError('protocol', '模型目录返回了外部地址')
  const headers: Record<string, string> = { accept: preview ? 'text/event-stream, application/json' : 'application/json' }
  if (body) headers['content-type'] = 'application/json'
  if (c.protocol === 'anthropic-api') {
    headers['anthropic-version'] = '2023-06-01'
    if (key) headers['x-api-key'] = key
  } else if (key) headers.authorization = 'Bearer ' + key
  trace?.mark('launchMs')
  const res = await fetch(url, { method: body ? 'POST' : 'GET', headers, body: body ? JSON.stringify(body) : undefined, signal, redirect: 'error' })
  trace?.status(res.status)
  const retryAfter = res.headers.get('retry-after') ?? undefined
  const reader = res.body?.getReader()
  if (!reader) {
    if (!res.ok) throw httpError(res.status, res.statusText, undefined, retryAfter)
    receipt?.()
    throw new ModelError('protocol', 'API 响应体为空')
  }
  const chunks: Uint8Array[] = []
  let count = 0
  const stream = res.ok && preview && /^text\/event-stream\b/i.test(res.headers.get('content-type') ?? '')
  try {
    if (stream && preview)
      return await readChatSse(reader,c.protocol === 'anthropic-api',preview,key,receipt)
    for (;;) {
      const item = await reader.read()
      if (item.done) break
      count += item.value.byteLength
      if (count > 8 * 1024 * 1024) {
        if (!res.ok) throw httpError(res.status, res.statusText, undefined, retryAfter)
        throw new ModelError('protocol', 'API 响应过大')
      }
      chunks.push(item.value)
    }
  } catch (error) {
    // Only successful generation requests may have incurred a charge. SSE settles its own receipt.
    if (res.ok && !stream) receipt?.()
    throw error
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock() }
  const text = Buffer.concat(chunks).toString('utf8')
  let data
  try { data = JSON.parse(text) } catch { /* Keep the HTTP status on non-JSON errors. */ }
  if (!res.ok) {
    const message = String(data?.error?.message ?? data?.message ?? res.statusText)
    const redacted = key ? message.replaceAll(key, '[已隐藏]') : message
    throw httpError(res.status, redacted.slice(0, 1500), data?.error?.code ?? data?.error?.type, retryAfter)
  }
  receipt?.(data?.usage, data?.cost_usd)
  if (!data || typeof data !== 'object') throw new ModelError('protocol', 'API 返回的 JSON 格式不正确')
  return data
}

export async function apiModels(c: ModelConnection, key: string | undefined): Promise<DiscoveredModel[]> {
  const base = apiBase(c), signal = AbortSignal.timeout(20000)
  const seen = new Set<string>(), models: CatalogModel[] = []
  let url: URL | undefined = new URL('models', base)
  while (url) {
    if (seen.has(url.href) || seen.size >= 100) throw new ModelError('protocol', '模型目录分页重复或超过限制')
    seen.add(url.href)
    const page = await request(c, key, url, signal)
    if (!Array.isArray(page.data)) throw new ModelError('protocol', '该 API 未返回兼容的模型目录，可手动输入模型 ID')
    for (const entry of page.data) {
      if (typeof entry?.id !== 'string' || !entry.id) continue
      const capability = entry.capabilities?.effort
      let efforts = entry.supported_reasoning_efforts
      if (c.protocol === 'anthropic-api' && capability?.supported === false) efforts = []
      else if (c.protocol === 'anthropic-api' && capability?.supported === true) {
        const levels = Object.keys(capability).filter(level => capability[level]?.supported === true)
        if (levels.length) efforts = levels
      }
      models.push({ id: entry.id, label: String(entry.display_name ?? entry.name ?? entry.id), efforts })
    }
    if ((page.next != null && typeof page.next !== 'string') || (page.has_more != null && typeof page.has_more !== 'boolean')) {
      throw new ModelError('protocol', '模型目录分页标记无效')
    }
    if (typeof page.next === 'string' && page.next) url = new URL(page.next, url)
    else if (page.has_more) {
      const cursor = page.last_id || page.data.at(-1)?.id
      if (typeof cursor !== 'string' || !cursor) throw new ModelError('protocol', '模型目录缺少下一页游标')
      url.searchParams.set(c.protocol === 'anthropic-api' ? 'after_id' : 'after', cursor)
    } else url = undefined
  }
  return catalogOptions(models)
}

function userContent(prompt: string, attachments: AttachmentContent[] | undefined, anthropic: boolean) {
  if (!attachments?.length) return prompt
  const blocks: object[] = [{ type: 'text', text: prompt }]
  for (const { name, data, mimeType, kind, sourceUrl } of attachments) {
    const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength)
    const label = '附件 ' + JSON.stringify(name) + (sourceUrl ? '\n来源 URL：' + sourceUrl : '')
    if (mimeType.startsWith('text/') || mimeType === 'application/json') {
      blocks.push({ type: 'text', text: label + '\n' + bytes.toString('utf8') })
      continue
    }
    if (kind !== 'image' && mimeType !== 'application/pdf')
      throw new ModelError('protocol', '此 API 支持图片、PDF 和 UTF-8 文本附件，无法读取：' + name)
    const base64 = bytes.toString('base64')
    blocks.push({ type: 'text', text: label })
    if (anthropic) {
      blocks.push({ type: kind === 'image' ? 'image' : 'document', source: { type: 'base64', media_type: mimeType, data: base64 } })
    } else {
      const url = 'data:' + mimeType + ';base64,' + base64
      blocks.push(kind === 'image' ? { type: 'image_url', image_url: { url } } : { type: 'file', file: { filename: name, file_data: url } })
    }
  }
  return blocks
}

type ReturnedImage = { url?: string; mimeType?: string; bytes?: number; base64?: string; path?: string }
const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
const str = (value: unknown) => typeof value === 'string' ? value : undefined
const base64Bytes = (data: string) => Math.floor(data.replace(/\s+/g, '').replace(/=+$/, '').length * 3 / 4)

/** One image block in the shapes OpenAI-compatible and Anthropic APIs use. Text and tool blocks return undefined. */
function returnedImage(value: unknown): ReturnedImage | undefined {
  const part = record(value)
  if (!part || !['image_url', 'image', 'output_image'].includes(String(part.type))) return
  const source = record(part.source)
  if (source?.type === 'base64' && typeof source.data === 'string') return { mimeType: str(source.media_type), bytes: base64Bytes(source.data), base64: source.data }
  const url = str(record(part.image_url)?.url) ?? str(part.image_url) ?? str(source?.url) ?? str(part.url)
  if (url) {
    const inline = /^data:([\w.+-]+\/[\w.+-]+)?(?:;[^,;]*)*;base64,([\s\S]*)$/i.exec(url)
    return inline ? { mimeType: inline[1], bytes: base64Bytes(inline[2]), base64: inline[2] } : { url }
  }
  const data = str(part.b64_json) ?? str(part.image_base64) ?? str(part.data)
  return data ? { mimeType: str(part.mime_type) ?? str(part.media_type), bytes: base64Bytes(data), base64: data } : {}
}

function sizeLabel(bytes: number) {
  if (bytes < 1024) return bytes + ' B'
  return bytes < 1024 ** 2 ? (bytes / 1024).toFixed(1) + ' KiB' : (bytes / 1024 ** 2).toFixed(1) + ' MiB'
}

/**
 * Images in a reply become Markdown image lines in the answer. Inline bytes are kept out of the answer text,
 * which is also sent back as conversation history. A chat turn saves them under .baton-outputs/ first and the
 * line points there; otherwise they show as a notice that the original was not saved. A hosted address stays
 * visible without being fetched.
 */
export function imageLines(images: ReturnedImage[]) {
  return images.map((image, i) => {
    const label = '模型返回的图片 ' + (i + 1)
    if (image.path) return '![' + label + '](<' + image.path + '>)'
    if (image.url && /^https?:\/\/[^\s<>]+$/i.test(image.url)) return '![' + label + '](<' + image.url + '>)'
    const kind = image.mimeType?.toLowerCase().startsWith('image/') ? image.mimeType.slice(6).toUpperCase() : undefined
    const detail = [kind, image.bytes ? sizeLabel(image.bytes) : undefined].filter(Boolean).join('，')
    return '![' + label + (detail ? '（' + detail + '）' : '') + '](baton:unsaved-image)'
  }).join('\n\n')
}

/** Text parts and images from a chat completion message. Content may be a string or an array of parts. */
export function openAiReply(message: Record<string, unknown>) {
  const parts: unknown[] = Array.isArray(message.content) ? message.content : []
  const content = typeof message.content === 'string' ? message.content
    : parts.map(record).filter(p => p && ['text', 'output_text'].includes(String(p.type)) && typeof p.text === 'string').map(p => p!.text).join('\n')
  const extra: unknown[] = Array.isArray(message.images) ? message.images : []
  const images = [...parts, ...extra].map(returnedImage).filter(i => i !== undefined)
  return { content, images }
}

export function anthropicReply(blocks: unknown[]) {
  const content = blocks.map(record).filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b!.text).join('\n')
  return { content, images: blocks.map(returnedImage).filter(i => i !== undefined) }
}

/**
 * Baton, not the model, writes inline image bytes to the turn's .baton-outputs/ folder, where the chat turn
 * collects them as outputs. Bytes whose header is not PNG, JPEG, GIF or WebP stay unsaved.
 */
async function saveReturnedImages(cwd: string, images: ReturnedImage[]) {
  const extensions: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' }
  for (const image of images) {
    if (!image.base64) continue
    const data = Buffer.from(image.base64.replace(/\s+/g, ''), 'base64')
    const type = rasterType(data)
    if (!type || data.length > OUTPUT_LIMITS.fileBytes) continue
    const dir = join(cwd, OUTPUT_DIR)
    await mkdir(dir, { recursive: true })
    const name = 'model-image-' + randomUUID().slice(0, 8) + '.' + extensions[type]
    await writeFile(join(dir, name), data, { flag: 'wx' })
    image.path = OUTPUT_DIR + '/' + name
  }
}

export async function apiRun(c: ModelConnection, key: string | undefined, model: string, cwd: string, prompt: string,
  schema: object | undefined, signal: AbortSignal, emit: (e: AgentEvent) => void, effort?: string, attachments?: AttachmentContent[],
  permissionMode?:PermissionMode, onApproval?:AskForOperation, saveImages?: boolean, preview?: (delta: ChatDelta) => void,
  webSearch?: ChatWebSearchMode, webClient: WebSearchClient = defaultWebSearch, trace?: RunObservation,
  {systemPrompt, compactWriteDone, budget, disableTools}: Pick<AgentRunOptions, 'systemPrompt' | 'compactWriteDone' | 'budget' | 'disableTools'> = {}) {
  if (!model) throw new ModelError('protocol', 'HTTP API 需要指定模型 ID')
  const readOnly = !!schema || permissionMode === 'plan'
  const ask = !readOnly && permissionMode === 'ask' ? onApproval : undefined
  if (!readOnly && permissionMode === 'ask' && !ask) throw new PermissionDeniedError('未连接文件审批')
  const anthropic = c.protocol === 'anthropic-api', files = fileTools(readOnly)
  const webEnabled = !schema && webSearch === 'live'
  let webCalls = 0
  const strictSchema = !anthropic && schema ? JSON.parse(strictResponseSchemaJson(schema)) : undefined
  const modelPrompt = prompt + (schema ? '\n最终回答只输出符合以下 JSON Schema 的 JSON：\n' + JSON.stringify(schema) : '')
  const messages: object[] = [{ role: 'user', content: userContent(modelPrompt, attachments, anthropic) }]
  if (systemPrompt && !anthropic) messages.unshift({ role:'system', content:systemPrompt })
  const url = new URL(anthropic ? 'messages' : 'chat/completions', apiBase(c))
  function recordReceipt(u?: ApiUsage, cost?: unknown, partial = false) {
    const quoted = u?.cost_usd ?? cost ?? (url.hostname === 'openrouter.ai' ? u?.cost : undefined)
    const [event] = usage(anthropic ? (u ?? {}) : {
      input_tokens:u?.prompt_tokens ?? u?.input_tokens, output_tokens:u?.completion_tokens ?? u?.output_tokens,
      cached_input_tokens:u?.prompt_tokens_details?.cached_tokens, cache_write_tokens:u?.prompt_tokens_details?.cache_write_tokens
    }, quoted)
    if (event?.kind === 'usage') {
      if (partial) {
        event.incompleteTokens = true
        event.incompleteCost = true
      }
      emit(event)
    }
  }
  let nativeSchema = !!schema
  let streaming = !!preview && !schema
  let useCacheControl = anthropic && !!systemPrompt
  let wroteFile = false
  let denied: PermissionDeniedError | undefined
  for (let i = 0; i < 32; i++) {
    const body: Record<string,unknown> = { model, messages }
    const tools = webEnabled && webCalls < maxChatWebCalls ? [...files, ...webTools] : files
    if (streaming) {
      body.stream = true
      if (!anthropic) body.stream_options = {include_usage:true}
    }
    if (anthropic) {
      if (systemPrompt) body.system = useCacheControl ? [{type:'text',text:systemPrompt,cache_control:{type:'ephemeral'}}] : systemPrompt
      body.max_tokens = 8192
      // One breakpoint after the stable tool list, independent of the role-specific system block.
      if (!disableTools) body.tools = tools.map((t,index)=>({
        name:t.name, description:t.description, input_schema:t.parameters,
        ...(useCacheControl && index===tools.length-1 && {cache_control:{type:'ephemeral'}})
      }))
      if (nativeSchema || effort) body.output_config = { ...(effort ? { effort } : {}), ...(nativeSchema ? { format: { type:'json_schema', schema } } : {}) }
    } else {
      if (effort) body.reasoning_effort = effort
      if (!disableTools) body.tools = tools.map(t=>({type:'function', function:t}))
      if (nativeSchema) body.response_format = { type:'json_schema', json_schema:{ name:'baton_result', strict:true, schema:strictSchema } }
    }
    let data
    const requestDeadline = AbortSignal.timeout(180000)
    const requestSignal = AbortSignal.any([signal, requestDeadline])
    budget?.check()
    try { data = await request(c,key,url,requestSignal,body,streaming ? preview : undefined,trace,recordReceipt) }
    catch (e) {
      if (denied) throw denied
      if (requestDeadline.aborted && requestSignal.reason === requestDeadline.reason) throw new LocalRequestDeadline()
      if (useCacheControl && e instanceof ModelError && (e.status === 400 || e.status === 422) &&
          (/cache_control|ephemeral/i.test(e.message) ||
            (/\bsystem\b/i.test(e.message) && /unsupported|not support|unrecognized|unknown|invalid|expected|\bstring\b|not permitted/i.test(e.message)))) {
        useCacheControl = false
        continue
      }
      if (streaming && e instanceof ModelError && (e.status === 400 || e.status === 422) &&
          /unsupported|not supported|unknown|unrecognized/i.test(e.message) && /\bstream(?:ing|_options)?\b/i.test(e.message)) {
        streaming = false
        continue
      }
      if (nativeSchema && e instanceof ModelError && (e.status === 400 || e.status === 422) &&
          /unsupported|not supported|does not support|unrecognized|unknown (?:field|parameter)|not permitted/i.test(e.message) &&
          /response_format|output_config(?:\.format)?|structured output|json.schema/i.test(e.message) && !/\beffort\b/i.test(e.message)) {
        nativeSchema = false
        continue
      }
      throw e
    }
    if (denied) throw denied // Account for the receipt; subsequent tool requests have no authority.
    const message = data.choices?.[0]?.message
    let calls: ReturnType<typeof httpToolCall>[], reply: { content: string; images: ReturnedImage[] }
    if (anthropic) {
      if (!Array.isArray(data.content)) throw new ModelError('protocol', 'API 响应缺少 content 数组')
      if (['max_tokens','refusal','model_context_window_exceeded'].includes(data.stop_reason)) throw new ModelError('output', '模型未完成回答：' + String(data.stop_reason))
      reply = anthropicReply(data.content)
      calls = data.content.filter((b:{type:string})=>b?.type==='tool_use').map((b: unknown) => httpToolCall(b, 'anthropic-api'))
      messages.push({role:'assistant',content:data.content})
    } else {
      if (!message || (message.tool_calls != null && !Array.isArray(message.tool_calls))) throw new ModelError('protocol', 'API 响应的 message 或 tool_calls 格式无效')
      if (message.refusal || ['length','content_filter'].includes(data.choices[0].finish_reason)) throw new ModelError('output', '模型未完成回答：' + String(message?.refusal || data.choices?.[0]?.finish_reason))
      reply = openAiReply(message)
      calls = (message.tool_calls ?? []).map((t: unknown) => httpToolCall(t, 'openai-api'))
      // Some OpenAI-compatible reasoners require this field back for tool continuations.
      // It stays in the in-memory messages to the same model endpoint.
      messages.push({role:'assistant', content:message.content ?? null,
        ...(calls.length && {tool_calls:message.tool_calls}),
        ...(calls.length && typeof message.reasoning_content === 'string' && {reasoning_content:message.reasoning_content})})
    }
    // A reply of only images is an answer. A structured result still needs its JSON text.
    const content = reply.content
    trace?.text(content)
    if (saveImages) await saveReturnedImages(cwd, reply.images)
    const shown = [content, imageLines(reply.images)].filter(part => part.trim()).join('\n\n')
    if (shown) emit({kind:'text', text:shown})
    if (!calls.length) {
      if (!shown.trim()) {
        if (!compactWriteDone || !wroteFile) throw new ModelError('output', '模型未返回答案')
        // This marker only confirms a tool write. The dispatch layer still verifies the candidate.
        emit({kind:'text', text:COMPACT_DONE_MARKER})
      }
      if (!schema) return undefined
      const value = parseAnswerText(content)
      if (!schemaValue(value, schema)) throw new ModelError('output', invalidAnswer)
      return value
    }
    if (disableTools) {
      budget?.check()
      throw new ModelError('protocol','本轮不允许调用工具')
    }
    const results = []
    for (const t of calls) {
      signal.throwIfAborted()
      const name = t.name
      const web = isWebTool(name)
      if (!web) emit(toolCall(t.name, t.args))
      let output: string, summary: string | undefined, ok = true
      try {
        if (denied) throw denied
        if (web) {
          if (!webEnabled) throw new Error('本轮未开启聊天联网搜索')
          if (webCalls >= maxChatWebCalls) throw new Error('本轮联网工具已达到 ' + maxChatWebCalls + ' 次上限，请基于已有资料回答')
          webCalls++
          const result = await executeWebTool(cwd, name, t.args, webClient, signal, emit, ask)
          output = result.content
          summary = result.summary
          ok = result.ok
        } else output = await executeFileTool(cwd,t.name,t.args,readOnly,signal,ask)
      } catch (e) {
        signal.throwIfAborted()
        output = e instanceof Error ? e.message : String(e)
        if (e instanceof PermissionDeniedError) denied = e
        ok = false
      }
      if (ok && name === 'write_file') wroteFile = true
      trace?.markLatest('lastToolResultMs')
      emit(toolResult(summary ?? output.slice(0,1600), ok))
      if (web && denied) throw denied
      if (anthropic) results.push({type:'tool_result',tool_use_id:t.id,content:output,is_error:!ok})
      else messages.push({role:'tool',tool_call_id:t.id,content:output})
    }
    if (anthropic) messages.push({role:'user',content:results})
  }
  throw denied ?? new ModelError('output', '模型调用工具轮数超过限制')
}
