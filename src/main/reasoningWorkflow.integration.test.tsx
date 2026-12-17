// @vitest-environment happy-dom
import { act, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { createServer } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expect, it, vi } from 'vitest'
import ConnectionsPanel from '../renderer/src/ConnectionsPanel'
import ModelPicker from '../renderer/src/ModelPicker'
import ReasoningEffortPicker from '../renderer/src/ReasoningEffortPicker'
import { ARC_AGI_2_SOURCE } from '../shared/arcAgi2Data'
import { connectionOctathlonChoices } from '../shared/octathlon'
import type { BatonApi, ConnectionProtocol, ModelConnection, ModelRef } from '../shared/types'
import { ConnectionRegistry } from './connections'
import { discoverConnectionModels, runAgent } from './core/agents'
import { connectionStrategies } from './core/router'

const protocols: ConnectionProtocol[] = ['codex-cli','claude-cli','gemini-cli','antigravity-cli','jsonl-cli','openai-api','anthropic-api']
it.each(protocols)('%s keeps only low checked through a withdrawal, save, restart and return', {timeout:60_000}, async protocol => {
  const dir = await mkdtemp(join(tmpdir(),'baton-catalog-intent-'))
  let efforts = ['low','high']
  const server = createServer((req,res) => {
    res.setHeader('access-control-allow-origin','*')
    res.setHeader('access-control-allow-headers','*')
    if (req.method === 'OPTIONS') { res.end(); return }
    const effort = Object.fromEntries(efforts.map(key => [key,{supported:true}]))
    const row = protocol === 'openai-api' ? {supported_reasoning_efforts:efforts} : {capabilities:{effort:{supported:true,...effort}}}
    res.setHeader('content-type','application/json')
    res.end(JSON.stringify({data:[{id:'nova',label:'Nova',...row}]}))
  })
  await new Promise<void>(done => server.listen(0,'127.0.0.1',done))
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw Error('Expected a loopback port')
  const input = join(dir,'catalog.json')
  const fixture: ModelConnection = {id:'provider',name:'Test',protocol,provider:'fixture',tierCount:1,models:[],
    ...(protocol.endsWith('-api') ? {baseUrl:'http://127.0.0.1:'+addr.port+'/v1'} :
      {executable:process.execPath,args:[resolve('src/main/__fixtures__/reasoning-catalog.cjs'),protocol,input]})}
  const registry = () => new ConnectionRegistry(dir,{isEncryptionAvailable:()=>false,
    encryptString:()=>{throw Error('No key expected')},decryptString:()=>{throw Error('No key expected')}})
  registry().save(fixture)
  let discovery: ReturnType<typeof discoverConnectionModels>
  vi.stubGlobal('baton',{
    discoverModels:(c:ModelConnection) => discovery=discoverConnectionModels(c),
    saveConnection: (async (draft,key,edit) => registry().saveEdit(draft,key,edit)) satisfies BatonApi['saveConnection'],
    getOctathlon:async()=>({sha:'fixture',publishedAt:'',rows:[],suiteTasks:0,taskIds:[],offline:true}),
    getArcAgi2:async()=>({source:ARC_AGI_2_SOURCE,updatedAt:null,fetchedAt:null,fromCache:false,status:'error',rows:[]}),
  })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true)
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host)
  const click = (element:HTMLElement) => act(async()=>element.click())
  const button = (name:string) => [...host.querySelectorAll('button')].find(b=>b.textContent?.trim() === name || b.getAttribute('aria-label') === name)!
  const raw = protocol === 'gemini-cli' || protocol === 'antigravity-cli'
  const id = (level:string) => 'nova'+(raw ? '-' : '@')+level
  const checkbox = (level:string) => host.querySelector<HTMLInputElement>('[aria-label="启用选项 '+id(level)+'"]')!
  async function edit(modelsOnly = true) {
    await act(async()=>root.render(<ConnectionsPanel key={String(modelsOnly)} modelsOnly={modelsOnly} connections={[registry().get(fixture.id)!]} jobs={[]} strategies={[]} changed={async()=>{}}/>))
    await click(button(modelsOnly ? '配置 Test 的模型' : '编辑 Test 连接'))
  }
  async function refresh() {
    await writeFile(input,JSON.stringify(efforts))
    await edit(false)
    await act(async()=>{button('自动获取模型').click();await discovery})
    expect(host.textContent).toContain('已获取 1 个模型')
    await click(button('保存连接'))
    expect(host.querySelector('.connection-editor')).toBeNull()
  }
  async function save() {
    await click(button('保存模型'))
    expect(host.querySelector('.connection-editor')).toBeNull()
  }
  try {
    await writeFile(input,JSON.stringify(efforts))
    await refresh()
    await edit()
    await click(button('展开 nova 推理档'))
    await click(checkbox('low'))
    await save()
    for (const levels of [['high'],['low','high','max']]) {
      efforts = levels
      await refresh()
      await edit()
      await click(button('展开 nova 推理档'))
      expect(checkbox('low').checked).toBe(true)
      expect(checkbox('high').checked).toBe(false)
      if (!levels.includes('low')) expect(host.textContent).toContain('已勾选 · 目录暂缺')
      else expect(checkbox('max').checked).toBe(false)
      expect((host.querySelector('[aria-label="参与自动派单 nova"]') as HTMLInputElement).checked).toBe(false)
      await save()
      expect(registry().dispatchOptions()[fixture.id]).toEqual([])
      expect(registry().options()[fixture.id].map(m=>m.id)).toEqual(levels.includes('low') ? [id('low')] : [])
    }
    await edit()
    await click(button('展开 nova 推理档'))
    expect(['low','high','max'].map(e=>checkbox(e).checked)).toEqual([true,false,false])
  } finally {
    await act(async()=>root.unmount())
    host.remove()
    vi.unstubAllGlobals()
    server.closeAllConnections()
    await new Promise<void>(done=>server.close(()=>done()))
    await rm(dir,{recursive:true,force:true})
  }
})

it('keeps checked efforts through catalog changes, disk reloads, the picker and the actual HTTP call', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'baton-reasoning-workflow-'))
  let efforts: string[] | undefined = ['low', 'high']
  const calls: { model: string; reasoning_effort: string }[] = []
  const server = createServer(async (req, res) => {
    res.setHeader('access-control-allow-origin', '*')
    res.setHeader('access-control-allow-headers', 'content-type')
    res.setHeader('content-type', 'application/json')
    if (req.method === 'OPTIONS') { res.end(); return }
    if (req.url === '/v1/models') {
      res.end(JSON.stringify({ data: [{ id:'nova', supported_reasoning_efforts:efforts }] }))
      return
    }
    if (req.url !== '/v1/chat/completions') { res.writeHead(404).end(); return }
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const { model, reasoning_effort } = JSON.parse(Buffer.concat(chunks).toString())
    calls.push({ model, reasoning_effort })
    res.end(JSON.stringify({ choices:[{ message:{ content:'ok' } }] }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw Error('Missing local test port')
  const fixture: ModelConnection = { id:'local', name:'Local', protocol:'openai-api', provider:'test', tierCount:1,
    baseUrl:'http://127.0.0.1:' + address.port + '/v1', models:[] }
  const registry = () => new ConnectionRegistry(dir, { isEncryptionAvailable:() => false,
    encryptString:() => { throw Error('Unexpected key') }, decryptString:() => { throw Error('Unexpected key') } })
  registry().save(fixture)
  let discovery: ReturnType<typeof discoverConnectionModels>
  const bridge = {
    discoverModels: (draft, key) => {
      const prepared = registry().discovery(draft, key)
      return discovery=discoverConnectionModels(prepared.connection, prepared.apiKey)
    },
    saveConnection: async (draft,key,edit) => registry().saveEdit(draft,key,edit),
    getOctathlon: async () => ({ sha:'fixture', publishedAt:'', rows:[], suiteTasks:0, taskIds:[], offline:true }),
    getArcAgi2: async () => ({ source:ARC_AGI_2_SOURCE, updatedAt:null, fetchedAt:null, fromCache:false, status:'error', rows:[] }),
  } satisfies Pick<BatonApi, 'discoverModels' | 'saveConnection' | 'getOctathlon' | 'getArcAgi2'>
  vi.stubGlobal('baton', bridge)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const render = (node: ReactNode) => act(async () => root.render(node))
  function button(label: string) {
    const button = [...host.querySelectorAll('button')].find(b => b.getAttribute('aria-label') === label || b.textContent?.trim() === label)
    if (!button) throw Error('Missing button: ' + label + ' in ' + host.textContent)
    return button
  }
  const click = (el: HTMLElement) => act(async () => el.click())
  async function edit(modelsOnly = true) {
    await render(<ConnectionsPanel key={String(modelsOnly)} modelsOnly={modelsOnly} connections={[registry().get(fixture.id)!]} strategies={[]} jobs={[]} changed={async () => {}}/>)
    await click(button(modelsOnly ? '配置 Local 的模型' : '编辑 Local 连接'))
  }
  async function refresh() {
    await edit(false)
    await act(async()=>{button('自动获取模型').click();await discovery})
    expect(host.textContent).toContain('已获取 1 个模型')
    await click(button('保存连接'))
    expect(host.querySelector('.connection-editor')).toBeNull()
  }
  async function save() {
    await click(button('保存模型'))
    expect(host.querySelector('.connection-editor')).toBeNull()
  }
  try {
    await refresh()
    await edit()
    await click(button('展开 nova 推理档'))
    for (const label of ['启用选项 nova@low', '启用选项 nova@high', '设为默认 nova@high']) {
      const input = host.querySelector<HTMLInputElement>('[aria-label="' + label + '"]')
      expect(input, label).toBeTruthy()
      await click(input!)
    }
    await click(host.querySelector<HTMLInputElement>('[aria-label="参与自动派单 nova"]')!)
    await save()
    const stages = [
      { efforts:undefined, available:['low','high'], effective:'high' },
      { efforts:['low'], available:['low'], effective:'low' },
      { efforts:[], available:[], effective:undefined },
      { efforts:undefined, available:[], effective:undefined },
      { efforts:['high','low','max'], available:['low','high'], effective:'high' },
    ]
    for (const step of stages) {
      efforts = step.efforts
      await refresh()
      const reopened = registry()
      const connection = reopened.get(fixture.id)!
      const options = reopened.options()[fixture.id]
      expect(connection.defaultReasoning?.nova).toBe('nova@high')
      expect(connection.models.filter(m => m.enabled).map(m => m.id).sort()).toEqual(['nova@high','nova@low'])
      expect(options.map(m => m.reasoning?.effort).sort()).toEqual([...step.available].sort())
      expect(connectionOctathlonChoices(connection).filter(row => row.selected).map(m => m.id).sort()).toEqual(options.map(m => m.id).sort())
      const catalog = { [fixture.id]:options }
      const onChange = vi.fn<(value: ModelRef | undefined) => void>()
      await render(<ModelPicker label="测试执行模型" models={catalog} onChange={onChange}/>)
      await click(button('测试执行模型'))
      const strategy = connectionStrategies(reopened.dispatchOptions()).find(s=>s.id==='connection-'+fixture.id)
      if (step.effective) {
        const id = 'nova@' + step.effective
        const choice = host.querySelector<HTMLButtonElement>('[role="option"][title="' + id + '"]')
        expect(choice, id).toBeTruthy()
        await click(choice!)
        const chosen = onChange.mock.calls[0][0]!
        expect(chosen).toEqual({ agent:fixture.id, model:id })
        expect(strategy?.planner).toEqual(chosen)
        const result = await runAgent({ ...chosen, connection, cwd:dir, prompt:'reply ok', signal:new AbortController().signal, onEvent:() => {} })
        expect(result.ok, result.error).toBe(true)
        // A per-conversation explicit effort changes the wire field but does not enroll or change a default.
        const effortChoice = vi.fn<(value: ModelRef) => void>()
        await render(<ReasoningEffortPicker models={catalog} value={chosen} opensAbove={true} onChange={effortChoice}/>)
        const trigger = host.querySelector<HTMLButtonElement>('.reasoning-effort-trigger')!
        if (step.available.length > 1) {
          await click(trigger)
          expect(host.querySelector<HTMLInputElement>('input[type="range"]')?.getAttribute('aria-valuetext')).toBe('高 (high)')
          await click(button('选择 低 (low)'))
          const explicit = effortChoice.mock.calls[0]![0]
          expect(explicit).toEqual({ agent:fixture.id, model:'nova@low' })
          const adjusted = await runAgent({ ...explicit, connection, cwd:dir, prompt:'reply ok', signal:new AbortController().signal, onEvent:() => {} })
          expect(adjusted.ok, adjusted.error).toBe(true)
          expect(registry().get(fixture.id)?.defaultReasoning?.nova).toBe('nova@high')
        } else {
          expect(trigger.disabled).toBe(true)
          expect(trigger.getAttribute('aria-label')).toBe('推理强度：低 (low)')
        }
      } else {
        expect(strategy).toBeUndefined()
        expect(host.querySelector('[role="option"]')).toBeNull()
      }
    }
    expect(calls).toEqual(['high','low','low','high','low'].map(reasoning_effort => ({ model:'nova', reasoning_effort })))
  } finally {
    await act(async () => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await rm(dir,{ recursive:true, force:true })
  }
})
