import { afterEach, expect, it, vi } from 'vitest'
import type { AgentEvent, ChatDelta, ConnectionProtocol, ModelConnection } from '../../../shared/types'
import { runAgent } from './index'
import { addUsage } from '../dailyUsage'
import { sumUsage } from '../../../shared/usage'

afterEach(() => vi.unstubAllGlobals())
const frame = (row: unknown) => new TextEncoder().encode('data: ' + (typeof row === 'string' ? row : JSON.stringify(row)) + '\r\n\r\n')
function streaming(protocol: ConnectionProtocol, prices?: ModelConnection['prices']) {
  let socket!: ReadableStreamDefaultController<Uint8Array>
  const stream = new ReadableStream<Uint8Array>({start(controller) { socket = controller }})
  const request = vi.fn(async () => new Response(stream,{headers:{'content-type':'text/event-stream'}}))
  vi.stubGlobal('fetch',request)
  const events:AgentEvent[] = [], deltas:ChatDelta[] = []
  const connection:ModelConnection = {id:'test',protocol,name:'test',provider:'test',tierCount:1,
    baseUrl:'https://example.test/v1/',models:[],prices}
  const record = vi.fn()
  const result = runAgent({agent:'test',connection,model:'demo',cwd:'.',prompt:'hello',signal:new AbortController().signal,
    budget:{check:vi.fn(),record},
    readOnlyChat:true,onEvent:e=>events.push(e),preview:d=>deltas.push(d)})
  return {socket,request,result,events,deltas,record,send:(row:unknown)=>socket.enqueue(frame(row))}
}

it('previews OpenAI chunks before completion; commits one answer and records the trailing usage receipt',async () => {
  const s = streaming('openai-api')
  const chunk = (delta:object, finish_reason?:string) => s.send({choices:[{index:0,delta,finish_reason}]})
  chunk({reasoning_content:'可见摘要'})
  const bytes = frame({choices:[{delta:{content:'开🧪'}}]})
  for (const b of bytes) s.socket.enqueue(Uint8Array.of(b))
  await vi.waitFor(() => expect(s.deltas).toContainEqual({type:'append',text:'开🧪'}))
  expect(s.events.some(e=>e.kind==='text')).toBe(false)
  chunk({content:'始'},'stop')
  s.send({choices:[],usage:{prompt_tokens:3,completion_tokens:2}})
  s.send('[DONE]')
  expect(await s.result).toMatchObject({ok:true,usage:{inputTokens:3,outputTokens:2}})
  expect(s.deltas).toContainEqual({type:'thinking',text:'可见摘要'})
  expect(s.events.filter(e=>e.kind==='text')).toEqual([{kind:'text',text:'开🧪始'}])
})

it('meters an interrupted stream once without publishing partial text',async () => {
  const s = streaming('openai-api')
  s.send({choices:[{delta:{content:'未完'},finish_reason:'stop'}]})
  s.send({choices:[],usage:{prompt_tokens:3,completion_tokens:2,cost_usd:0.01}})
  s.socket.close()
  expect(await s.result).toMatchObject({ok:false,usage:{inputTokens:3,outputTokens:2,costUsd:0.01}})
  expect(s.record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({inputTokens:3,outputTokens:2,costUsd:0.01}),false)
  expect(s.events.some(e=>e.kind==='text')).toBe(false)
})

it.each(['reasoning','reasoning_content'])('marks missing receipts if the stream stops after just %s',async field => {
  const s = streaming('openai-api')
  s.send({choices:[{delta:{[field]:'思考片段'}}]})
  s.socket.close()
  expect((await s.result).ok).toBe(false)
  expect(s.record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({incompleteCost:true,inputTokens:undefined,outputTokens:undefined}),false)
  expect(s.events.some(e=>e.kind==='text')).toBe(false)
})

it('keeps Anthropic start usage as a lower bound until the cumulative output receipt arrives',async () => {
  const s = streaming('anthropic-api',{demo:{input:1,output:2}})
  s.send({type:'message_start',message:{usage:{input_tokens:25,output_tokens:1}}})
  s.send({type:'content_block_start',index:0,content_block:{type:'text',text:''}})
  s.send({type:'content_block_delta',index:0,delta:{type:'text_delta',text:'这条输出没有最终用量'}})
  s.socket.close()
  const result = await s.result
  expect(result.ok).toBe(false)
  expect(s.record).toHaveBeenCalledTimes(1)
  expect(addUsage(undefined,s.record.mock.calls[0][0])).toEqual({tokens:26,usd:0,unknownTokens:true,unknownUsd:true})
  expect(result.usage).toMatchObject({inputTokens:25,outputTokens:1,incompleteCost:true})
  expect(sumUsage([{inputTokens:1,outputTokens:2},result.usage])).toMatchObject({inputTokens:26,outputTokens:3,incompleteTokens:true})
  expect(s.events.some(e=>e.kind==='text')).toBe(false)
})

it.each([false,true])('distinguishes a truncated first SSE frame from an explicit refusal (%s)', async refused => {
  const s = streaming('openai-api')
  if (refused) s.send({error:{message:'service unavailable'}})
  else s.socket.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":'))
  s.socket.close()
  expect((await s.result).ok).toBe(false)
  expect(s.record).toHaveBeenCalledTimes(refused ? 0 : 1)
})

it.each(['disconnect','invalid JSON','refused','network failure'])('meters broken successful JSON responses only (%s)',async cause => {
  const record = vi.fn()
  const connection:ModelConnection = {id:'test',protocol:'openai-api',name:'test',provider:'test',tierCount:1,
    baseUrl:'https://example.test/v1/',models:[]}
  vi.stubGlobal('fetch',async () => {
    if (cause === 'network failure') throw new TypeError('not connected')
    if (cause === 'refused') return new Response('{"error":{"message":"limit"}}',{status:429})
    let sent = false
    return new Response(new ReadableStream<Uint8Array>({pull(controller) {
      if (!sent) {
        sent = true
        controller.enqueue(new TextEncoder().encode('{"choices":[{"message":{"content":"half'))
      } else if (cause === 'disconnect') controller.error(new Error('reader failed'))
      else controller.close()
    }}))
  })
  const result = await runAgent({agent:'test',connection,model:'demo',cwd:'.',prompt:'hello',
    signal:new AbortController().signal,budget:{check:vi.fn(),record},onEvent:()=>{}})
  expect(result.ok).toBe(false)
  if (cause === 'refused' || cause === 'network failure') expect(record).not.toHaveBeenCalled()
  else {
    expect(record).toHaveBeenCalledTimes(1)
    expect(addUsage(undefined,record.mock.calls[0][0])).toMatchObject({unknownTokens:true,unknownUsd:true})
  }
})

it.each([false,true])('Anthropic emits visible thinking, requires message_stop before publishing (%s)',async end => {
  const s = streaming('anthropic-api')
  s.send({type:'message_start',message:{usage:{input_tokens:7}}})
  s.send({type:'content_block_start',index:0,content_block:{type:'thinking',thinking:''}})
  s.send({type:'content_block_delta',index:0,delta:{type:'thinking_delta',thinking:'摘要'}})
  s.send({type:'content_block_start',index:1,content_block:{type:'text',text:''}})
  s.send({type:'content_block_delta',index:1,delta:{type:'text_delta',text:'回复'}})
  s.send({type:'message_delta',delta:{stop_reason:'end_turn'},usage:{output_tokens:4},cost_usd:0.04})
  if (end) s.send({type:'message_stop'})
  s.socket.close()
  expect(await s.result).toMatchObject({ok:end})
  expect(s.record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({inputTokens:7,outputTokens:4,costUsd:0.04}),false)
  expect(s.deltas).toContainEqual({type:'thinking',text:'摘要'})
  expect(s.events.filter(e=>e.kind==='text')).toEqual(end ? [{kind:'text',text:'回复'}] : [])
})
