// @vitest-environment happy-dom
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import fixture from '../../main/__fixtures__/arc-agi-2-v2.json'
import octathlonFixture from '../../main/__fixtures__/octathlon-d41b2897.json'
import { parseArcAgi2 } from '../../main/arcAgi2'
import { parseOctathlon } from '../../main/octathlon'
import { ARC_AGI_2_SOURCE, type ArcAgi2Snapshot, type ArcAgi2Row } from '../../shared/arcAgi2'
import type { BatonApi, ModelConnection } from '../../shared/types'
import ArcAgi2Chart from './ArcAgi2Chart'
import Composer from './Composer'
import ConnectionsPanel from './ConnectionsPanel'
import CapabilitiesPanel from './CapabilitiesPanel'

const snapshot: ArcAgi2Snapshot = { source: ARC_AGI_2_SOURCE, ...parseArcAgi2(fixture),
  fetchedAt: '2026-11-26T16:00:00.000Z', fromCache: false, status: 'ready' }
const option = { id: 'gpt-6.2-sol@xhigh', label: '我的模型', reasoning: { model: 'gpt-6.2-sol', effort: 'xhigh' }, enabled: true, level: 'high' as const }
const connection: ModelConnection = { id: 'c1', name: '我的 Codex', provider: 'openai', protocol: 'codex-cli', tierCount: 3, models: [option] }
const selection = { ...option, provider: 'openai', connection: 'c1' }
const models = { c1: [{ ...option, tier: 'strong' as const, provider: 'openai' }] }
let host: HTMLDivElement, root: Root
let getArcAgi2: ReturnType<typeof vi.fn<BatonApi['getArcAgi2']>>
let getOctathlon: ReturnType<typeof vi.fn<BatonApi['getOctathlon']>>
let openArcAgi2: ReturnType<typeof vi.fn<BatonApi['openArcAgi2']>>
beforeEach(() => {
  getArcAgi2 = vi.fn<BatonApi['getArcAgi2']>().mockResolvedValue(snapshot)
  getOctathlon = vi.fn<BatonApi['getOctathlon']>().mockResolvedValue(parseOctathlon(octathlonFixture.data, octathlonFixture.sha))
  openArcAgi2 = vi.fn<BatonApi['openArcAgi2']>().mockResolvedValue(undefined)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('baton', { getArcAgi2, getOctathlon, openArcAgi2, checkFolder: async () => ({ exists: true, git: true }) })
  host = document.body.appendChild(document.createElement('div')); root = createRoot(host)
})
afterEach(async () => {
  await act(async () => root.unmount()); host.remove(); localStorage.clear()
  vi.restoreAllMocks(); vi.unstubAllGlobals()
})
const render = (node: ReactNode) => act(async () => root.render(node))
const click = (el: Element) => act(async () => (el as HTMLElement).click())
const button = (name: string, scope: ParentNode = host) => [...scope.querySelectorAll('button')].find(b => b.textContent?.includes(name))!
const dots = (scope: ParentNode = host) => [...scope.querySelectorAll<SVGGElement>('.oct-dot')]
const chart = () => <ArcAgi2Chart selections={[selection]}/>
const openConnectionsChart = async () => {
  const details = host.querySelector<HTMLDetailsElement>('.connections-chart')!
  await act(async () => { details.open = true; details.dispatchEvent(new Event('toggle', { bubbles: true })) })
}

it.each(['首页', '连接设置', '连接编辑', '能力与费效'])('opens an ARC-only preview from the normal %s entry', async entry => {
  if (entry === '首页') {
    localStorage.setItem('baton.mode', 'manual')
    await render(<Composer models={models} connections={[connection]} strategies={[]} settings={null} repo=""
      onPickRepo={vi.fn()} onCreatedProject={vi.fn()} onStarted={vi.fn()} onOpenSettings={vi.fn()}/>)
    await click(host.querySelector('.picker-trigger')!)
    await click(button('查看模型成本对比'))
  } else if (entry === '能力与费效') {
    await render(<CapabilitiesPanel models={models} connections={[connection]}/>)
    expect(host.textContent).toContain('Octathlon 能力参考')
  } else {
    await render(<ConnectionsPanel modelsOnly connections={[connection]} strategies={[]} jobs={[]} changed={vi.fn()}/>)
    if (entry === '连接编辑') await click(button('配置模型'))
    else await openConnectionsChart()
  }
  const preview = host.querySelector('.arc-card')!
  expect(getArcAgi2).toHaveBeenCalledWith(false, [])
  expect(preview.textContent).toContain('ARC-AGI-2（Semi-Private）')
  expect(preview.textContent).toContain('$/task')
  expect(preview.textContent).toContain('85.8%')
  expect(preview.textContent).toContain('自动派单仍使用 Octathlon')
  expect(preview.textContent).not.toMatch(/整套|计费覆盖|综合总分|得分维度|ARC-AGI-[13]/)
  expect(preview.querySelector('select')).toBeNull()
  expect(dots(preview)).toHaveLength(2)
  expect(preview.querySelectorAll('.arc-selected')).toHaveLength(1)
  expect(preview.querySelectorAll('.oct-frontier')).toHaveLength(1)
  const source = preview.querySelector<HTMLAnchorElement>('a')!
  expect(source.href).toBe(ARC_AGI_2_SOURCE.url)
  expect(source.textContent).toContain('ARC Prize')
  await click(source)
  expect(openArcAgi2).toHaveBeenCalledOnce()
  if (entry !== '连接编辑' && entry !== '能力与费效') expect(getOctathlon).not.toHaveBeenCalled()
})

it.each(['首页', '连接设置'])('uses an exact published effort via the %s chart action', async entry => {
  const other: ModelConnection = { ...connection, id: 'other', name: '另一个连接', provider: 'local', protocol: 'jsonl-cli',
    models: [{ id: 'local', label: 'Local', level: 'single', enabled: true }] }
  if (entry === '首页') {
    localStorage.setItem('baton.mode', 'manual'); localStorage.setItem('baton.agent', 'other')
    await render(<Composer models={{ ...models, other: [{ ...other.models[0], tier: 'mid', provider: 'local' }] }}
      connections={[other, connection]} strategies={[]} settings={null} repo=""
      onPickRepo={vi.fn()} onCreatedProject={vi.fn()} onStarted={vi.fn()} onOpenSettings={vi.fn()}/>)
    await click(host.querySelector('.picker-trigger')!); await click(button('查看模型成本对比'))
  } else {
    await render(<ConnectionsPanel modelsOnly connections={[connection]} strategies={[]} jobs={[]} changed={vi.fn()}/>)
    await openConnectionsChart()
  }
  const dot = dots().find(p => p.getAttribute('aria-label')?.includes('XHigh'))!
  expect(dot.getAttribute('aria-label')).toContain('$0.174216 / task，得分 85.8%')
  expect(dot.classList.contains(entry === '首页' ? 'arc-available' : 'arc-selected')).toBe(true)
  await act(async () => dot.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
  const dialog = host.querySelector<HTMLDialogElement>('dialog.oct-dialog')!
  expect(dialog.open).toBe(true)
  expect(dialog.querySelector('.oct-inspect')?.textContent).toContain('85.8%')
  const zoom = dialog.querySelector<HTMLButtonElement>('[aria-label="放大一级"]')!
  for (let i = 0; i < 4; i++) await click(zoom)
  expect(zoom.disabled).toBe(true)
  expect(dialog.querySelector('.oct-zoom')?.textContent).toContain('300%')
  const action = dialog.querySelector('.oct-choice button')!
  expect(action.textContent).toContain(entry === '首页' ? '本次使用' : '中配置')
  await click(action)
  if (entry === '连接设置') expect(host.textContent).toContain('模型设置 ·')
  else {
    expect(dialog.open).toBe(false)
    expect(host.querySelector('.picker-trigger')?.textContent).toContain('我的模型')
    expect(host.querySelector('.arc-selected')?.getAttribute('aria-label')).toContain('XHigh')
  }
})

it('shows hover and keyboard details, filters exact selected efforts and selects table rows', async () => {
  const choose = vi.fn()
  const choice = { ...selection, connectionName: connection.name, selected: true }
  await render(<ArcAgi2Chart selections={[choice]} action={{ mode: 'manual', choices: [choice], choose }}/>)
  const xhigh = dots().find(p => p.classList.contains('arc-selected'))!
  const max = dots().find(p => !p.classList.contains('arc-selected'))!
  const x = Number(xhigh.querySelector('circle')!.getAttribute('cx'))
  expect(Number(max.querySelector('circle')!.getAttribute('cx'))).toBeGreaterThan(x)
  await act(async () => xhigh.dispatchEvent(new Event('pointerover', { bubbles: true })))
  expect(host.querySelector('[role="tooltip"]')?.textContent).toContain('$0.174216 / task · 85.8%')
  await act(async () => xhigh.dispatchEvent(new Event('pointerout', { bubbles: true })))
  expect(host.querySelector('[role="tooltip"]')).toBeNull()
  await act(async () => xhigh.focus())
  expect(host.querySelector('[role="tooltip"]')?.textContent).toContain('已选推理档')
  await click(host.querySelector('input[type="checkbox"]')!)
  expect(dots()).toHaveLength(1)
  expect(Number(dots()[0].querySelector('circle')!.getAttribute('cx'))).toBeGreaterThan(0)
  await click(host.querySelector('input[type="checkbox"]')!)
  await click(button('GPT-6.2 Sol (Max)'))
  const dialog = host.querySelector<HTMLDialogElement>('dialog')!
  expect(dialog.open).toBe(true)
  expect(dialog.querySelector('.oct-inspect')?.textContent).toContain('Max')
  expect(dialog.querySelector('.oct-choice')).toBeNull()
  expect(dialog.textContent).toContain('没有与这项直测精确对应的可用推理档')
  await click(button('GPT-6.2 Sol (XHigh)', dialog))
  expect(dialog.querySelector('.oct-row-picked')?.textContent).toContain('XHigh')
  expect(dialog.querySelector('.oct-choice')).not.toBeNull()
  await click(dialog.querySelector('[aria-label="关闭大图"]')!)
  expect(dialog.open).toBe(false)
  expect(document.activeElement).toBe(button('放大图表'))
  expect(choose).not.toHaveBeenCalled()
})

it('renders loading, cached times, refreshing, stale fallback and recovery without discarding points', async () => {
  let resolve!: (value: ArcAgi2Snapshot) => void
  getArcAgi2.mockReturnValueOnce(new Promise(r => { resolve = r }))
  await render(chart())
  expect(host.querySelector('.arc-card')?.getAttribute('aria-busy')).toBe('true')
  expect(button('读取中').disabled).toBe(true)
  expect(host.textContent).toContain('正在读取 ARC-AGI-2')
  await act(async () => resolve({ ...snapshot, fromCache: true }))
  expect(host.textContent).toContain('缓存时间 ' + snapshot.fetchedAt)
  expect(host.textContent).toContain('榜单更新 ' + snapshot.updatedAt)
  expect(dots()).toHaveLength(2)
  getArcAgi2.mockReturnValueOnce(new Promise(r => { resolve = r }))
  await click(button('刷新数据'))
  expect(getArcAgi2).toHaveBeenLastCalledWith(true, [])
  expect(button('读取中').disabled).toBe(true)
  expect(dots()).toHaveLength(2)
  await act(async () => resolve({ ...snapshot, fromCache: true, status: 'stale', error: { code: 'network', message: 'offline fixture' } }))
  expect(host.textContent).toContain('继续显示上次成功获取的缓存数据')
  expect(host.textContent).toContain('offline fixture')
  expect(dots()).toHaveLength(2)
  getArcAgi2.mockResolvedValueOnce({ ...snapshot, rows: snapshot.rows.map(p => ({ ...p, score: 90 })) })
  await click(button('刷新数据'))
  expect(host.textContent).not.toContain('offline fixture')
  expect(host.textContent).toContain('90.0%')
  expect(host.textContent).toContain('获取时间 ' + snapshot.fetchedAt)
})

it.each(['network', 'http', 'timeout', 'parse', 'cache'] as const)('shows a first-load %s failure without claiming cached data', async code => {
  getArcAgi2.mockResolvedValueOnce({ ...snapshot, fetchedAt: null, updatedAt: null, rows: [], status: 'error', error: { code, message: code + ' fixture' } })
  await render(chart())
  expect(host.textContent).toContain('暂无可用的本地缓存')
  expect(host.textContent).toContain(code + ' fixture')
  expect(host.textContent).toContain('正常对话与自动派单可继续使用')
  expect(host.textContent).not.toContain('继续显示上次成功获取')
  expect(button('刷新数据').disabled).toBe(false)
  expect(dots()).toHaveLength(0)
})

it('handles rejected IPC calls on first load and refresh, then recovers through the expanded refresh control', async () => {
  getArcAgi2.mockRejectedValueOnce(Error('IPC unavailable'))
  await render(chart())
  expect(host.textContent).toContain('IPC unavailable')
  expect(host.textContent).toContain('暂无可用的本地缓存')
  await click(button('刷新数据'))
  getArcAgi2.mockRejectedValueOnce(Error('IPC refresh unavailable'))
  await click(button('刷新数据'))
  expect(host.textContent).toContain('继续显示上次成功获取的缓存数据')
  expect(dots()).toHaveLength(2)
  await click(button('放大图表'))
  const dialog = host.querySelector<HTMLDialogElement>('dialog')!
  await click(button('刷新数据', dialog))
  expect(dialog.textContent).not.toContain('IPC refresh unavailable')
  expect(getArcAgi2).toHaveBeenLastCalledWith(true, [])
})

it('distinguishes a successful download with a cache write failure from an offline fetch', async () => {
  getArcAgi2.mockResolvedValueOnce({ ...snapshot, error: { code: 'cache', message: 'disk fixture' } })
  await render(chart())
  expect(host.textContent).toContain('榜单已更新，但本地缓存写入失败')
  expect(host.textContent).toContain('disk fixture')
  expect(host.textContent).toContain('获取时间 ' + snapshot.fetchedAt)
  expect(host.textContent).not.toContain('拉取 ARC-AGI-2 榜单失败')
  expect(dots()).toHaveLength(2)
})

it('keeps missing values in the table and plots real zero scores and zero cost separately from positive costs', async () => {
  const rows: ArcAgi2Row[] = [
    { ...snapshot.rows[0], id: 'free', model: 'free', label: '免费', costPerTaskUsd: 0, score: 0 },
    { ...snapshot.rows[0], id: 'absent', model: 'absent', label: '缺费', costPerTaskUsd: null },
    { ...snapshot.rows[0], id: 'unscored', model: 'unscored', label: '缺分', score: null },
    { ...snapshot.rows[0], id: 'paid', model: 'paid', label: '付费', costPerTaskUsd: 0.0000123, score: 100 }
  ]
  getArcAgi2.mockResolvedValueOnce({ ...snapshot, rows })
  await render(<ArcAgi2Chart selections={rows.map(r => ({ id: r.model, provider: r.provider, reasoning: { model: r.model, effort: r.effort! } }))}/>)
  expect(dots()).toHaveLength(2)
  expect(dots()[0].getAttribute('aria-label')).toContain('$0.00 / task，得分 0.0%')
  expect(dots()[1].getAttribute('aria-label')).toContain('$0.0000123 / task，得分 100.0%')
  expect(Number(dots()[0].querySelector('circle')!.getAttribute('cx'))).toBeLessThan(Number(dots()[1].querySelector('circle')!.getAttribute('cx')))
  expect(Number(dots()[0].querySelector('circle')!.getAttribute('cy'))).toBeGreaterThan(Number(dots()[1].querySelector('circle')!.getAttribute('cy')))
  expect(host.querySelectorAll('tbody tr')).toHaveLength(4)
  expect(host.textContent).toContain('未报告费用')
  expect(host.textContent).toContain('未报告得分')
})

it.each(['empty', 'unmatched', 'unpriced', 'unselected'])('explains the %s state without inventing a score', async state => {
  getArcAgi2.mockResolvedValueOnce({ ...snapshot, rows: state === 'empty' ? [] : state === 'unpriced' ? snapshot.rows.map(p => ({ ...p, costPerTaskUsd: null })) : snapshot.rows })
  await render(<ArcAgi2Chart selections={state === 'unselected' ? [] : [{ ...selection, id: state === 'unmatched' ? 'unknown' : selection.id,
    reasoning: state === 'unmatched' ? { model: 'unknown', effort: 'max' } : selection.reasoning }]}/> )
  expect(dots()).toHaveLength(0)
  expect(host.textContent).toContain(({ empty: '暂无可展示', unmatched: '所选模型暂无', unpriced: '缺少可绘图', unselected: '选择模型后即可对比' })[state])
})

it('marks missing efforts as family references and never enables a substitute action', async () => {
  const choice = { ...selection, reasoning: { model: 'gpt-6.2-sol', effort: 'high' }, connectionName: 'Codex', selected: true }
  await render(<ArcAgi2Chart selections={[choice]} action={{ mode: 'manual', choices: [choice], choose: vi.fn() }}/>)
  expect(host.textContent).toContain('无对应推理档成绩')
  expect(host.querySelector('.arc-selected')).toBeNull()
  await click(button('GPT-6.2 Sol (Max)'))
  expect(host.querySelector('dialog .oct-choice')).toBeNull()
  await click(host.querySelector('dialog [aria-label="关闭大图"]')!)
  await click(host.querySelector('input[type="checkbox"]')!)
  expect(host.textContent).toContain('所选推理档暂无精确匹配')
  expect(dots()).toHaveLength(0)
})

it('does not highlight or activate an ambiguous exact effort', async () => {
  getArcAgi2.mockResolvedValueOnce({ ...snapshot, rows: [...snapshot.rows, { ...snapshot.rows[1], id: 'duplicate-xhigh' }] })
  const choice = { ...selection, connectionName: 'Codex', selected: true }
  await render(<ArcAgi2Chart selections={[choice]} action={{ mode: 'manual', choices: [choice], choose: vi.fn() }}/>)
  expect(host.textContent).toContain('同模型同推理档存在多条评测')
  expect(host.querySelector('.arc-selected')).toBeNull()
  expect(host.querySelector('.arc-available')).toBeNull()
  await click(button('GPT-6.2 Sol (XHigh)'))
  expect(host.querySelector('dialog .oct-choice')).toBeNull()
})

it('uses current native alias versions from the preview API at the connection entry', async () => {
  const stale = 'claude-sonnet-4-5', current = 'claude-sonnet-4-6'
  const model = { ...option, id: 'sonnet@high', reasoning: { model: 'sonnet', effort: 'high' }, benchmarkModel: stale }
  const claude: ModelConnection = { ...connection, id: 'native-claude', name: 'Claude', provider: 'anthropic', protocol: 'claude-cli', models: [model] }
  getArcAgi2.mockImplementation(async (_refresh, ids) => ({ ...snapshot, rows: [stale, current].map((model, i) => ({
    ...snapshot.rows[0], id: model, model, label: i ? '当前版本' : '旧版本', provider: 'Anthropic', effort: 'high' })),
    versions: ids?.includes(claude.id) ? { [claude.id]: { sonnet: current } } : {} }))
  await render(<ConnectionsPanel modelsOnly connections={[claude]} strategies={[]} jobs={[]} changed={vi.fn()}/>)
  await openConnectionsChart()
  expect(getArcAgi2).toHaveBeenCalledWith(false, [claude.id])
  expect(host.querySelector('.oct-data')?.textContent).toContain('当前版本')
  expect(host.querySelector('.oct-data')?.textContent).not.toContain('旧版本')
})

it('updates selected highlights from props without refetching the leaderboard', async () => {
  await render(chart())
  expect(host.querySelector('.arc-selected')?.getAttribute('aria-label')).toContain('XHigh')
  await render(<ArcAgi2Chart selections={[{ ...selection, reasoning: { model: 'gpt-6.2-sol', effort: 'max' } }]}/>)
  expect(host.querySelector('.arc-selected')?.getAttribute('aria-label')).toContain('Max')
  expect(getArcAgi2).toHaveBeenCalledOnce()
})

it('folds the models without an exact score under one closed line, grouped by reason', async () => {
  const family = { ...selection, id: 'gpt-6.2-sol@high', reasoning: { model: 'gpt-6.2-sol', effort: 'high' } }
  const unknown = (id: string) => ({ ...selection, id, reasoning: { model: id, effort: 'low' } })
  await render(<ArcAgi2Chart selections={[family, unknown('mystery-1'), unknown('mystery-2')]}/>)
  const notes = host.querySelector<HTMLDetailsElement>('details.arc-notes')!
  expect(notes.open).toBe(false)
  expect(notes.querySelector('summary')!.textContent).toBe('3 个已选模型没有对应推理档的公开成绩')
  const groups = [...notes.querySelectorAll('.arc-note-group')]
  expect(groups.map(g => g.querySelector('p')!.textContent)).toEqual(['无对应推理档成绩，仅展示该模型已公布的档位（1）', '未找到同厂商、同版本模型（2）'])
  expect([...groups[1].querySelectorAll('code')].map(c => c.textContent)).toEqual(['mystery-1', 'mystery-2'])
  expect(notes.textContent).toContain('不代表所选推理档的成绩')
  // Every selection has an exact score: nothing to fold.
  await render(<ArcAgi2Chart selections={[selection]}/>)
  expect(host.querySelector('details.arc-notes')).toBeNull()
})

it('draws the configuration in use with a soft halo, usable efforts hollow and references faded, ringing only the picked point', async () => {
  const xhigh = { ...selection, connectionName: 'Codex', selected: true }
  const max = { ...selection, id: 'gpt-6.2-sol@max', reasoning: { model: 'gpt-6.2-sol', effort: 'max' }, connectionName: 'Codex', selected: false }
  await render(<ArcAgi2Chart selections={[xhigh]} action={{ mode: 'manual', choices: [xhigh, max], choose: vi.fn() }}/>)
  const preview = host.querySelector('.arc-card')!
  const chosen = preview.querySelector('.oct-dot.arc-selected')!
  const usable = preview.querySelector('.oct-dot.arc-available')!
  // No hard rings in the preview: a halo marks the configuration in use.
  expect(preview.querySelector('.oct-ring')).toBeNull()
  expect(chosen.querySelector('.arc-halo')).not.toBeNull()
  expect(usable.querySelector('.arc-halo')).toBeNull()
  const hollow = usable.querySelector<SVGCircleElement>('.oct-mark')!
  expect(hollow.getAttribute('fill')).toBe('var(--surface)')
  expect(hollow.style.stroke).not.toBe('')
  expect(Number(chosen.querySelector('.oct-mark')!.getAttribute('r'))).toBeGreaterThan(Number(hollow.getAttribute('r')))
  // The line between one model's efforts takes the provider's colour.
  expect(preview.querySelector<SVGPolylineElement>('.oct-frontier')!.style.stroke).not.toBe('')
  expect(preview.querySelector('.oct-label.chosen')).not.toBeNull()
  // In the large chart, the picked point alone gets a ring.
  await click(button('放大图表'))
  await act(async () => { host.querySelector('dialog .oct-dot.arc-available')!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  const rings = host.querySelectorAll('dialog .oct-ring')
  expect(rings).toHaveLength(1)
  expect(rings[0].closest('.oct-dot')!.classList.contains('arc-available')).toBe(true)
})
