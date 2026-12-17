import { msg } from '../../shared/locale'
import { useEffect, useState, type ReactNode } from 'react'
import type { CallRole, JobInfo, ModelRef, Rate, StatsReport } from '../../shared/types'
import { capabilityLabel } from '../../shared/legacyCapabilityLabels'
import { CONFIDENCE_LEVEL, MIN_RECOMMEND_SAMPLES, formatRiskRange, passPosterior, probabilityRange } from '../../shared/recommendationStats'
import { BANDS, BAND_NAMES } from '../../shared/strategyRules'
import { TYPE_LABEL, cleanError, displayModelName, fmtTokens, modelLabel, type Models } from './ui'
import { providerName } from '../../shared/providers'

const rate = ({ pass, n }: Rate) => n ? Math.round(100 * pass / n) + msg("%（") + pass + '/' + n + msg("）") : '—'
const minutes = (v?: number) => v == null ? msg('未知') : (v / 60000).toFixed(1) + msg(' 分钟')
const usd = (v: number) => '$' + v.toFixed(4)
const roleNames: Record<CallRole,string> = { get chat() { return msg('聊天') }, get execute() { return msg('执行') }, get review() { return msg('验收') }, get plan() { return msg('规划') }, get final() { return msg('终审') }, get opinion() { return msg('独立意见') }, get synthesis() { return msg('汇总') },
  get diagnosis() { return msg('专家诊断') }, get reassessment() { return msg('调查后重估') } }

function Table({ headers, rows }: { headers: string[]; rows: ReactNode[][] }) {
  return <div className="stats-scroll"><table className="stats-table"><thead><tr>{headers.map(h => <th key={h}>{h}</th>)}</tr></thead>
    <tbody>{rows.map((row,i) => <tr key={i}>{row.map((v,j) => <td key={j}>{v}</td>)}</tr>)}</tbody></table>
    {!rows.length && <p className="muted">{msg("此范围内没有记录")}</p>}</div>
}

export default function StatsView({ jobs, repo, models }: {jobs: Pick<JobInfo,'id'>[]; repo: string; models: Models | null}) {
  const [days,setDays] = useState(0), [currentRepo,setCurrentRepo] = useState(false)
  const [tab,setTab] = useState('overview'), [role,setRole] = useState('execute')
  const [stats,setStats] = useState<StatsReport>()
  const [error,setError] = useState(''), [csv,setCsv] = useState('')
  const project = currentRepo && repo ? repo : undefined
  useEffect(() => {
    let live = true
    window.baton.getStats({ sinceDays: days || undefined, repoPath: project }).then(s => { if (live) setStats(s) }, e => { if(live) setError(cleanError(e)) })
    return () => { live = false }
  }, [days, project, jobs])

  const t = stats?.totals
  const refs = new Map<string,ModelRef>()
  const keyFor = (r: ModelRef) => r.agent + ':' + r.model
  for (const row of stats?.byBandModel ?? []) refs.set(keyFor(row.ref),row.ref)
  const names = new Map((stats?.byModel ?? []).filter(m => m.connectionName && m.modelName)
    .map(m => [keyFor(m.ref), m.connectionName + ' ' + displayModelName(m.modelName!)]))
  const nameFor = (r: ModelRef) => names.get(keyFor(r)) ?? modelLabel(models,r)
  const dayCost = (d: StatsReport['daily'][number]) => d.costUsd ?? 0
  const maxDaily = Math.max(0.000001,...(stats?.daily ?? []).map(dayCost))
  return <div className="stats-view">
    <header className="stats-head"><h1>{msg("统计")}</h1><button className="btn" onClick={async () => {
      try { setCsv(await window.baton.exportCsv({sinceDays: days || undefined, repoPath:project}) ?? '') } catch (e) { setError(cleanError(e)) }
    }}>{msg("导出 CSV")}</button></header>
    <nav className="tabs">{[['overview',msg('概览')],['models',msg('模型与任务')],['dispatch',msg('自动派单')]].map(([k,label]) => <button key={k} className={k===tab?'on':''} onClick={() => setTab(k)}>{label}</button>)}</nav>
    {error && <div className="error-box">{error}</div>}{csv && <p role="status">{msg("已导出")} {csv}</p>}
    <div className="stats-filters"><label>{msg("时间")} <select aria-label={msg("统计时间")} value={days} onChange={e => setDays(Number(e.target.value))}><option value={7}>{msg("7 天")}</option><option value={30}>{msg("30 天")}</option><option value={0}>{msg("全部时间")}</option></select></label>
      <label>{msg("项目")} <select aria-label={msg("统计项目")} value={project ? 'current':'all'} onChange={e => setCurrentRepo(e.target.value==='current')}><option value="all">{msg("全部项目")}</option><option disabled={!repo} value="current">{msg("当前项目")}</option></select></label></div>
    {stats && !stats.totals.jobs && <div className="empty">{msg("此范围内还没有对话。发出消息或调整筛选后即可查看统计。")}</div>}
    {tab === 'overview' && t && stats && <>
      <div className="stat-tiles">{([
        [msg('对话轮次'),t.jobs,msg('每发一条消息算一轮')],[msg('子任务'),t.subtasks,msg('派单拆出的任务')],[msg('首次通过'),rate(t.firstPass),msg('第一个模型就通过验收的比例')],
        [msg('平均尝试次数'),t.avgAttempts?.toFixed(2) ?? '—',msg('每个子任务平均用了几个模型')],
        [msg('已知 API 费用'),t.reportedCostUsd === undefined ? msg('未知') : usd(t.reportedCostUsd),msg('有完整报价的按用量付费调用')],[msg('额度事件'),t.quotaHits,msg('遇到额度限制而跳过或换模型的次数')]
      ] as const).map(([label,v,tip]) => <div key={label} className="stat-tile" title={tip}><small>{label}</small><b>{v}</b></div>)}</div>
      <h3>{msg("按厂商统计用量")}</h3><Table headers={[msg('厂商'),msg('调用'),msg('输入 token'),msg('输出 token'),msg('已报告费用')]}
        rows={(stats.byProvider ?? []).map(p => [providerName(p.provider, models ?? undefined),p.calls,fmtTokens(p.inputTokens),fmtTokens(p.outputTokens),p.costUsd === undefined ? msg('未报告') : usd(p.costUsd)])}/>
      <h3>{msg("难度档 × 执行模型")}</h3>
      <Table headers={[msg('执行模型'),...BANDS.map(b=>BAND_NAMES[b])]} rows={[...refs.values()].map(ref => [nameFor(ref), ...BANDS.map(b => {
        const row=stats.byBandModel.find(x=>x.band===b && x.ref.agent===ref.agent && x.ref.model===ref.model)
        if (!row) return '—'
        const r = row.firstPass, sparse = r.n < MIN_RECOMMEND_SAMPLES
        return <div className="heat" style={{background:sparse?'var(--surface-2)':'color-mix(in srgb, var(--ok) '+Math.round(8+30*r.pass/r.n)+'%, transparent)'}}>
          {r.n ? msg('首次通过 ') + rate(r) : msg('首次尝试 0 次')}
          {r.n > 0 && <small>{CONFIDENCE_LEVEL * 100}{msg("% 保守区间")} {formatRiskRange(probabilityRange(passPosterior(r)))}</small>}
          {sparse && <small>{msg("样本不足 · 首派统计建议至少积累")} {MIN_RECOMMEND_SAMPLES} {msg("次")}</small>}
          <small>{minutes(row.avgMs)}</small></div>
      })])}/>
      <h3>{msg("最近 30 天已知 API 费用")}</h3><div className="daily-chart">{stats.daily.map(d => <div key={d.date} title={d.date+' · '+(d.costUsd === undefined ? msg('费用未知') : usd(d.costUsd))+' · '+d.jobs+msg(' 轮对话')} style={{height:Math.max(2,80*dayCost(d)/maxDaily)}}/>)}</div>
      <div className="chart-labels"><span>{stats.daily[0]?.date}</span><span>{stats.daily.at(-1)?.date}</span></div>
    </>}
    {tab === 'models' && stats && <>
      <h3>{msg("模型调用")} <small>{msg("共")} {stats.byModel.reduce((n,m)=>n+m.calls,0)} {msg("条")}</small></h3>
      <select aria-label={msg("调用角色")} value={role} onChange={e=>setRole(e.target.value)}>{Object.entries(roleNames).map(([key,label])=><option key={key} value={key}>{label}</option>)}</select>
      <Table headers={[msg('模型'),msg('厂商'),msg('调用'),msg('首次通过'),msg('尝试 / 验收通过'),msg('平均耗时'),msg('输入 / 输出 token'),msg('已报告费用'),msg('额度')]} rows={stats.byModel.filter(m=>m.role===role).map(m=>[nameFor(m.ref),m.provider ? providerName(m.provider, models ?? undefined) : msg('未知'),m.calls,m.firstPass?rate(m.firstPass):'—',m.attemptPass?rate(m.attemptPass):m.reviewPass?rate(m.reviewPass):'—',minutes(m.avgMs),fmtTokens(m.inputTokens)+' / '+fmtTokens(m.outputTokens),m.reportedCostCalls?usd(m.costUsd):msg('未报告'),m.quotaHits])}/>
      <h3>{msg("任务类型")}</h3><Table headers={[msg('类型'),msg('子任务'),msg('首次通过'),msg('重试次数'),msg('最终失败'),msg('平均尝试耗时'),msg('执行与验收 token')]} rows={stats.byType.map(r=>[TYPE_LABEL[r.type],r.subtasks,rate(r.firstPass),r.upgrades,r.failed,minutes(r.avgMs),fmtTokens(r.tokens)])}/>
      <h3>{msg("各档执行与重试")}</h3><Table headers={[msg('档位'),msg('执行模型'),msg('尝试通过'),msg('重试接手'),msg('平均尝试耗时'),msg('平均执行 token')]} rows={stats.byBandModel.map(r=>[BAND_NAMES[r.band],nameFor(r.ref),rate(r.attemptPass),stats.escalations.filter(p=>p.band===r.band && p.to.agent===r.ref.agent && p.to.model===r.ref.model).reduce((n,p)=>n+p.count,0),minutes(r.avgMs),fmtTokens(r.avgTokens)])}/>
      <h3>{msg("重试路径")}</h3><Table headers={[msg('档位'),msg('从'),msg('到'),msg('次数'),msg('接手当次通过')]} rows={stats.escalations.map(r=>[BAND_NAMES[r.band],nameFor(r.from),nameFor(r.to),r.count,rate({n:r.count,pass:r.passedAfter})])}/>
      <div className="stat-tiles"><div className="stat-tile">{msg("双审一致")} <b>{rate({n:stats.dualReview.attempts,pass:stats.dualReview.agree})}</b><small>{msg("意见不一致")} {stats.dualReview.attempts-stats.dualReview.agree} {msg("次")}</small></div>
      <div className="stat-tile">{msg("终审有疑虑")} <b>{rate({n:stats.finalReview.total,pass:stats.finalReview.concerns})}</b><small>{msg("有疑虑后合并")} {stats.finalReview.mergedWithConcerns} {msg("项")}</small></div></div>
    </>}
    {tab === 'dispatch' && <><p className="muted">{msg("每个能力或任务类型、难度档和模型最多取近 90 天的 50 次有效尝试。历史数据仅供参考，队长按手册与名册点名。首派统计建议同档首次尝试至少")} {MIN_RECOMMEND_SAMPLES} {msg("次。重试率统计质量未达标后实际重跑的比例，分母为全部有效尝试。")}</p>
      <Table headers={[msg('能力或类型'),msg('难度'),msg('执行模型'),msg('通过 / 有效'),msg('重试率'),msg('P95 耗时'),msg('首轮起步每通过一项'),msg('排除（额度 / 环境 / 冲突 / 权限 / 未知）')]}
        rows={(stats?.routing ?? []).map(m => [Object.hasOwn(TYPE_LABEL, m.dimension) ? TYPE_LABEL[m.dimension as keyof typeof TYPE_LABEL] : capabilityLabel(m.dimension),BAND_NAMES[m.band],nameFor(m.ref),
          rate({n:m.samples,pass:m.passed}),rate({n:m.samples,pass:m.retried}),minutes(m.p95Ms),
          m.usdPerPass !== undefined ? usd(m.usdPerPass) : ({api:msg('未知'),subscription:msg('订阅'),local:msg('本地'),mixed:msg('混合计费'),unknown:msg('未知')})[m.cohortBilling ?? m.billing ?? 'unknown'],
          [m.excluded.quota,m.excluded.environment,m.excluded['merge-conflict'],m.excluded.permission ?? 0,m.excluded.unknown].join(' / ')])}/></>}
  </div>
}
