// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { BatonApi, ModelConnection, Settings } from '../../shared/types'
import { catalogOptions, refreshModelCatalog } from '../../shared/modelReasoning'
import ConnectionsPanel from './ConnectionsPanel'
import ModelPicker from './ModelPicker'
import SettingsDialog from './SettingsDialog'

const nova = (efforts?: string[]) => catalogOptions([{ id:'nova', label:'Nova', efforts }])
const initial = (): ModelConnection => ({
  id:'test', name:'Test', provider:'local', protocol:'openai-api', baseUrl:'https://example.invalid', tierCount:3,
  models:nova(['low','high']).map(m => ({ ...m, enabled:false, level:'mid', source:'catalog' }))
})
let host: HTMLDivElement, root: Root
const discover = vi.fn<BatonApi['discoverModels']>()
const save = vi.fn<BatonApi['saveConnection']>()
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('baton', { discoverModels:discover, saveConnection:save, getArcAgi2: vi.fn().mockRejectedValue(Error('offline')), getOctathlon:vi.fn().mockRejectedValue(Error('offline')) })
  save.mockImplementation(async c => [structuredClone(c)])
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  vi.resetAllMocks()
  vi.unstubAllGlobals()
})
const byLabel = <T extends HTMLElement>(label: string) => host.querySelector<T>('[aria-label="' + label + '"]')!
const button = (text:string) => Array.from(host.querySelectorAll('button')).find(b=>b.textContent === text)!
const click = (node:HTMLElement) => act(async () => node.click())
async function edit(c:ModelConnection, modelsOnly = true) {
  await act(async () => root.render(<ConnectionsPanel key={String(modelsOnly)} modelsOnly={modelsOnly} connections={[c]} jobs={[]} strategies={[]} changed={async()=>{}}/>))
  await click(byLabel(modelsOnly ? '配置 Test 的模型' : '编辑 Test 连接'))
}
async function saved() {
  await click(button('保存模型'))
  return save.mock.lastCall![0]
}

it('允许为订阅 CLI 填写每日预算参考单价，并按实际模型分组保存', async () => {
  const c = initial()
  await edit({...c, protocol:'codex-cli',baseUrl:undefined,billing:'subscription',
    models:c.models.map(m=>({...m,enabled:true}))})
  const details = Array.from(host.querySelectorAll('details')).find(d=>d.textContent?.includes('每日预算参考单价'))!
  expect(details.querySelectorAll('fieldset')).toHaveLength(1)
  const input = details.querySelector('input')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(input,'2.5')
    input.dispatchEvent(new Event('input',{bubbles:true}))
  })
  expect(await saved()).toMatchObject({billing:'subscription',prices:{nova:{input:2.5}}})
})

it('在连接管理中保存并发上限，纠正无效输入并可清空恢复全局上限', async () => {
  const c = initial()
  await edit({...c,maxParallel:2},false)
  const field = () => byLabel<HTMLInputElement>('此连接并发上限')
  async function enter(value:string) {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(field(),value)
      field().dispatchEvent(new Event('input',{bubbles:true}))
    })
  }
  expect(field().value).toBe('2')
  await enter('1.5')
  await click(button('保存连接'))
  expect(host.querySelector('[role=alert]')?.textContent).toContain('正整数')
  expect(save).not.toHaveBeenCalled()
  await enter('3')
  await click(button('保存连接'))
  expect(save.mock.lastCall![0].maxParallel).toBe(3)
  await edit(save.mock.lastCall![0],false)
  await enter('')
  await click(button('保存连接'))
  expect(save.mock.lastCall![0].maxParallel).toBeUndefined()
})

it('逐档勾选并指定默认，刷新省略、撤下一档与新增档位后仍保留用户首选', async () => {
  await edit(initial())
  await click(byLabel('展开 nova 推理档'))
  await click(byLabel('启用选项 nova@low'))
  await click(byLabel('启用选项 nova@high'))
  await click(byLabel('设为默认 nova@high'))
  await click(byLabel('参与自动派单 nova'))
  const prepared=await saved()
  const c=refreshModelCatalog(refreshModelCatalog(prepared,nova()),nova(['low','max']))
  await edit(c); await click(byLabel('展开 nova 推理档'))
  expect(byLabel<HTMLInputElement>('参与自动派单 nova').checked).toBe(false)
  expect(byLabel<HTMLInputElement>('启用选项 nova@max').checked).toBe(false)
  expect(host.textContent).toContain('已退出派单')
  expect(byLabel<HTMLInputElement>('设为默认 nova@high').disabled).toBe(true)
  expect(byLabel<HTMLInputElement>('设为默认 nova@high').checked).toBe(true)
  expect(c.defaultReasoning?.nova).toBe('nova@high')
  expect(c.models.filter(m => m.enabled).map(m => m.id).sort()).toEqual(['nova@high','nova@low'])
})

it('来源不明的旧模型可明确保留或确认下线，并能移除已退出派单的行', async () => {
  const c = initial()
  c.models = ['keep','retire'].map(id => ({ id, label:id, enabled:true, level:'mid', unlisted:true }))
  await edit(c)
  await click(byLabel('保留为手动模型 keep'))
  await click(byLabel('确认已下线 retire'))
  expect(host.textContent).toContain('已退出派单')
  expect((await saved()).models.map(m => [m.id,m.source,m.enabled])).toEqual([
    ['keep','manual',true], ['retire','catalog',true]
  ])
  await edit(save.mock.lastCall![0])
  await click(byLabel('移除选项 retire'))
  expect((await saved()).models.map(m => m.id)).toEqual(['keep'])
})

it('连接目录拉取失败不覆盖原目录，模型设置可新添仅聊天可用的模型', async () => {
  const base=initial()
  await edit(base,false)
  for (const rows of [null,[]] as const) {
    if (rows) discover.mockResolvedValueOnce([])
    else discover.mockRejectedValueOnce(Error('page 2 disconnected'))
    await click(button('自动获取模型'))
    expect(host.textContent).toContain('未完整更新')
  }
  await click(button('保存连接'))
  expect(save.mock.lastCall![2]).toEqual({kind:'connection',discovered:undefined})
  await edit(base)
  const field=byLabel<HTMLInputElement>('手动模型 ID')
  await act(async()=>{
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(field,'new-local')
    field.dispatchEvent(new Event('input',{bubbles:true}))
  })
  await click(button('添加模型'))
  const c=await saved()
  expect(c.models.find(m=>m.id==='new-local')).toMatchObject({enabled:true,dispatchable:false})
})

it('切换器按家族显示一次，点击家族选择已生效的精确默认 ID，也可以显式选其他可用档', async () => {
  const change = vi.fn()
  const models = {test:nova(['low','high']).slice(1).map(m => ({
    ...m, tier:'mid' as const, ...(m.id === 'nova@high' && { familyDefault:true as const })
  }))}
  await act(async()=>root.render(<ModelPicker models={models} label="模型" onChange={change}/>))
  await click(byLabel('模型'))
  expect(host.querySelectorAll('.picker-list [role=option]')).toHaveLength(1)
  await click(host.querySelector<HTMLElement>('.picker-list [role=option]')!)
  expect(change).toHaveBeenLastCalledWith({ agent:'test',model:'nova@high' })
  await click(byLabel('模型'))
  await click(byLabel('选择 nova 推理强度'))
  await click(host.querySelector<HTMLElement>('[role=option][title="nova@low"]')!)
  expect(change).toHaveBeenLastCalledWith({ agent:'test',model:'nova@low' })
})

it('目录行左侧是模型身份与状态，右侧整组放默认档和操作，Tab 顺序与视觉一致', async () => {
  const long = 'nova-ultra-long-model-identifier-for-narrow-settings-panels-2026-11-preview'
  const c = initial()
  c.models = [
    ...catalogOptions([{ id:long, label:'Nova Ultra', efforts:['low','high'] }]).map(m => ({ ...m, enabled:true, level:'mid' as const,
      ...(m.id.endsWith('high') ? { unlisted:true as const } : { source:'catalog' as const }) })),
    { id:'kept-by-hand', label:'kept-by-hand', enabled:true, level:'mid', unlisted:true, source:'manual' }
  ]
  const high = c.models.find(m => m.id.endsWith('@high'))!.id
  c.defaultReasoning = { [long]: high }
  await edit(c)
  await click(byLabel('展开 ' + long + ' 推理档'))
  expect(host.textContent).toContain('首选 ' + high + ' 暂不可用')
  const row = byLabel('启用选项 ' + high).closest('.catalog-choice')!
  expect(row.classList.contains('retired')).toBe(true)
  expect([...row.children].map(el => el.className)).toEqual(['catalog-identity','catalog-actions'])
  expect(row.querySelector('.catalog-identity .model-id')?.textContent).toBe(high)
  expect([...row.querySelectorAll('.catalog-status')].map(s => s.textContent)).toEqual(['已勾选 · 目录暂缺 · 已退出派单'])
  const actions = row.querySelector('.catalog-actions')!
  expect([...actions.querySelectorAll('input, button')].map(el => el.getAttribute('aria-label'))).toEqual([
    '设为默认 ' + high, '保留为手动模型 ' + high, '确认已下线 ' + high, '移除选项 ' + high])
  expect([...row.querySelectorAll('input, button')][0].getAttribute('aria-label')).toBe('启用选项 ' + high)
  const manual = byLabel('启用选项 kept-by-hand').closest('.catalog-choice')!
  expect(manual.querySelector('.catalog-status')?.textContent).toBe('目录未列出 · 手动保留')
  expect([...manual.querySelectorAll('.catalog-actions button')].map(b => b.textContent)).toEqual(['确认已下线','移除'])
})

it('模型设置总览展示独立连接卡片、语义状态胶囊与可清空搜索栏，并支持点击模型直达配置', async () => {
  const c: ModelConnection = {
    id: 'agy', name: 'Antigravity', provider: 'google', protocol: 'antigravity-cli', tierCount: 1,
    models: [
      { id: 'gemini-neon', label: 'Gemini 4 Neon', enabled: true, dispatchable: true, level: 'single' },
      { id: 'gemini-flash', label: 'Gemini Flash', enabled: true, dispatchable: false, level: 'single' },
      { id: 'gemini-idle', label: 'Gemini Idle', enabled: false, dispatchable: false, level: 'single' }
    ]
  }
  await act(async () => root.render(<ConnectionsPanel modelsOnly connections={[c]} jobs={[]} strategies={[]} changed={async () => {}}/>))

  // Standalone card without outer .connection-directory wrapper
  expect(host.querySelector('.connection-directory')).toBeNull()
  const card = host.querySelector('.model-overview-card')!
  expect(card).not.toBeNull()
  expect([...card.querySelectorAll('.model-overview-stat')].map(el => el.textContent)).toEqual(['启用 2', '自动派单 1'])

  const fold = card.querySelector<HTMLDetailsElement>('.model-overview-fold')!
  expect(fold.open).toBe(false)
  const badges = [...card.querySelectorAll('.model-overview-badge')].map(el => [el.textContent, el.className])
  expect(badges).toEqual([
    ['参与自动派单', 'model-overview-badge dispatch'],
    ['仅手选', 'model-overview-badge manual'],
    ['未启用', 'model-overview-badge off']
  ])

  // Search filters models, opens matching fold, shows clear button, and clear restores & refocuses
  const search = byLabel<HTMLInputElement>('搜索全部模型')
  expect(host.querySelector('[aria-label="清空搜索"]')).toBeNull()
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, 'Flash')
    search.dispatchEvent(new Event('input', { bubbles: true }))
  })
  expect(fold.open).toBe(true)
  expect([...card.querySelectorAll('.model-overview-name')].map(el => el.textContent)).toEqual(['Gemini Flash'])
  const clearBtn = byLabel<HTMLButtonElement>('清空搜索')
  await click(clearBtn)
  expect(search.value).toBe('')
  expect(document.activeElement).toBe(search)
  expect(host.querySelector('[aria-label="清空搜索"]')).toBeNull()
  expect(card.querySelectorAll('.model-overview-row')).toHaveLength(3)

  // Clicking a model row opens the editor pre-filtered to that model
  await click(card.querySelectorAll<HTMLButtonElement>('.model-overview-row')[1])
  expect(host.querySelector('.connection-editor h3')?.textContent).toBe('模型设置 · Antigravity')
  expect(byLabel<HTMLInputElement>('搜索模型').value).toBe('gemini-flash')
})

it('设置页「模型设置」无全局未保存草稿时隐藏底部保存栏，有其他页未保存修改时保留提示栏', async () => {
  const settings: Settings = {
    activeStrategyId: 'balanced',
    maxParallel: 3,
    reviewMode: 'off',
    finalReview: true,
    repos: {}
  }
  const c = initial()
  await act(async () => root.render(
    <SettingsDialog settings={settings} strategies={[]} models={null} connections={[c]} jobs={[]}
      onConnections={async () => {}} repo="" onSave={async () => {}} onStrategies={() => {}} onClose={() => {}}
      initialSection="models"/>
  ))
  expect(host.querySelector('.settings-foot')).toBeNull()

  // Navigate to review, modify a setting so draft becomes dirty, then switch back to models
  await click([...host.querySelectorAll<HTMLButtonElement>('.settings-nav button')].find(b => b.textContent?.includes('验收方式'))!)
  const radios = host.querySelectorAll<HTMLInputElement>('input[name="reviewMode"]')
  await click(radios[1])
  expect(host.querySelector('.settings-foot.dirty')).not.toBeNull()

  await click([...host.querySelectorAll<HTMLButtonElement>('.settings-nav button')].find(b => b.textContent?.includes('模型设置'))!)
  expect(host.querySelector('.settings-foot.dirty')).not.toBeNull()
})
