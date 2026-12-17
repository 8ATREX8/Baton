// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { buildStats } from '../../main/core/stats'
import StatsView from './StatsView'

it('shows local acceptance evidence and subscription costs through the ordinary statistics tab',async()=>{
  const stats=buildStats([],{},Date.now())
  stats.routing=[{dimension:'inspect',band:'easy',ref:{agent:'codex',model:'test'},samples:5,passed:4,retried:1,first:{n:5,pass:4},
    p95Ms:120000,billing:'subscription',excluded:{quota:1,environment:2,'merge-conflict':3,unknown:0}}]
  const legacy = JSON.parse('{"dimension":"writing_and_instruction_following"}')
  stats.routing.push({ ...stats.routing[0], ...legacy })
  vi.stubGlobal('baton',{getStats:async()=>stats})
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true)
  const host=document.body.appendChild(document.createElement('div')), root=createRoot(host)
  try {
    await act(async()=>root.render(<StatsView jobs={[]} repo="" models={null}/>))
    await act(async()=>Array.from(host.querySelectorAll('button')).find(b=>b.textContent==='自动派单')!.click())
    const row=host.querySelector('tbody tr')!.textContent
    for (const value of ['80%（4/5）','20%（1/5）','2.0 分钟','订阅','1 / 2 / 3 / 0']) expect(row).toContain(value)
    expect(row).not.toContain('$0')
    const oldRow=host.querySelectorAll('tbody tr')[1].textContent
    expect(oldRow).toContain('写作')
    expect(oldRow).not.toContain('undefined')
  } finally {await act(async()=>root.unmount());host.remove();vi.unstubAllGlobals()}
})

it('按档显示首次通过的区间和十次首派门槛，点将不使用旧权重',async()=>{
  const stats=buildStats([],{},Date.now())
  stats.totals.jobs=1
  for (const n of [0,9,10]) stats.byBandModel.push({band:'easy',ref:{agent:'codex',model:'m'+n},
    firstPass:{n,pass:n},attemptPass:{n:n+50,pass:n+50}})
  vi.stubGlobal('baton',{getStats:async()=>stats})
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true)
  const host=document.body.appendChild(document.createElement('div')), root=createRoot(host)
  try {
    await act(async()=>root.render(<StatsView jobs={[]} repo="" models={null}/>))
    const cells=Array.from(host.querySelectorAll('.heat'),cell=>cell.textContent)
    expect(cells[0]).toContain('首次尝试 0 次')
    expect(cells[0]).not.toContain('保守区间')
    expect(cells[1]).toContain('首次通过 100%（9/9）')
    expect(cells[1]).toContain('90% 保守区间 64.7%–100.0%')
    expect(cells[1]).toContain('样本不足 · 首派统计建议至少积累 10 次')
    expect(cells[2]).toContain('90% 保守区间')
    expect(cells[2]).not.toContain('样本不足')
    await act(async()=>Array.from(host.querySelectorAll('button')).find(b=>b.textContent==='自动派单')!.click())
    expect(host.textContent).not.toContain('满 5 次后自动计入在线派单权重')
    expect(host.textContent).toContain('队长按手册与名册点名')
    expect(host.textContent).toContain('首次尝试至少 10 次')
  } finally {await act(async()=>root.unmount());host.remove();vi.unstubAllGlobals()}
})
