import { expect, it, vi } from 'vitest'
import type { AgentEvent, ConnectionProtocol, ModelConnection } from '../../../shared/types'
import { protocolCapabilities } from '../../../shared/protocolCapabilities'
import type { CliDriver, HttpDriver } from './driver'
import { canReadQuota, runAgent, runStructured } from './index'
import { getDriver, inspectTools, registerTestDriver, stockProtocol } from './registry'

it('exposes the runtime capabilities of all seven builtin drivers', () => {
  expect(Object.keys(protocolCapabilities)).toHaveLength(7)
  for (const protocol of Object.keys(protocolCapabilities)) {
    const driver = getDriver(protocol)!
    expect(driver.protocol).toBe(protocol)
    expect(driver.capabilities).toBe(protocolCapabilities[protocol as ConnectionProtocol])
    expect(canReadQuota({protocol})).toBe(!!driver.readQuota)
    expect(driver.discover).toBeTypeOf('function')
    expect(driver.capabilities.mcpPassthrough).toBe(protocol === 'claude-cli' ? 'claude-config' : 'unsupported')
    expect(driver.capabilities.mcpNote).toBeTruthy()
  }
  expect(stockProtocol('claude')).toBe('claude-cli')
  expect(stockProtocol('codex')).toBe('codex-cli')
  expect(stockProtocol('gemini')).toBeUndefined()
  expect(getDriver('antigravity-cli')!.capabilities.readOnly).toBe('snapshot-approval')
  expect(getDriver('claude-cli')!.capabilities.approval).toBe('stdio')
  expect(getDriver('jsonl-cli')!.capabilities.readOnly).toBe('unsupported')
})

it('reports only tools that the read-only driver can supply under the connection settings', () => {
  for (const protocol of ['claude-cli','gemini-cli','antigravity-cli','openai-api','anthropic-api'])
    expect(inspectTools(protocol)).toEqual(['workspace-read'])
  expect(inspectTools('codex-cli')).toEqual(['workspace-read','external-read'])
  for (const protocol of [undefined,'unregistered','jsonl-cli']) expect(inspectTools(protocol)).toEqual([])
  for (const args of [['-c','web_search="disabled"'],['--disable=web_search'],['--profile','custom'],['--']])
    expect(inspectTools('codex-cli',{args})).toEqual([])
  for (const args of [['--oss'],['--local-provider=ollama'],['--remote','example']])
    expect(inspectTools('codex-cli',{args})).not.toContain('external-read')
})

it('previews Claude parent stream events and ignores nested messages and results', () => {
  const preview = vi.fn()
  const parse = (getDriver('claude-cli') as CliDriver).createParser({agent:'c',readOnlyChat:true,preview})
  const row = (delta:object) => ({type:'stream_event',event:{type:'content_block_delta',delta}})
  parse(row({type:'thinking_delta',thinking:'摘要'}))
  parse(row({type:'text_delta',text:'正在生成'}))
  parse({...row({type:'text_delta',text:'子代理'}),parent_tool_use_id:'tool'})
  const nested = parse({type:'result',result:'子代理',parent_tool_use_id:'tool'})
  expect(nested).toMatchObject({events:[],completed:false,finalText:undefined})
  expect(preview.mock.calls.flat()).toEqual([{type:'thinking',text:'摘要'},{type:'append',text:'正在生成'}])
  expect(parse({type:'result',result:'已完成'})).toMatchObject({completed:true,finalText:'已完成'})
})

it('previews Codex cumulative items once, accepting only the parent final message', () => {
  const preview = vi.fn()
  const parse = (getDriver('codex-cli') as CliDriver).createParser({agent:'c',readOnlyChat:true,preview})
  parse({type:'thread.started',thread_id:'main'})
  const reasoning = {type:'reasoning',id:'one',text:'思'}
  parse({type:'item.updated',item:reasoning})
  parse({type:'item.completed',item:{...reasoning,text:'思路'}})
  const message = {type:'agent_message',id:'two',text:'看看',phase:'commentary'}
  expect(parse({type:'item.completed',item:message}).events).toEqual([])
  expect(parse({type:'item.completed',thread_id:'child',item:{...message,text:'其他'}}).events).toEqual([])
  const item = {...message,phase:'final_answer',text:'答复'}
  expect(parse({type:'item.updated',item}).events).toEqual([])
  expect(parse({type:'item.completed',item}).events).toEqual([{kind:'text',text:'答复'}])
  expect(preview.mock.calls.flat().filter(d=>d.type === 'thinking').map(d=>d.text).join('').trim()).toBe('思路')
  expect(preview.mock.calls.flat()).not.toContainEqual({type:'replace',text:'其他'})
})

it('uses a scoped driver through both original entry points and rejects it after removal', async () => {
  const protocol = 'controlled-test'
  const events: AgentEvent[] = []
  const runApi: HttpDriver['runApi'] = vi.fn(async (_c,_key,_m,_cwd,prompt,schema,_signal,emit) => {
    emit({kind:'text', text:prompt})
    return schema ? {answer:prompt} : undefined
  })
  const connection: ModelConnection = {id:'test',name:'Test',provider:'local',tierCount:1,
    protocol:protocol as ConnectionProtocol, models:[]}
  const options = {agent:'test', connection, model:'unit', cwd:'.', prompt:'hello', signal:new AbortController().signal,
    onEvent:(event:AgentEvent) => { events.push(event) }}
  const driver: HttpDriver = {protocol, capabilities:protocolCapabilities['openai-api'], runApi}
  const remove = registerTestDriver(driver)
  try {
    expect(() => registerTestDriver(driver)).toThrow('驱动已注册')
    expect((await runAgent(options)).ok).toBe(true)
    expect(await runStructured({...options,schema:{type:'object',required:['answer']}})).toMatchObject({ok:true,value:{answer:'hello'}})
    expect(events.filter(e=>e.kind === 'text')).toHaveLength(2)
  } finally { remove() }
  expect(await runAgent(options)).toMatchObject({ok:false, failure:{kind:'protocol'}})
  expect(runApi).toHaveBeenCalledTimes(2)
})
