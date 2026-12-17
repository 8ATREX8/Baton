import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { COMPACT_DONE_MARKER } from '../../../shared/dispatchTransport'
import type { AgentEvent, ModelConnection } from '../../../shared/types'
import { apiRun } from './httpApi'
import { observeRun } from './runDiagnostic'

type Protocol = 'openai-api' | 'anthropic-api'

function harness(protocol: Protocol, systemPrompt?: string) {
  const connection: ModelConnection = {id:'fixture',name:'Fixture',provider:'anthropic',protocol,baseUrl:'https://model.example/v1',tierCount:1,models:[]}
  const wire = vi.fn<(url: URL, init: RequestInit) => Promise<Response>>()
  const events: AgentEvent[] = []
  let now = 0
  const trace = observeRun('http', () => 1, () => now)
  vi.stubGlobal('fetch', wire)
  return {
    wire, events,
    body: (index: number) => JSON.parse(String(wire.mock.calls[index][1].body)),
    diagnostic: () => trace.finish(true),
    answer: (text: string) => protocol === 'anthropic-api'
      ? Response.json({content:[{type:'text',text}],stop_reason:'end_turn'})
      : Response.json({choices:[{message:{content:text},finish_reason:'stop'}]}),
    tools: (...calls: [string, object][]) => protocol === 'anthropic-api'
      ? Response.json({content:calls.map(([name,input], i) => ({type:'tool_use',id:'call-' + i,name,input})),stop_reason:'tool_use'})
      : Response.json({choices:[{message:{tool_calls:calls.map(([name,args], i) => ({
        id:'call-' + i,type:'function',function:{name,arguments:JSON.stringify(args)}
      }))},finish_reason:'tool_calls'}]}),
    async run(cwd = '.', compactWriteDone = false) {
      await apiRun(connection, undefined, 'fixture-model', cwd, 'dynamic task', undefined, new AbortController().signal,
        event => {
          events.push(event)
          if (event.kind === 'tool' || event.kind === 'tool_result' || event.kind === 'text') now += 5
        }, undefined, undefined, undefined, undefined, undefined, undefined,
        undefined, undefined, trace, {systemPrompt,compactWriteDone})
      trace.mark('resultMs')
    }
  }
}

afterEach(() => vi.unstubAllGlobals())

it('prepends the OpenAI system message while keeping tool order deterministic through continuations', async () => {
  const h = harness('openai-api', 'stable rules')
  h.wire.mockResolvedValueOnce(h.tools(['list_files',{path:'.'}])).mockResolvedValueOnce(h.answer('done'))
  await h.run()
  expect(h.body(0).messages).toEqual([{role:'system',content:'stable rules'},{role:'user',content:'dynamic task'}])
  expect(h.body(1).messages.slice(0, 2)).toEqual(h.body(0).messages)
  expect(h.body(1).tools).toEqual(h.body(0).tools)
  expect(h.body(0).tools.map((tool: {function:{name:string}}) => tool.function.name)).toEqual(['list_files','read_file','write_file'])
})

it('marks the Anthropic tool prefix and system block on each tool turn', async () => {
  const h = harness('anthropic-api', 'stable rules')
  h.wire.mockResolvedValueOnce(h.tools(['list_files',{path:'.'}])).mockResolvedValueOnce(h.answer('done'))
  await h.run()
  const system = [{type:'text',text:'stable rules',cache_control:{type:'ephemeral'}}]
  expect(h.body(0).tools.map((tool:{name:string})=>tool.name)).toEqual(['list_files','read_file','write_file'])
  expect(h.body(0).tools.map((tool:{cache_control?:object})=>tool.cache_control)).toEqual([undefined,undefined,{type:'ephemeral'}])
  expect(h.body(0).system).toEqual(system)
  expect(h.body(1).system).toEqual(system)
  expect(h.body(0).messages).toEqual([{role:'user',content:'dynamic task'}])
  expect(h.body(1).tools).toEqual(h.body(0).tools)
})

it.each([
  [400, 'Unknown field cache_control'],
  [422, 'system: Input should be a valid string'],
  [422, 'ephemeral is unsupported']
] as const)('uses plain Anthropic system after HTTP %s %s for the rest of the run', async (status, message) => {
  const h = harness('anthropic-api', 'stable rules')
  h.wire.mockResolvedValueOnce(Response.json({error:{message}},{status}))
    .mockResolvedValueOnce(h.tools(['list_files',{path:'.'}])).mockResolvedValueOnce(h.answer('done'))
  await h.run()
  expect(h.wire).toHaveBeenCalledTimes(3)
  expect(h.body(0).system).toEqual([{type:'text',text:'stable rules',cache_control:{type:'ephemeral'}}])
  expect(h.body(0).tools.at(-1).cache_control).toEqual({type:'ephemeral'})
  const plainTools=h.body(0).tools.map(({cache_control,...tool}:Record<string,unknown>)=>tool)
  expect(h.body(1)).toEqual({...h.body(0),tools:plainTools,system:'stable rules'})
  expect(h.body(2).tools).toEqual(plainTools)
  expect(h.body(2).system).toBe('stable rules')
})

it('surfaces unrelated HTTP 400 errors without a system fallback', async () => {
  const h = harness('anthropic-api', 'stable rules')
  h.wire.mockResolvedValueOnce(Response.json({error:{message:'Invalid model id'}},{status:400}))
  await expect(h.run()).rejects.toThrow('Invalid model id')
  expect(h.wire).toHaveBeenCalledTimes(1)
})

it.each(['openai-api', 'anthropic-api'] as const)('accepts an empty %s completion after a successful write and records the last tool result', async protocol => {
  const cwd = await mkdtemp(join(tmpdir(), 'dispatch-transport-'))
  try {
    const h = harness(protocol)
    h.wire.mockResolvedValueOnce(h.tools(['write_file',{path:'result.txt',content:'actual write'}], ['write_file',{path:'result.txt'}]))
      .mockResolvedValueOnce(h.answer(' \n'))
    await h.run(cwd, true)
    expect(await readFile(join(cwd, 'result.txt'), 'utf8')).toBe('actual write')
    expect(h.events.filter(event => event.kind === 'tool_result').map(event => event.ok)).toEqual([true,false])
    expect(h.events.filter(event => event.kind === 'text')).toEqual([{kind:'text',text:COMPACT_DONE_MARKER}])
    expect(h.diagnostic()).toMatchObject({lastToolResultMs:15, resultMs:25})
    expect(h.diagnostic()).not.toHaveProperty('firstTextMs')
    expect(h.body(0)).not.toHaveProperty('system')
    expect(h.body(0).messages).toEqual([{role:'user',content:'dynamic task'}])
  } finally {
    await rm(cwd, {recursive:true,force:true})
  }
})

it.each([
  ['no tools', []],
  ['only reads', [['list_files',{path:'.'}]]],
  ['failed write', [['write_file',{path:'result.txt'}]]]
] as [string, [string,object][]][])('keeps the empty answer error after %s', async (_name, tools) => {
  const h = harness('openai-api')
  if (tools.length) h.wire.mockResolvedValueOnce(h.tools(...tools))
  h.wire.mockResolvedValueOnce(h.answer(''))
  await expect(h.run('.', true)).rejects.toThrow('模型未返回答案')
  expect(h.events.some(event => event.kind === 'text')).toBe(false)
})

it('keeps the baseline empty answer error even after a successful write', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'dispatch-transport-'))
  try {
    const h = harness('openai-api')
    h.wire.mockResolvedValueOnce(h.tools(['write_file',{path:'result.txt',content:'actual write'}])).mockResolvedValueOnce(h.answer(''))
    await expect(h.run(cwd)).rejects.toThrow('模型未返回答案')
    expect(await readFile(join(cwd, 'result.txt'), 'utf8')).toBe('actual write')
  } finally {
    await rm(cwd, {recursive:true,force:true})
  }
})
