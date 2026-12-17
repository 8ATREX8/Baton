import { msg } from '../../shared/locale'
import { useEffect, useMemo, useRef, useState } from 'react'
import { capabilities, capabilityGroups, capabilityNames, connectionOctathlonChoices, scoreFor, selectOctathlonPoints, type OctathlonDimension, type OctathlonPoint, type OctathlonSnapshot } from '../../shared/octathlon'
import { groupConnectionModels } from '../../shared/modelReasoning'
import type { ModelConnection, Strategy } from '../../shared/types'
import { cleanError, connectionLabel, modelLabel, type Models } from './ui'
import { cny, notesFor, OctathlonLoadNotice, priceDetails, scoreLabel, scoreWithUnit } from './OctathlonEvidence'
import { connectionArcAgi2Choices } from '../../shared/arcAgi2'
import ArcAgi2Chart from './ArcAgi2Chart'

export default function CapabilitiesPanel({ models, connections, strategy, restricted, manualAnalystConnection }: {
  models: Models | null; connections: ModelConnection[]; strategy?: Strategy; restricted?: string; manualAnalystConnection?: string
}) {
  const previewSelections = useMemo(() => connections.flatMap(connectionArcAgi2Choices).filter(c => c.selected), [connections])
  const families = useMemo(() => connections.flatMap(c => {
    const choices = connectionOctathlonChoices(c).filter(o => o.selected)
    return groupConnectionModels(c,true).map(group => ({
      key:JSON.stringify([c.id,group.id]), label:group.label, ref:{agent:c.id,model:group.defaultModel!.id},
      choices:choices.filter(o => group.options.some(m => m.id === o.id))
    }))
  }), [connections])
  const [expanded, setExpanded] = useState('')
  const [scope, setScope] = useState('priced')
  const [analystKey, setAnalystKey] = useState('')
  const [interpreting, setInterpreting] = useState(false)
  const [interpretation, setInterpretation] = useState<{ key:string; text:string }>()
  const [refresh, setRefresh] = useState(0)
  const lastRefresh = useRef(0)
  const [result, setResult] = useState<OctathlonSnapshot>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const analysts = families.filter(({ref:r}) => (!restricted || models?.[r.agent]?.[0]?.provider === restricted) &&
    (!manualAnalystConnection || r.agent === manualAnalystConnection) &&
    (!strategy?.id.startsWith('connection-') || strategy.id === 'connection-' + r.agent))
  const analyst = analysts.find(f => f.key === analystKey)
  const aliasConnections = JSON.stringify(connections.filter(c => c.protocol === 'claude-cli').map(c => c.id).sort())
  useEffect(() => {
    let active = true
    setBusy(true)
    setError('')
    const force = refresh !== lastRefresh.current
    lastRefresh.current = refresh
    window.baton.getOctathlon(force, JSON.parse(aliasConnections)).then(data => { if (active) setResult(data) })
      .catch(e => { if (active) setError(cleanError(e) || msg('读取榜单失败')) })
      .finally(() => { if (active) setBusy(false) })
    return () => { active = false }
  }, [refresh, aliasConnections])
  const profiles = families.map(f => {
    const { points } = selectOctathlonPoints(result, f.choices, 'total', true)
    const priced = points.filter(p => p.costPerTaskCny != null)
    return { ...f, points, priced }
  })
  const dimensions = ['total',...capabilityGroups.map(g => g.key),...capabilities] as const
  const common = new Set(dimensions.filter(d => profiles.length > 0 && profiles.every(f => f.priced.some(p => scoreFor(p,d) != null))))
  const commonOnly = scope === 'common' && profiles.length > 1
  return <section className="settings-card">
    <ArcAgi2Chart selections={previewSelections}/>
    <div className="connections-head"><strong>{msg("Octathlon 能力参考 · 已启用的模型 ·")} {families.length}</strong>
      <button className="btn" disabled={busy} onClick={() => setRefresh(n => n + 1)}>{msg("刷新公开成绩")}</button></div>
    {!families.length && <p>{msg("先在「模型设置」中启用要查看的模型。")}</p>}
    {busy && <p role="status">{msg("正在读取 Octathlon 成绩…")}</p>}
    <OctathlonLoadNotice data={result} error={error}/>
    {result && <label className="score-coverage-filter">{msg("评测范围")} <select value={scope === 'common' && !commonOnly ? 'priced' : scope}
      onChange={e => setScope(e.target.value)}>
      <option value="priced">{msg("有得分和费用")}</option>
      {profiles.length > 1 && <option value="common">{msg("所有已启用模型共同覆盖（")}{common.size} {msg("项）")}</option>}
      <option value="all">{msg("全部（含缺费和未测）")}</option>
    </select></label>}
    {profiles.map(({key,label,ref,points,priced,choices}) => {
      const visible = scope === 'all' ? points : priced.filter(p => p.total != null || capabilities.some(c => p.categories[c] != null))
      const open = key === expanded
      const pair = JSON.stringify([key,analystKey,refresh])
      return <section className="score-family" key={key}>
        <button className="score-family-toggle" type="button" aria-expanded={open} onClick={() => setExpanded(open ? '' : key)}>
          <span aria-hidden="true">{open ? '▾' : '▸'}</span><strong>{connectionLabel(models,ref.agent)} {label}</strong>
          <small>{!result ? msg('等待读取') : visible.length + msg(' 条评测')}</small></button>
        {open && result && <div className="score-family-body">
          {commonOnly && !common.size ? <p className="muted">{msg("当前启用的模型没有共同覆盖且都有费用的评测。")}</p> : visible.length ? visible.map(p => <RecordOverview key={p.id} point={p} supported={choices.some(s => (s.reasoning?.effort ?? 'default').toLowerCase() === p.effort?.toLowerCase())}
            common={commonOnly ? common : undefined} showGaps={scope === 'all'}/>) :
            <p className="muted">{points.length ? msg('当前范围内没有同时提供得分和费用的记录。') : msg('暂无对应的公开评测记录。')}</p>}
          <section className="capability-analyst"><h3>{msg("模型解读")}</h3>
            <div className="actions"><label>{msg("解读模型")} <select disabled={interpreting} value={analyst?.key ?? ''} onChange={e => setAnalystKey(e.target.value)}>
              <option value="">{msg("选择已启用的模型")}</option>{analysts.map(a => <option key={a.key} value={a.key}>{modelLabel(models,a.ref)}</option>)}
            </select></label>
            <button className="btn" disabled={!analyst || !points.length || busy || interpreting} onClick={async () => {
              if (!analyst) return
              setInterpreting(true)
              try { const reply = await window.baton.interpretCapabilityScores(ref,analyst.ref)
                setInterpretation({key:pair,text:reply.text})
              } catch (e) { setInterpretation({key:pair,text:cleanError(e)}) }
              finally { setInterpreting(false) }
            }}>{interpreting ? msg('正在解读…') : msg('请模型解读')}</button></div>
            <small className="muted">{msg("点击后使用所选模型的额度。")}</small>
            {interpretation?.key === pair && <p className="capability-explanation" role="status">{interpretation.text}</p>}
          </section></div>}
      </section>
    })}
    <footer className="oct-foot"><button type="button" className="link" onClick={() => void window.baton.openOctathlon()}>Octathlon ↗</button>
      {result?.publishedAt && <span>{msg("快照")} {result.publishedAt.slice(0,10)}</span>}{result?.offline && <span>{msg("离线")}</span>}
      <span>{msg("人民币费用按当版套题均摊，评测费用不等于实际任务报价。")}</span></footer>
  </section>
}

function RecordOverview({ point, supported, common, showGaps }: {
  point: OctathlonPoint; supported: boolean; common?: ReadonlySet<OctathlonDimension>; showGaps:boolean
}) {
  return <article className="oct-record">
    <h4>{point.agent} · {point.effort ?? msg('推理档未注明')} {(!common || common.has('total')) && msg(' · 综合 ') + scoreWithUnit(point.total)}</h4>
    <p>{!point.effort ? msg('榜单未注明推理档') : supported ? msg('当前连接支持') : msg('当前连接未提供此推理档')} · {cny(point.costPerTaskCny)} {msg("/ 题 ·")} {priceDetails(point)}</p>
    {notesFor(point) && <p className="oct-note">{notesFor(point)}</p>}
    {capabilityGroups.map(g => {
      const categories = g.categories.filter(c => (!common || common.has(c)) && (showGaps || point.categories[c] != null))
      if (common && !common.has(g.key) && !categories.length) return null
      return <details className="oct-group" key={g.key}><summary>{g.label}{(!common || common.has(g.key)) && ' · ' + scoreWithUnit(scoreFor(point,g.key))}</summary>
        {categories.length ? <table className="ladder-table capability-table"><thead><tr><th>{msg("细类")}</th><th>{msg("得分（满分 100）")}</th></tr></thead>
          <tbody>{categories.map(c => <tr key={c}><td>{capabilityNames[c]}</td><td>{point.categories[c] == null ? msg('未评分') : scoreLabel(point.categories[c])}{point.provisionalCategories?.includes(c) && msg(' · 暂定')}</td></tr>)}</tbody></table> :
          <p className="muted">{msg("当前范围内没有细类成绩。")}</p>}
      </details>
    })}
  </article>
}
