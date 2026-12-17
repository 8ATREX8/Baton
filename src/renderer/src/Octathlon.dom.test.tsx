// @vitest-environment happy-dom
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import fixture from '../../main/__fixtures__/octathlon-d41b2897.json'
import { parseOctathlon } from '../../main/octathlon'
import { capabilities, capabilityGroups, capabilityNames } from '../../shared/octathlon'
import type { BatonApi, ModelConnection } from '../../shared/types'
import CapabilitiesPanel from './CapabilitiesPanel'
import ConnectionsPanel from './ConnectionsPanel'

const snapshot = parseOctathlon(fixture.data,fixture.sha)
const option = { id:'gpt-6.2-astra@xhigh', label:'可编辑名称', reasoning:{model:'gpt-6.2-astra',effort:'xhigh'}, enabled:true, level:'high' as const }
const connection: ModelConnection = { id:'c1',name:'我的 Codex',provider:'openai',protocol:'codex-cli',tierCount:3,models:[option] }
const hy4:ModelConnection = {id:'other',name:'另一个连接',provider:'tencent',protocol:'jsonl-cli',tierCount:1,
  models:[{id:'hy4@high',label:'Hy4',reasoning:{model:'hy4',effort:'high'},enabled:true,level:'single'}]}
const models = { other:[{...hy4.models[0],tier:'mid' as const,provider:'tencent'}], c1:[{ ...option,tier:'strong' as const,provider:'openai' }] }
let host: HTMLDivElement, root: Root
let getOctathlon = vi.fn<BatonApi['getOctathlon']>()
beforeEach(() => {
  getOctathlon = vi.fn<BatonApi['getOctathlon']>().mockResolvedValue(snapshot)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true)
  vi.stubGlobal('baton',{ getOctathlon, getArcAgi2:vi.fn().mockRejectedValue(Error('offline')), checkFolder:async()=>({exists:true,git:true}) })
  host = document.body.appendChild(document.createElement('div')); root=createRoot(host)
})
afterEach(async()=>{
  await act(async()=>root.unmount()); host.remove(); localStorage.clear()
  vi.restoreAllMocks(); vi.unstubAllGlobals()
})
const render=(node:ReactNode)=>act(async()=>root.render(node))
const button=(name:string)=>[...host.querySelectorAll('button')].find(b=>b.textContent?.includes(name))!
const click=(el:HTMLElement)=>act(async()=>el.click())
const connections=()=> <ConnectionsPanel connections={[connection]} strategies={[]} jobs={[]} changed={vi.fn()}/>
it('shows grouped official scores, provisional status and the reported zero reason in the capability panel',async()=>{
  const row=snapshot.rows.find(r=>r.agent==='Codex')!
  getOctathlon.mockResolvedValue({...snapshot,offline:true,rows:[{...row,provisional:true,provisionalCategories:['reason'],
    zeroReasons:['测试任务暂计零分']}]})
  await render(<CapabilitiesPanel models={models} connections={[connection]}/>)
  await click(host.querySelector('.score-family-toggle')!)
  expect(host.querySelectorAll('details.oct-group')).toHaveLength(4)
  for(const g of capabilityGroups)expect(host.textContent).toContain(g.label)
  for(const c of capabilities)expect(host.textContent).toContain(capabilityNames[c])
  for(const message of ['综合 84.0 分','当前连接支持','¥2.92','¥38.00','13/13','暂定','测试任务暂计零分','离线','请模型解读'])expect(host.textContent).toContain(message)
})

it('offers opted-out analysts for explicit score interpretation within the saved connection scope',async()=>{
  const interpret = vi.fn<BatonApi['interpretCapabilityScores']>().mockResolvedValue({text:'已解读'})
  Object.assign(window.baton,{interpretCapabilityScores:interpret})
  const c1={...connection,models:connection.models.map(m=>({...m,dispatchable:false}))}
  await render(<CapabilitiesPanel models={{...models,c1:models.c1.map(m=>({...m,dispatchable:false}))}}
    connections={[c1,hy4]} manualAnalystConnection={c1.id}/>)
  await click(host.querySelector('.score-family-toggle')!)
  const pick=host.querySelector<HTMLSelectElement>('.capability-analyst select')!
  expect(pick.options).toHaveLength(2)
  expect(pick.options[1].value).toContain(c1.id)
  await act(async()=>{
    pick.value=pick.options[1].value
    pick.dispatchEvent(new Event('change',{bubbles:true}))
  })
  await click(button('请模型解读'))
  const ref={agent:c1.id,model:option.id}
  expect(interpret).toHaveBeenCalledWith(ref,ref)
  expect(host.textContent).toContain('已解读')
})

const loadError = 'GitHub gh-pages (HTTP 429) · 官网数据 decathlon/data/scores.json (HTTP 404)'
const cachedNotice = '当前继续使用本地缓存快照（' + snapshot.publishedAt + '）。'
it('explains a public leaderboard refresh failure and keeps the cached capability scores',async()=>{
  await render(<CapabilitiesPanel models={models} connections={[connection]}/>)
  await click(host.querySelector('.score-family-toggle')!)
  const refresh = () => click(button('刷新公开成绩'))
  getOctathlon.mockResolvedValueOnce({...snapshot,offline:true,error:loadError})
  await refresh()
  expect(getOctathlon).toHaveBeenLastCalledWith(true,[])
  const notice = [...host.querySelectorAll('[role="status"]')].find(p => p.textContent?.includes('拉取 Octathlon'))?.textContent
  expect(notice).toContain('拉取 Octathlon 公开评测榜单失败')
  expect(notice).toContain('模型连接独立运行，正常对话与派单可继续使用')
  expect(notice).toContain(cachedNotice)
  expect(notice).toContain(loadError)
  expect(host.textContent).toContain('84.0 分')
  await refresh()
  expect(host.textContent).not.toContain(cachedNotice)
  expect(host.textContent).toContain('84.0 分')
})

it('keeps Octathlon in capability settings and no longer shows manually configured tiers',async()=>{
  await render(connections())
  await click(host.querySelector('button[aria-label="编辑 我的 Codex 连接"]')!)
  expect(host.textContent).not.toContain('设置派单档位')
  expect(host.querySelector('.tier-advice')).toBeNull()
  expect(getOctathlon).not.toHaveBeenCalled()
  expect(host.textContent).toContain('此连接并发上限')
})
