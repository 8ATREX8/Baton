import type { ChatDelta } from '../../../shared/types'
import { ModelError, providerError } from './failure'

/** Assemble the same provider message consumed by the ordinary JSON/tool path. Previews never authorize a tool. */
export async function readChatSse(reader: ReadableStreamDefaultReader<Uint8Array>, anthropic: boolean,
  preview: (delta: ChatDelta) => void, key?: string,
  receipt?: (usage: Record<string,unknown>, cost?: number, partial?: boolean) => void) {
  const decoder = new TextDecoder()
  let pending = '', bytes = 0, ended = false, finish = '', content = '', refusal = ''
  let reasoningContent: string | undefined
  let responseStarted = false
  let refusedBeforeOutput = false
  let finalOutputUsage = false
  let fields: string[] = []
  const usage: Record<string, unknown> = {}
  const tools = new Map<number,{id:string;type:'function';function:{name:string;arguments:string}}>()
  const blocks = new Map<number,Record<string,unknown>>()
  const args = new Map<number,string>()
  const images: unknown[] = []
  let cost: number | undefined
  function frame(data: string) {
    if (!anthropic && data === '[DONE]') { ended = true; return }
    const row = JSON.parse(data)
    Object.assign(usage,row.message?.usage,row.usage)
    if (typeof row.cost_usd === 'number') cost = row.cost_usd
    if (row.error) {
      refusedBeforeOutput = !responseStarted
      const raw = String(row.error.message ?? 'API 流式请求失败')
      const message = (key ? raw.replaceAll(key,'[已隐藏]') : raw).slice(0,1500)
      const e = providerError(message,row.error.code ?? row.error.type)
      throw new ModelError('errorKind' in e && e.errorKind ? e.errorKind : 'transport',message)
    }
    if (anthropic) {
      if (row.type === 'message_start' || row.type === 'content_block_start') responseStarted = true
      if (row.type === 'message_delta') {
        finish = row.delta?.stop_reason ?? finish
        // message_start may already contain both counts, but only the final delta is cumulative.
        if (finish && Number.isSafeInteger(row.usage?.output_tokens) && row.usage.output_tokens >= 0) finalOutputUsage = true
        return
      }
      if (row.type === 'message_stop') { ended = true; return }
      if (!Number.isSafeInteger(row.index) || row.index < 0) return
      if (row.type === 'content_block_start') {
        const b = row.content_block
        blocks.set(row.index,{...b})
        if (b.type === 'tool_use') preview({type:'replace',text:''})
        if (b.type === 'text' && b.text) preview({type:'append',text:b.text})
        if (b.type === 'thinking' && b.thinking) preview({type:'thinking',text:b.thinking})
        return
      }
      const block = blocks.get(row.index), delta = row.delta
      if (!block || row.type !== 'content_block_delta') return
      if (delta.type === 'text_delta' && typeof delta.text === 'string') {
        block.text = String(block.text ?? '') + delta.text
        preview({type:'append',text:delta.text})
      } else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
        block.thinking = String(block.thinking ?? '') + delta.thinking
        preview({type:'thinking',text:delta.thinking})
      } else if (delta.type === 'signature_delta') block.signature = String(block.signature ?? '') + delta.signature
      else if (delta.type === 'input_json_delta') args.set(row.index,(args.get(row.index) ?? '') + delta.partial_json)
      return
    }
    const choice = row.choices?.find((c: {index?:number}) => (c.index ?? 0) === 0)
    if (!choice) return // The usage receipt can follow the last choice.
    responseStarted = true
    finish = choice.finish_reason ?? finish
    const d = choice.delta ?? {}
    if (typeof d.content === 'string') { content += d.content; preview({type:'append',text:d.content}) }
    if (Array.isArray(d.content)) for (const part of d.content) {
      if ((part?.type === 'text' || part?.type === 'output_text') && typeof part.text === 'string') {
        content += part.text
        preview({type:'append',text:part.text})
      } else if (part?.type === 'image_url') images.push(part)
    }
    if (typeof d.reasoning_content === 'string') reasoningContent = (reasoningContent ?? '') + d.reasoning_content
    const thinking = d.reasoning_content ?? d.reasoning
    if (typeof thinking === 'string') preview({type:'thinking',text:thinking})
    if (typeof d.refusal === 'string') refusal += d.refusal
    if (Array.isArray(d.images)) images.push(...d.images)
    for (const part of d.tool_calls ?? []) {
      if (!Number.isSafeInteger(part.index) || part.index < 0) throw new ModelError('protocol','API 工具序号无效')
      const tool = tools.get(part.index) ?? {id:'',type:'function',function:{name:'',arguments:''}}
      if (!tools.has(part.index)) preview({type:'replace',text:''})
      tool.id += part.id ?? ''
      tool.function.name += part.function?.name ?? ''
      tool.function.arguments += part.function?.arguments ?? ''
      tools.set(part.index,tool)
    }
  }
  function line(value: string) {
    if (value.startsWith('data:')) fields.push(value.slice(5).replace(/^ /,''))
    else if (!value && fields.length) { frame(fields.join('\n')); fields = [] }
  }
  try {
    while (!ended) {
      const chunk = await reader.read()
      if (chunk.done) break
      bytes += chunk.value.byteLength
      if (bytes > 8 * 1024 * 1024) throw new ModelError('protocol','API 响应过大')
      const lines = (pending + decoder.decode(chunk.value,{stream:true})).split('\n')
      pending = lines.pop()!
      for (const value of lines) { line(value.replace(/\r$/,'')); if (ended) break }
    }
  } finally {
    // Account separately from publishing the answer. Even a thinking-only stream may be billed.
    if (!refusedBeforeOutput || cost !== undefined || Object.keys(usage).length)
      receipt?.(usage, cost, anthropic ? !finalOutputUsage : !finish)
  }
  if (!ended || !finish) throw new ModelError('output','API 流在完整回答之前中断')
  if (anthropic) {
    for (const [index, json] of args) blocks.get(index)!.input = JSON.parse(json)
    return {content:[...blocks.values()],stop_reason:finish,usage,cost_usd:cost}
  }
  const message = {content,refusal,images,tool_calls:[...tools.values()],reasoning_content:reasoningContent}
  return {choices:[{message,finish_reason:finish}],usage,cost_usd:cost}
}
