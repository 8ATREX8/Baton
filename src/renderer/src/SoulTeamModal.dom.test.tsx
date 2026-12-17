// @vitest-environment happy-dom
import { act } from 'react'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ConnectionRegistry } from '../../main/connections'
import { SettingsStore } from '../../main/settings'
import { SoulTeamProposals } from '../../main/soulTeamProposals'
import { useConfiguration } from './hooks/useConfiguration'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { BatonApi, ModelConnection, Settings } from '../../shared/types'
import { teamCatalog, type SoulTeamPreview } from '../../shared/soulTeamBuilder'
import Composer from './Composer'
import SettingsDialog from './SettingsDialog'

const settings:Settings = {activeStrategyId:'balanced',repos:{},maxParallel:2,captainRef:{agent:'one',model:'a'}}
const connections:ModelConnection[] = ['one','two','three'].map((id,index) => ({
  id,name:id,provider:id,protocol:'openai-api',billing:index === 2 ? 'api' : 'local',tierCount:1,
  models:[{id:'abc'[index],label:id,level:'single',enabled:true}]
}))
const models = Object.fromEntries(connections.map(c => [c.id,c.models.map(m => ({...m,protocol:c.protocol,tier:'mid' as const}))]))
const preview:SoulTeamPreview = {
  proposalId:'test-proposal',
  captain:settings.captainRef!,
  rows:teamCatalog(connections,{}).map((row,index) => ({...row,captain:!index,selected:!index,reason:'分工理由'})),
  references:[{family:'a',title:'检索来源',url:'https://example.org',snippet:'摘要'}]
}
const design = vi.fn<BatonApi['designSoulTeam']>()
const cancel = vi.fn(async () => {})
const apply = vi.fn<BatonApi['applySoulTeam']>()
const changed = vi.fn(async () => {})
let root:Root
beforeEach(() => {
  vi.clearAllMocks()
  design.mockResolvedValue(preview)
  apply.mockResolvedValue({connections,models})
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true)
  vi.stubGlobal('baton',{designSoulTeam:design,cancelSoulTeamDesign:cancel,applySoulTeam:apply})
  root = createRoot(document.body.appendChild(document.createElement('div')))
})
afterEach(async () => {
  await act(async () => root.unmount())
  document.body.replaceChildren()
  localStorage.clear()
  vi.unstubAllGlobals()
})

const panel = () => act(async () => root.render(<SettingsDialog settings={settings} strategies={[]} models={models}
  connections={connections} jobs={[]} repo="" onSave={vi.fn()} onClose={vi.fn()} onConnections={changed} onStrategies={vi.fn()}/>))
const byText = (label:string) => [...document.querySelectorAll('button')].filter(item => !item.closest('dialog:not([open])')).find(item => item.textContent?.trim() === label)!
const click = (target:string | HTMLElement) => act(async () => { (typeof target === 'string' ? byText(target) : target).click() })
function type(selector:string,value:string) {
  return act(async () => {
    const element = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!
    const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
    Object.getOwnPropertyDescriptor(prototype,'value')!.set!.call(element,value)
    element.dispatchEvent(new Event('input',{bubbles:true}))
  })
}

it('uses the unsaved manual, lets the user edit a proposal and confirm billing, and leaves the draft intact',async () => {
  await panel()
  await type('#dispatch-soul','草稿手册')
  await type('.soul-team-form textarea','前端交给 Gemini')
  await click('开始让队长分工')
  expect(design.mock.calls[0][0]).toMatchObject({captainRef:settings.captainRef,dispatchSoul:'草稿手册',
    constraints:'前端交给 Gemini',allowWebSearch:true,overwriteNotes:false,connectionSnapshot:connections})
  const dialog = document.querySelector<HTMLDialogElement>('dialog.soul-team-dialog')!
  expect(dialog.open).toBe(true)
  expect(dialog.textContent).toContain('保持「仅手选」')
  expect(dialog.textContent).toContain('按量付费')
  expect(dialog.querySelector('details')?.textContent).toContain('检索来源')
  const boxes = dialog.querySelectorAll<HTMLInputElement>('input[type=checkbox]')
  expect(boxes[0].disabled).toBe(true)
  expect(boxes[2].checked).toBe(false)
  await click(boxes[2])
  await click(boxes[1])
  await type('input[aria-label="one a 特长备注"]','人工调整')
  await click('确认应用')
  expect(apply.mock.calls[0][0].rows).toMatchObject([
    {selected:true,options:[{id:'a',note:'人工调整'}]},{selected:true},{selected:true,confirmedBilling:true}])
  expect(changed).toHaveBeenCalledWith(connections,models)
  expect(document.querySelector<HTMLTextAreaElement>('#dispatch-soul')!.value).toBe('草稿手册')
  expect(document.querySelector<HTMLDialogElement>('dialog.soul-team-dialog')).toBeNull()
})

it('warns about an unselected API captain and keeps the preview after a snapshot conflict',async () => {
  design.mockResolvedValueOnce({...preview,captain:{agent:'three',model:'c'},
    rows:preview.rows.map(row => ({...row,captain:row.agent === 'three'}))})
  apply.mockRejectedValueOnce(new Error('连接已变化'))
  await panel()
  const picker = document.querySelector<HTMLSelectElement>('select[aria-label="SOUL 队长"]')!
  await act(async () => {
    picker.value = JSON.stringify({agent:'three',model:'c'})
    picker.dispatchEvent(new Event('change',{bubbles:true}))
  })
  expect(document.body.textContent).toContain('生成方案本身可能产生费用')
  await click('开始让队长分工')
  expect(document.querySelector<HTMLDialogElement>('dialog.soul-team-dialog')?.textContent).toContain('未勾选将退回仅手选')
  await click('确认应用')
  expect(apply.mock.calls[0][0].rows[2]).toMatchObject({selected:false,confirmedBilling:false})
  expect(document.querySelector('dialog [role=alert]')?.textContent).toContain('连接已变化')
  expect(changed).not.toHaveBeenCalled()
})

it('cancels pending design and ignores the late result',async () => {
  let finish!:(value:SoulTeamPreview)=>void
  design.mockReturnValueOnce(new Promise(resolve => {finish = resolve}))
  await panel()
  await click('开始让队长分工')
  await click('取消')
  await act(async () => finish(preview))
  expect(cancel).toHaveBeenCalledOnce()
  expect(document.querySelector<HTMLDialogElement>('dialog.soul-team-dialog')).toBeNull()
  expect(apply).not.toHaveBeenCalled()
})

it('uses the home picker override and the same form, with editable search and overwrite switches',async () => {
  await act(async () => root.render(<Composer repo="" models={models} connections={connections} settings={settings}
    onConnections={changed} strategies={[]} onPickRepo={vi.fn()} onCreatedProject={vi.fn()} onStarted={vi.fn()} onOpenSettings={vi.fn()}/>))
  await click(document.querySelector<HTMLButtonElement>('button[aria-label="SOUL 队长"]')!)
  const group = document.querySelectorAll<HTMLButtonElement>('.picker-group-head')[1]
  if (group.getAttribute('aria-expanded') === 'false') await click(group)
  await click(document.querySelector<HTMLButtonElement>('.picker-option[title="b"]')!)
  await click('一键配队')
  const switches = document.querySelectorAll<HTMLInputElement>('dialog input[type=checkbox]')
  await click(switches[0])
  await click(switches[1])
  await click('开始让队长分工')
  expect(design.mock.calls[0][0]).toMatchObject({captainRef:{agent:'two',model:'b'},allowWebSearch:false,overwriteNotes:true})
  await click('取消')
  expect(apply).not.toHaveBeenCalled()
})

it('blocks design until the narrowed provider save has settled and the receipt is reflected',async () => {
  let finish!:()=>void
  const save = vi.fn(() => new Promise<void>(resolve => {finish = resolve}))
  const render = (value:Settings) => act(async () => root.render(<SettingsDialog settings={value} strategies={[]}
    models={models} connections={connections} jobs={[]} repo="" onSave={save} onClose={vi.fn()}
    onConnections={changed} onStrategies={vi.fn()}/>))
  await render({...settings,preferredProvider:'one',settingsRevision:0})
  const toggle = () => document.querySelector<HTMLInputElement>('input[aria-label="仅使用指定供应商"]')!
  await click(toggle())
  await click('保存')
  await click(toggle())
  expect(byText('开始让队长分工').disabled).toBe(true)
  await click('开始让队长分工')
  expect(design).not.toHaveBeenCalled()
  await render({...settings,settingsRevision:1,providerOnly:true,preferredProvider:'one',activeStrategyId:'provider-first'})
  expect(toggle().checked).toBe(true)
  await act(async () => finish())
  await click('开始让队长分工')
  expect(design.mock.calls[0][0]).toMatchObject({settingsRevision:1,allowedProvider:'one'})
})

it.each(['settings','home'] as const)('invalidates late and already rendered previews in %s',async entry => {
  const render = (value:Settings,blocked=false) => act(async () => root.render(entry === 'home'
    ? <Composer repo="" models={models} connections={connections} settings={value} savingSettings={blocked}
      onConnections={changed} strategies={[]} onPickRepo={vi.fn()} onCreatedProject={vi.fn()} onStarted={vi.fn()} onOpenSettings={vi.fn()}/>
    : <SettingsDialog settings={value} strategies={[]} models={models} savingSettings={blocked}
      connections={connections} jobs={[]} repo="" onSave={vi.fn()} onClose={vi.fn()} onConnections={changed} onStrategies={vi.fn()}/>))
  async function start() {
    if (entry === 'home') await click('一键配队')
    await click('开始让队长分工')
  }
  let deliver!:(value:SoulTeamPreview)=>void
  design.mockReturnValueOnce(new Promise(resolve => {deliver = resolve}))
  await render(settings,true)
  expect(byText(entry === 'home' ? '一键配队' : '开始让队长分工').disabled).toBe(true)
  await render(settings)
  await start()
  const updated = {...settings,settingsRevision:1}
  await render(updated)
  await act(async () => deliver(preview))
  expect(document.querySelector<HTMLDialogElement>('dialog.soul-team-dialog')).toBeNull()
  await start()
  expect(document.querySelector<HTMLDialogElement>('dialog.soul-team-dialog')?.textContent).toContain('确认应用')
  await render({...updated,settingsRevision:2})
  expect(document.querySelector<HTMLDialogElement>('dialog.soul-team-dialog')).toBeNull()
  expect(cancel).toHaveBeenCalledTimes(2)
  expect(apply).not.toHaveBeenCalled()
})

it('invalidates a preview when the editable manual changes without a saved revision',async () => {
  await panel()
  await type('#dispatch-soul','草稿一')
  await click('开始让队长分工')
  expect(byText('保存').disabled).toBe(true)
  await type('#dispatch-soul','草稿二')
  expect(document.querySelector<HTMLDialogElement>('dialog.soul-team-dialog')).toBeNull()
  expect(cancel).toHaveBeenCalledOnce()
  await click('开始让队长分工')
  await click('确认应用')
  expect(apply.mock.calls[0][0]).toMatchObject({proposalId:'test-proposal',dispatchSoul:'草稿二'})
})

it.each(['stay','home','reopen'] as const)('keeps the saved provider scope across a delayed configuration receipt (%s)',async path => {
  const dir = mkdtempSync(join(tmpdir(),'team-hook-'))
  const keys = {isEncryptionAvailable:()=>false,encryptString:()=>Buffer.alloc(0),decryptString:()=>''}
  try {
    const registry = new ConnectionRegistry(dir,keys)
    registry.delete('codex')
    registry.delete('claude')
    for (const connection of connections.slice(0,2)) {
      registry.save({...connection,baseUrl:'http://127.0.0.1:12345',models:connection.models.map(m => ({...m,dispatchable:true}))})
    }
    const store = new SettingsStore(dir,registry)
    store.save({...settings,activeStrategyId:'provider-first',preferredProvider:'one',providerOnly:false})
    const gate = new SoulTeamProposals(registry,async () => {})
    const original = registry.get('two')
    let deliver!:()=>void
    const receipt = new Promise<void>(resolve => {deliver = resolve})
    const api = {
      listModels:async () => registry.options(),listConnections:async () => registry.list(),
      listStrategies:async () => store.strategies(),
      getSettings:async () => ({...store.get(),settingsRevision:gate.settingsRevision}),
      saveSettings:async (value:Settings) => {
        const saved = await gate.saveSettings(async () => store.save(value))
        await receipt
        return {...saved,settingsRevision:gate.settingsRevision}
      }
    }
    design.mockImplementation(input => gate.design(input,async () => ({
      captain:settings.captainRef!,references:[],
      rows:teamCatalog(registry.list(),input).map(row => ({...row,reason:'分工',
        captain:row.agent === 'one',selected:row.agent === 'one'}))
    })))
    apply.mockImplementation(async changes => gate.apply(changes))
    function Harness({home}:{home:boolean}) {
      const config = useConfiguration(api)
      if (!config.settings) return null
      const shared = {settings:config.settings,connections:config.connections,models:config.models,strategies:config.strategies,
        savingSettings:config.savingSettings,onConnections:config.connectionsChanged,repo:''}
      return home ? <Composer {...shared} onPickRepo={vi.fn()} onCreatedProject={vi.fn()} onStarted={vi.fn()} onOpenSettings={vi.fn()}/>
        : <SettingsDialog {...shared} jobs={[]} onSave={config.saveSettings} onClose={vi.fn()} onStrategies={config.strategiesChanged}/>
    }
    const render = (home=false) => act(async () => root.render(<Harness home={home}/>))
    await render()
    const toggle = () => document.querySelector<HTMLInputElement>('input[aria-label="仅使用指定供应商"]')!
    await click(toggle())
    await click('保存')
    expect(new SettingsStore(dir,registry).get().providerOnly).toBe(true)
    if (path !== 'stay') await render(true)
    if (path === 'reopen') await render()
    expect(byText(path === 'home' ? '一键配队' : '开始让队长分工').disabled).toBe(true)
    await act(async () => deliver())
    if (path === 'home') await click('一键配队')
    else {
      expect(toggle().checked).toBe(true)
      await type('#dispatch-soul','本版本手册草稿')
    }
    await click('开始让队长分工')
    expect(design.mock.calls[0][0]).toMatchObject({settingsRevision:1,allowedProvider:'one'})
    if (path !== 'home') expect(design.mock.calls[0][0].dispatchSoul).toBe('本版本手册草稿')
    await click('确认应用')
    expect(apply).toHaveBeenCalledOnce()
    expect(apply.mock.calls[0][0].rows.map(row => row.agent)).toEqual(['one'])
    expect(document.querySelector('dialog.soul-team-dialog')).toBeNull()
    expect(registry.get('two')).toEqual(original)
    expect(new ConnectionRegistry(dir,keys).get('two')).toEqual(original)
    if (path === 'reopen') {
      await click(toggle())
      await click('开始让队长分工')
      expect(design.mock.calls[1][0].allowedProvider).toBeUndefined()
      expect(design.mock.calls[1][0].settingsRevision).toBe(1)
      await click(document.querySelectorAll<HTMLInputElement>('dialog input[type=checkbox]')[1])
      await click('确认应用')
      expect(apply.mock.calls[1][0].rows.map(row => row.agent)).toEqual(['one','two'])
      expect(document.querySelector('dialog.soul-team-dialog')).toBeNull()
      expect(new SettingsStore(dir,registry).get().providerOnly).toBe(true)
      expect(new ConnectionRegistry(dir,keys).get('two')).toEqual(original)
    }
  } finally { rmSync(dir,{recursive:true,force:true}) }
})
