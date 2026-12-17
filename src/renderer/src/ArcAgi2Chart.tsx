import { msg } from '../../shared/locale'
import { useEffect, useMemo, useRef, useState } from 'react'
import { ARC_AGI_2_SOURCE, selectArcAgi2Points, type ArcAgi2Snapshot, type ArcAgi2Row, type ArcAgi2Choice, type ArcAgi2Selection } from '../../shared/arcAgi2'
import { isClaudeAlias } from '../../shared/modelMatch'
import { Icon } from './icons'
import { cleanError } from './ui'
import './octathlon.css'

const usd = (n: number | null) => n == null ? msg('未报告费用') : '$' + (n === 0 ? '0.00' : Number(n.toPrecision(6)))
const percent = (n: number | null) => n == null ? msg('未报告得分') : n.toFixed(1) + '%'
const pointLabel = (p: ArcAgi2Row) => p.label + ' · ' + (p.effort ?? msg('推理档未注明'))
const pointStatus = (id: string, selected: Set<string>, available: Set<string>) =>
  selected.has(id) ? msg('已选推理档') : available.has(id) ? msg('可用推理档') : msg('同模型参考档（未匹配可用配置）')
interface ChartAction { mode: 'manual' | 'edit'; choices: ArcAgi2Choice[]; choose: (choice: ArcAgi2Choice) => void }

function LoadNotice({ data, error }: { data?: ArcAgi2Snapshot; error: string }) {
  const detail = error || data?.error?.message
  if (!error && data?.status === 'ready' && data.error?.code === 'cache') {
    return <p className="oct-note" role="status">{msg("榜单已更新，但本地缓存写入失败。当前数据仍可查看；下次离线时可能无法恢复。")}<br/>{detail}</p>
  }
  if (!detail && data?.status !== 'stale' && data?.status !== 'error') return null
  return <p className="oct-note" role="status">{msg("拉取 ARC-AGI-2 榜单失败（离线或数据不可用）。")}{data?.fetchedAt ? msg('继续显示上次成功获取的缓存数据。') : msg('暂无可用的本地缓存。')}{msg("正常对话与自动派单可继续使用。")}{detail && <><br/>{detail}</>}
  </p>
}

/**
 * One point: a soft halo behind the configurations in use, a hollow ring for ones that could be used, a small faded
 * dot for reference efforts. The provider's colour carries the identity; nothing is drawn with a heavy outline.
 */
function dotMarks(d: { p: ArcAgi2Row; x: number; y: number }, selected: boolean, available: boolean, hot: boolean, picked: boolean) {
  const c = color(d.p.provider)
  const r = selected ? (hot ? 6.5 : 5.5) : available ? (hot ? 5.5 : 4.5) : (hot ? 5 : 3.5)
  return <>
    <circle cx={d.x} cy={d.y} r="11" fill="transparent"/>
    {selected && <circle className="arc-halo" cx={d.x} cy={d.y} r={hot ? 12.5 : 11} fill={c}/>}
    {picked && <circle className="oct-ring" cx={d.x} cy={d.y} r="14"/>}
    <circle className="oct-mark" cx={d.x} cy={d.y} r={r} fill={available && !selected ? 'var(--surface)' : c}
      style={available && !selected ? { stroke: c } : undefined}/>
  </>
}

const ink: Record<string, string> = {
  OpenAI: '#8563cc', Anthropic: '#cd7357', Google: '#308458', DeepSeek: '#446ad4',
  Alibaba: '#b46e0f', 'Moonshot AI': '#237e9e', xAI: '#627384', Meta: '#2785c4'
}
function color(provider: string) {
  const hue = [...provider].reduce((hash, char) => (hash * 31 + char.charCodeAt(0)) % 360, 0)
  return ink[provider] ?? 'hsl(' + hue + ' 52% 47%)'
}

function ArcAgi2Plot({ points, selectedIds, availableIds, large = false, zoom = 1, picked, inspect }: {
  points: ArcAgi2Row[]; selectedIds: Set<string>; availableIds: Set<string>; large?: boolean; zoom?: number; picked?: string; inspect: (id: string) => void
}) {
  const box = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(600)
  const [active, setActive] = useState('')
  const measure = useMemo(() => {
    const context = document.createElement('canvas').getContext('2d')
    if (context) context.font = '11px ' + getComputedStyle(document.documentElement).fontFamily
    return (label: string) => (context?.measureText(label).width ?? label.length * 6) + 2
  }, [])
  useEffect(() => {
    const node = box.current!
    const observer = new ResizeObserver(() => setWidth(Math.max(200, node.clientWidth)))
    observer.observe(node)
    return () => observer.disconnect()
  }, [])
  const height = large ? Math.round(Math.max(280, Math.min(445, width / zoom * .4)) * zoom) : 234
  const left = 44, right = width - 22, top = 27, bottom = height - 27
  const priced = points.flatMap(p => p.costPerTaskUsd == null ? [] : [{p,cost:p.costPerTaskUsd}])
  const positive = priced.map(row => row.cost).filter(n => n > 0)
  const hasZero = priced.some(row => row.cost === 0)
  const start = left + (hasZero && positive.length ? 42 : 0)
  let lo = positive.length ? Math.floor(Math.log10(Math.min(...positive)) * 2) / 2 : 0
  let hi = positive.length ? Math.ceil(Math.log10(Math.max(...positive)) * 2) / 2 : 1
  if (lo === hi) { lo -= 0.5; hi += 0.5 }
  lo -= 0.09; hi += 0.09
  const x = (n: number) => n === 0 ? left : start + (Math.log10(n) - lo) / (hi - lo) * (right - start)
  const y = (score: number) => bottom - score / 100 * (bottom - top)
  const ticks: number[] = hasZero ? [0] : []
  if (positive.length) {
    for (let exponent = Math.floor(lo); exponent <= Math.ceil(hi); exponent++) {
      for (const factor of [1, 2, 5]) {
        const tick = factor * 10 ** exponent
        if (x(tick) < start || x(tick) > right || (ticks.length && x(tick) - x(ticks[ticks.length - 1]) < 48)) continue
        ticks.push(tick)
      }
    }
  }
  const dots = priced.flatMap(({p,cost}) => p.score == null ? [] : [{ p, x: x(cost), y: y(p.score), score:p.score }])
  // In crowded regions reserve space for the dots; all values remain available on focus and in the table.
  const labels: { id: string; text: string; x: number; y: number; w: number; dotX: number; dotY: number }[] = []
  for (const d of [...dots].sort((a, b) => b.score - a.score)) {
    const w = measure(pointLabel(d.p))
    const positions = [[8, -9], [-w - 6, -9], [8, 19], [-w - 6, 19], [-w / 2, -18], [-w / 2, 28],
      [-w / 2, 43], [-w / 2, -35], [-w / 2, 58]]
    for (const [dx, dy] of positions) {
      const lx = Math.max(left, Math.min(right - w, d.x + dx)), ly = d.y + dy
      if (lx + w > right || ly < 13 || ly > bottom - 3) continue
      if (labels.some(l => lx < l.x + l.w + 3 && l.x < lx + w + 3 && Math.abs(ly - l.y) < 16)) continue
      if (dots.some(o => o.x > lx - 6 && o.x < lx + w + 6 && o.y > ly - 16 && o.y < ly + 6)) continue
      labels.push({ id: d.p.id, text: pointLabel(d.p), x: lx, y: ly, w, dotX: d.x, dotY: d.y })
      break
    }
  }
  const families = new Map<string, typeof dots>()
  for (const dot of dots) {
    const key = JSON.stringify([dot.p.provider, dot.p.model])
    families.set(key, [...(families.get(key) ?? []), dot])
  }
  const focus = dots.find(d => d.p.id === active)
  return <>
    <div className="oct-legend">
      {[...new Set(points.map(p => p.provider))].sort().map(p => <span key={p}><i style={{ background: color(p) }}/>{p}</span>)}
      <span><i className="arc-selected-key"/>{msg("已选推理档")}</span>
      <span><i className="arc-available-key"/>{msg("可用推理档")}</span>
      <span><i className="arc-reference-key"/>{msg("参考档")}</span>
      <span title={msg("同厂商、同版本的实测点按单题费用连接；不代表插值预测。")}><i className="oct-dash"/>{msg("同模型不同推理档")}</span>
    </div>
    <div className={large ? 'oct-plot-scroll' : undefined}><div className="oct-plot" ref={box} style={large ? { width: zoom * 100 + '%' } : undefined}>
      <div className="oct-y-label">{msg("ARC-AGI-2 得分（%）")}</div>
      <svg viewBox={'0 0 ' + width + ' ' + height} width="100%" height={height} role="group" aria-label={msg("ARC-AGI-2 单题费用与得分散点图")}>
        <rect className="arc-plot-area" x={left} y={top} width={right - left} height={bottom - top} rx="6"/>
        {[0,25,50,75,100].map(v => <g key={v}>
          <line className="oct-grid" x1={left} x2={right} y1={y(v)} y2={y(v)}/>
          <text className="oct-tick" x={left - 8} y={y(v) + 4} textAnchor="end">{v}</text>
        </g>)}
        {ticks.map(t => <g key={t}>
          <line className="oct-grid" x1={x(t)} x2={x(t)} y1={top} y2={bottom}/>
          <text className="oct-tick" x={x(t)} y={bottom + 19} textAnchor="middle">{'$' + Number(t.toPrecision(2))}</text>
        </g>)}
        {[...families].filter(([, group]) => group.length > 1).map(([key, group]) =>
          <polyline key={key} className="oct-frontier" style={{ stroke: color(group[0].p.provider) }} points={group.map(d => d.x + ',' + d.y).join(' ')}/>)}
        {labels.filter(l => Math.abs(l.dotY - l.y) > 23).map(l => <line className="oct-leader" key={l.id} x1={l.dotX} y1={l.dotY}
          x2={Math.max(l.x + 3, Math.min(l.x + l.w - 3, l.dotX))} y2={l.y > l.dotY ? l.y - 12 : l.y + 3}/>)}
        {labels.map(l => <text className={'oct-label' + (selectedIds.has(l.id) ? ' chosen' : '')} key={l.id} x={l.x} y={l.y}>{l.text}</text>)}
        {dots.map(d => <g key={d.p.id} tabIndex={0} role="button" aria-pressed={large ? picked === d.p.id : undefined} aria-label={pointLabel(d.p) + msg("，") + usd(d.p.costPerTaskUsd) + msg(' / task，得分 ') + percent(d.p.score) + ' · ' + pointStatus(d.p.id, selectedIds, availableIds)}
          className={'oct-dot' + (selectedIds.has(d.p.id) ? ' arc-selected' : availableIds.has(d.p.id) ? ' arc-available' : '')} onPointerEnter={() => setActive(d.p.id)} onPointerLeave={() => setActive('')}
          onFocus={() => setActive(d.p.id)} onBlur={() => setActive('')} onClick={() => inspect(d.p.id)}
          onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); inspect(d.p.id) } }}>
          {dotMarks(d, selectedIds.has(d.p.id), availableIds.has(d.p.id), d.p.id === active || picked === d.p.id, picked === d.p.id)}
        </g>)}
      </svg>
      <div className="oct-x-label">{msg("单题费用（$/task）· 正值为对数刻度，零费用单列")}</div>
      {focus && <div className="oct-tooltip" role="tooltip" style={{
        left: Math.max(4, Math.min(width - 288, focus.x - 135)), top: focus.y < 72 ? focus.y + 37 : focus.y - 47
      }}><strong>{pointLabel(focus.p)}</strong><span>{focus.p.providerLabel} · {focus.p.modelType}</span>
        <span>{usd(focus.p.costPerTaskUsd)} / task · {percent(focus.p.score)}</span>
        <span>{pointStatus(focus.p.id, selectedIds, availableIds)}</span></div>}
    </div></div>
  </>
}

export default function ArcAgi2Chart({ selections, action }: {
  selections: (ArcAgi2Selection & { selected?: boolean })[]; action?: ChartAction
}) {
  const [data, setData] = useState<ArcAgi2Snapshot>()
  const [reload, setReload] = useState(0)
  const lastReload = useRef(0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [expanded, setExpanded] = useState(false)
  const [onlySelected, setOnlySelected] = useState(false)
  const [picked, setPicked] = useState('')
  const [zoom, setZoom] = useState(1)
  const dialog = useRef<HTMLDialogElement>(null)
  const expandButton = useRef<HTMLButtonElement>(null)
  const aliasKeys = JSON.stringify([...new Set([...selections, ...(action?.choices ?? [])]
    .filter(s => s.protocol === 'claude-cli' && isClaudeAlias(s.reasoning?.model ?? s.id)).map(s => s.connection).filter(Boolean))].sort())
  useEffect(() => {
    let current = true
    const refresh = reload !== lastReload.current
    lastReload.current = reload
    setLoading(true); setError('')
    window.baton.getArcAgi2(refresh, JSON.parse(aliasKeys))
      .then(value => { if (current) setData(value) })
      .catch(e => { if (current) setError(cleanError(e) || msg('读取榜单失败')) })
      .finally(() => { if (current) setLoading(false) })
    return () => { current = false }
  }, [reload, aliasKeys])
  useEffect(() => { if (expanded && !dialog.current?.open) dialog.current?.showModal() }, [expanded])

  const comparison = useMemo(() => selectArcAgi2Points(data, selections), [data, selections])
  const available = useMemo(() => selectArcAgi2Points(data, action?.choices ?? []), [data, action])
  const selectedIds = new Set(comparison.matches.filter(m => m.selection.selected !== false).flatMap(m => m.exact.map(p => p.id)))
  const availableIds = new Set(available.matches.flatMap(m => m.exact.map(p => p.id)))
  const points = comparison.points.filter(p => !onlySelected || selectedIds.has(p.id))
  const canPlot = points.some(p => p.costPerTaskUsd != null && p.score != null)
  const chosen = points.find(p => p.id === picked)
  const choices = chosen ? available.matches.filter(m => m.exact.some(p => p.id === chosen.id)).map(m => m.selection) : []
  const help = loading ? msg('正在读取 ARC-AGI-2 榜单…') : !selections.length ? msg('选择模型后即可对比。') :
    onlySelected ? msg('所选推理档暂无精确匹配的公开成绩，可取消筛选查看同模型参考档。') :
    !data?.rows.length ? msg('暂无可展示的 ARC-AGI-2 直测数据。') : msg('所选模型暂无对应的公开成绩。')
  function open(id?: string) { setPicked(id ?? ''); setZoom(1); setExpanded(true) }
  function close() { dialog.current?.close() }
  const refreshButton = <button type="button" className="link oct-refresh" disabled={loading}
    onClick={() => setReload(n => n + 1)}>{loading ? msg('读取中…') : msg('刷新数据')}</button>
  const filter = <label className="check oct-other-efforts"><input type="checkbox" checked={onlySelected}
    onChange={e => setOnlySelected(e.target.checked)}/>{msg("只看已选推理档")}</label>
  const source = <footer className="oct-foot">
    <a className="link" href={ARC_AGI_2_SOURCE.url} onClick={e => { e.preventDefault(); void window.baton.openArcAgi2() }}>{msg("\n      ARC Prize / ARC-AGI-2（Semi-Private）↗")}</a>
    {data?.updatedAt && <span>{msg("榜单更新")} <time dateTime={data.updatedAt}>{data.updatedAt}</time></span>}
    {data?.fetchedAt && <span>{data.fromCache || error ? msg('缓存时间') : msg('获取时间')} <time dateTime={data.fetchedAt}>{data.fetchedAt}</time></span>}
    <span>{msg("仅展示 Base LLM / CoT 直测；评测费用不等于实际任务报价。")}</span>
    <span>{msg("费效预览供参考；自动派单仍使用 Octathlon。")}</span>
  </footer>
  // Models without an exact public score, grouped by reason and folded: with many connections this list runs long.
  const missing = comparison.matches.filter(m => m.status !== 'exact')
  const reasons = new Map<string, string[]>()
  for (const m of missing) reasons.set(m.reason ?? '', [...(reasons.get(m.reason ?? '') ?? []), m.selection.id])
  const notes = data && missing.length > 0 && <details className="oct-note arc-notes">
    <summary>{missing.length} {msg("个已选模型没有对应推理档的公开成绩")}</summary>
    {[...reasons].map(([reason, ids]) => <div className="arc-note-group" key={reason}>
      <p>{reason}{msg("（")}{ids.length}{msg("）")}</p>
      <div className="arc-note-ids">{ids.map((id, i) => <code key={i}>{id}</code>)}</div>
    </div>)}
    <p className="arc-note-foot">{msg("图中的参考档来自同一模型已公布的其他档位，不代表所选推理档的成绩。")}</p>
  </details>
  function table(interactive: boolean) {
    return <table><thead><tr><th>{msg("模型与推理档")}</th><th>{msg("厂商 / 直测类型")}</th><th>{msg("单题费用（$/task）")}</th><th>{msg("ARC-AGI-2 得分（%）")}</th><th>{msg("配置状态")}</th></tr></thead>
      <tbody>{points.map(p => <tr key={p.id} className={picked === p.id && interactive ? 'oct-row-picked' : selectedIds.has(p.id) ? 'arc-row-selected' : undefined}>
        <td><button type="button" className="link" aria-pressed={interactive ? picked === p.id : undefined}
          onClick={() => interactive ? setPicked(p.id) : open(p.id)}>{pointLabel(p)}</button></td>
        <td>{p.providerLabel} / {p.modelType}</td><td>{usd(p.costPerTaskUsd)}</td><td>{percent(p.score)}</td>
        <td>{pointStatus(p.id, selectedIds, availableIds)}</td></tr>)}</tbody></table>
  }
  function plot(large = false) {
    return canPlot && <ArcAgi2Plot points={points} selectedIds={selectedIds} availableIds={availableIds}
      large={large} zoom={large ? zoom : 1} picked={large ? picked : undefined} inspect={large ? setPicked : open}/>
  }
  const empty = !points.length ? !loading && <p className="oct-empty" role="status">{help}</p> : !canPlot ?
    <p className="oct-empty" role="status">{msg("缺少可绘图的费用或得分，已收录记录见明细。")}</p> : null
  return <section className="oct-card arc-card" aria-label={msg("ARC-AGI-2 成本对比")} aria-busy={loading}>
    <header className="oct-head"><div><h3>{msg("ARC-AGI-2（Semi-Private）单题费用与得分")}</h3>
      <p>{msg("越靠左，单题费用越低；越靠上，ARC-AGI-2 得分越高。")}</p></div>
      <div className="oct-actions"><button type="button" className="btn" ref={expandButton} onClick={() => open()} aria-haspopup="dialog">{msg("放大图表")}</button>{refreshButton}</div>
    </header>
    {loading && <p role="status">{msg("正在读取 ARC-AGI-2 榜单…")}</p>}
    <LoadNotice data={data} error={error}/>{filter}{plot()}{empty}{notes}
    {!!points.length && <details className="oct-data" open><summary>{points.length} {msg("条评测明细 · 单题费用与得分")}</summary>
      <div className="oct-table-scroll">{table(false)}</div></details>}
    {source}
    <dialog ref={dialog} className="oct-dialog" aria-label={msg("放大查看 ARC-AGI-2 单题费用与得分")}
      onClose={() => { setExpanded(false); expandButton.current?.focus() }} onClick={e => { if (e.target === dialog.current) close() }}>
      {expanded && <section className="oct-card oct-large"><header className="oct-head"><div><h3>{msg("ARC-AGI-2（Semi-Private）单题费用与得分")}</h3>
        <p>{msg("点选数据点或明细中的模型，查看本次直测的单题费用与得分。")}</p></div>
        <div className="oct-actions">{refreshButton}{canPlot && <div className="oct-zoom" aria-label={msg("图表缩放")}>
          <button type="button" aria-label={msg("缩小一级")} disabled={zoom === 1} onClick={() => setZoom(z => z - .5)}>−</button>
          <span>{zoom * 100}%</span><button type="button" aria-label={msg("放大一级")} disabled={zoom === 3} onClick={() => setZoom(z => z + .5)}>＋</button>
        </div>}<button type="button" className="btn oct-close" aria-label={msg("关闭大图")} onClick={close} autoFocus><Icon name="close"/></button></div>
      </header>
      {loading && <p role="status">{msg("正在读取 ARC-AGI-2 榜单…")}</p>}
      <LoadNotice data={data} error={error}/>{filter}{plot(true)}{empty}
      {chosen && <div className="oct-inspect" aria-live="polite"><div><strong>{pointLabel(chosen)}</strong>
        <span>{usd(chosen.costPerTaskUsd)} {msg("/ task · 得分")} {percent(chosen.score)}</span>
        <span>{pointStatus(chosen.id, selectedIds, availableIds)}</span></div>
        {action && (choices.length ? choices.map(choice => <div className="oct-choice" key={choice.connection + ':' + choice.id}>
          <button type="button" className="btn primary" onClick={() => { close(); action.choose(choice) }}>
            {action.mode === 'edit' ? msg('在「') + choice.connectionName + msg('」中配置') :
              (choice.selected ? msg('已选用') : msg('本次使用')) + msg('此配置') + (choices.length > 1 ? ' · ' + choice.connectionName : '')}</button>
        </div>) : <small>{msg("当前配置中没有与这项直测精确对应的可用推理档。")}</small>)}
      </div>}
      {!!points.length && <div className="oct-data oct-all-rows">{table(true)}</div>}{notes}{source}</section>}
    </dialog>
  </section>
}
