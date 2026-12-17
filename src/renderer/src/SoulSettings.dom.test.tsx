// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { DEFAULT_DISPATCH_SOUL } from '../../shared/dispatchSoul'
import type { ModelConnection, Settings } from '../../shared/types'
import ConnectionModelList from './ConnectionModelList'
import SettingsDialog from './SettingsDialog'

it('edits a handbook, selects an eligible captain and restores the factory text without saving early', async () => {
  const host = document.createElement('div')
  const root = createRoot(host)
  const saved = vi.fn(async (_: Settings) => {})
  const model = {id:'x',label:'Worker',provider:'openai',protocol:'codex-cli',tier:'strong',note:'高并发'} as const
  const settings = {repos:{},customStrategies:[],reviewMode:'cross',dispatchSoul:'原手册'} as unknown as Settings
  try {
    await act(async () => root.render(<SettingsDialog
      settings={settings} strategies={[]} connections={[]} jobs={[]} repo="" onSave={saved}
      onConnections={vi.fn()} onStrategies={vi.fn()} onClose={vi.fn()}
      models={{c:[model,{...model,id:'manual',label:'仅手选',dispatchable:false}]}}/>))
    expect(host.querySelector('.soul-member')?.textContent).toContain('高并发')
    expect(host.textContent).not.toContain('仅手选')
    const select = host.querySelector<HTMLSelectElement>('[aria-label="SOUL 队长"]')!
    const editor = host.querySelector<HTMLTextAreaElement>('#dispatch-soul')!
    expect(editor.value).toBe('原手册')
    await act(async () => host.querySelector<HTMLButtonElement>('.soul-header button')!.click())
    expect(editor.value).toBe(DEFAULT_DISPATCH_SOUL)
    await act(async () => {
      select.value = JSON.stringify({agent:'c',model:'x'})
      select.dispatchEvent(new Event('change',{bubbles:true}))
    })
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')!.set!.call(editor,'检查交互边界')
      editor.dispatchEvent(new Event('input',{bubbles:true}))
    })
    expect(saved).not.toHaveBeenCalled()
    const search = host.querySelector<HTMLInputElement>('[aria-label="搜索设置"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, '宿主')
      search.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(host.querySelector('.settings-categories')?.textContent).toContain('当前项目')
    expect(host.querySelector('.settings-categories')?.textContent).not.toContain('派单手册')
    const enter = (isComposing: boolean) => act(async () => {
      search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, isComposing }))
    })
    await enter(true)
    expect(host.querySelector('.settings-head h1')?.textContent).toContain('派单手册')
    await enter(false)
    expect(host.querySelector('.settings-head h1')?.textContent).toBe('当前项目')
    expect(search.value).toBe('')
    expect(saved).not.toHaveBeenCalled()
    await act(async () => host.querySelector<HTMLButtonElement>('.settings-foot .primary')!.click())
    expect(saved).toHaveBeenCalledWith(expect.objectContaining({
      captainRef:{agent:'c',model:'x'},dispatchSoul:'检查交互边界',reviewMode:'cross'
    }))
  } finally { await act(async () => root.unmount()) }
})

it('edits just the selected single-line specialty without enabling a disabled model', async () => {
  const host = document.createElement('div')
  const root = createRoot(host)
  const change = vi.fn()
  const connection: ModelConnection = {id:'c',name:'local',protocol:'codex-cli',provider:'openai',tierCount:1,
    models:[{id:'one',label:'One',enabled:false,level:'single'}]}
  try {
    await act(async () => root.render(<ConnectionModelList connection={connection} query="" newIds={new Set()} onChange={change}/>))
    const field = host.querySelector<HTMLInputElement>('[aria-label="特长备注 one"]')!
    expect(field.maxLength).toBe(120)
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(field,'排查资源泄漏')
      field.dispatchEvent(new Event('input',{bubbles:true}))
    })
    expect(change.mock.calls[0][0].models[0]).toMatchObject({note:'排查资源泄漏',enabled:false})
  } finally { await act(async () => root.unmount()) }
})

it('shows only the saved connection until explicitly released, even within one provider',async()=>{
  const host=document.createElement('div')
  const root=createRoot(host)
  const saved=vi.fn(async (_:Settings)=>{})
  const option={id:'x',label:'原连接模型',provider:'openai',protocol:'codex-cli',tier:'strong'} as const
  const settings={repos:{},customStrategies:[],reviewMode:'cross',activeStrategyId:'connection-a'} as unknown as Settings
  try {
    await act(async()=>root.render(<SettingsDialog settings={settings} strategies={[]} connections={[]} jobs={[]} repo=""
      onSave={saved} onConnections={vi.fn()} onStrategies={vi.fn()} onClose={vi.fn()}
      models={{a:[option], b:[{...option,label:'另一连接模型'}]}}/>))
    expect(host.textContent).toContain('仅使用连接')
    expect(host.textContent).not.toContain('另一连接模型')
    expect(host.querySelectorAll('.soul-member')).toHaveLength(1)
    const release=Array.from(host.querySelectorAll('button')).find(b=>b.textContent==='解除连接限制')!
    await act(async()=>release.click())
    expect(host.querySelectorAll('.soul-member')).toHaveLength(2)
    expect(saved).not.toHaveBeenCalled()
    await act(async()=>host.querySelector<HTMLButtonElement>('.settings-foot .primary')!.click())
    expect(saved).toHaveBeenCalledWith(expect.objectContaining({activeStrategyId:'provider-first',providerOnly:false}))
  } finally { await act(async()=>root.unmount()) }
})
