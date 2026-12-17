import { msg, currentLocale, formatLocale } from '../../shared/locale'
import { availabilityReason } from './ipcStatus'
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import type { AgentAvailability, ModelConnection, QuotaWindow } from '../../shared/types'
import { cleanError } from './ui'
import { AgentAvatar, Icon } from './icons'

const labels: Record<AgentAvailability['state'], string> = {
  get ok() { return msg('可用') }, get overage() { return msg('付费额度中') }, get blocked() { return msg('受限') }, get 'rate-limited'() { return msg('请求限流') }, get budget() { return msg('预算暂停') },
  get 'auth-required'() { return msg('需要登录') }, get authenticating() { return msg('登录中') }
}

interface Availability {
  rows: AgentAvailability[]
  checked: boolean
  connections: ModelConnection[]
  error: string
  update: (request: Promise<AgentAvailability[]>) => Promise<void>
  editBudget?: (agent: string) => void
}
export const AvailabilityContext = createContext<Availability | null>(null)
export const useAvailability = () => useContext(AvailabilityContext)!

/** Advisory feedback for an explicitly chosen chat model. Routing and the final check stay in the worker. */
export function useBudgetNotice(agent?: string) {
  const availability = useAvailability()
  const row = availability?.rows.find(item => item.agent === agent)
  if (!row || !(row.state === 'budget' || row.avoidingExhaustion || (row.state === 'overage' && !row.allowOverage))) return
  const name = availability.connections.find(c => c.id === agent)?.name ?? msg('当前连接')
  const reason = row.reason ? availabilityReason(row.reason) : labels[row.state]
  return <p key="budget" role="status">{name} · {reason}
    {availability.editBudget ? <>{msg('。可切换连接或')}<button type="button" className="link"
      onClick={() => availability.editBudget?.(row.agent)}>{msg('调整预算')}</button></> : msg('。可切换连接')}{msg('。')}
  </p>
}

/** A push can arrive before the initial read returns. Both carry complete snapshots. */
export function watchAvailability(receive: (rows: AgentAvailability[]) => void, onChecked: () => void, onError: (message: string) => void) {
  let active = true, receivedEvent = false
  const off = window.baton.onAvailability(next => {
    if (!active) return
    receivedEvent = true
    receive(next)
  })
  window.baton.getAvailability().then(next => {
    if (!active) return
    if (!receivedEvent) receive(next)
    onChecked()
  }, err => { if (active) onError(cleanError(err)) })
  return () => { active = false; off() }
}

/** The sidebar and open discussions consume the same main-process status updates. */
export function AvailabilityProvider({ connections, children, editBudget }: {
  connections: ModelConnection[]; children: ReactNode; editBudget?: (agent: string) => void
}) {
  const [rows, setRows] = useState<AgentAvailability[]>([])
  const [checked, setChecked] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    setChecked(false)
    setError('')
    return watchAvailability(setRows, () => setChecked(true), setError)
  }, [connections])
  async function update(request: Promise<AgentAvailability[]>) {
    setError('')
    try { setRows(await request) } catch (err) { setError(cleanError(err)) }
  }
  return <AvailabilityContext.Provider value={{ rows, checked, connections, error, update, editBudget }}>{children}</AvailabilityContext.Provider>
}

function windowLabel(w: QuotaWindow) {
  const duration = w.windowDurationMins ?? (w.name === 'five_hour' ? 300 : w.name === 'seven_day' ? 10080 : undefined)
  const name = w.scope && w.name.startsWith(w.scope + ' · ') ? w.name.slice(w.scope.length + 3) : w.name
  if (!duration || !Number.isInteger(duration) || duration <= 0) return name
  const period = duration % 1440 === 0 ? (duration / 1440) + msg(' 天') : duration % 60 === 0 ? (duration / 60) + msg(' 小时') : duration + msg(' 分钟')
  return w.scope || ['primary', 'secondary', 'five_hour', 'seven_day'].includes(name) ? period : name + msg("（") + period + msg("）")
}

const percent = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 2 })
const resetTime = () => new Intl.DateTimeFormat(currentLocale(), { month:'short', day:'numeric', hour:'2-digit', minute:'2-digit', hour12:false })
const knownUsage = (value: unknown): value is number => typeof value === 'number' && value >= 0 && value <= 1

function missingQuota(r: AgentAvailability, c: ModelConnection) {
  const {dailyUsd, dailyTokens} = r.dailyLimit ?? {}
  // A local daily limit is distinct from the provider's own remaining subscription.
  if (dailyUsd || dailyTokens) {
    if ((dailyUsd && r.dailyUsage?.unknownUsd) || (dailyTokens && r.dailyUsage?.unknownTokens)) return msg('用量不完整')
    const used = Math.max(dailyUsd ? (r.dailyUsage?.usd ?? 0) / dailyUsd : 0,
      dailyTokens ? (r.dailyUsage?.tokens ?? 0) / dailyTokens : 0)
    return msg('预算剩余 ') + percent.format(Math.max(0, 1 - used))
  }
  if (r.quotaRead === 'loading') return msg('读取中')
  if (r.quotaRead === 'failed') return msg('读取失败')
  if (r.quotaRead === 'empty' || c.protocol.endsWith('-api')) return msg('未提供额度')
  return c.protocol === 'jsonl-cli' || c.protocol === 'gemini-cli' ? msg('等待上报') : msg('等待读数')
}

function QuotaDetails({ row, windows, connection, hidden, close, editBudget }: {
  row: AgentAvailability; windows: QuotaWindow[]; connection: ModelConnection; hidden: boolean; close: () => void; editBudget: () => void
}) {
  const { update } = useAvailability()
  const groups = new Map<string, QuotaWindow[]>()
  for (const w of windows) {
    const scope = w.scope ?? ''
    const group = groups.get(scope)
    if (group) group.push(w)
    else groups.set(scope, [w])
  }
  return <div id={'quota-detail-' + row.agent} role="region" aria-label={connection.name + msg(' 额度明细')} hidden={hidden} className="avail-pop">
    <div className="avail-pop-head">
      <AgentAvatar agent={row.agent} connection={connection} size={22}/>
      <strong>{connection.name}</strong><span className={'avail-state ' + row.state}>{labels[row.state]}</span>
      <button type="button" className="icon-btn" aria-label={msg("关闭额度明细")} onClick={close}><Icon name="close" size={14}/></button>
    </div>
    {row.reason && <p className="avail-note">{availabilityReason(row.reason)}</p>}
    {row.until && <p className="avail-note">{msg("恢复时间")} {new Date(row.until).toLocaleString(formatLocale())}</p>}
    {row.quotaRead === 'failed' && windows.length > 0 && <p className="avail-note">{msg("本次读取失败，以下为上次有效读数。")}</p>}
    {!windows.length && row.state === 'ok' && <p className="avail-note">{missingQuota(row, connection)}</p>}
    {[...groups].map(([scope, items]) => <section key={scope} className="avail-scope">
      {scope && <h4>{scope}</h4>}
      {items.map(w => {
        const title = windowLabel(w), known = knownUsage(w.utilization)
        const reset = w.resetsAt == null ? undefined : new Date(w.resetsAt)
        return <div className="avail-window" key={w.name}>
          <div className="avail-window-values"><span>{title}</span><b>{known ? msg('剩余 ') + percent.format(1 - w.utilization) : msg('未提供比例')}</b></div>
          {known && <progress max="1" value={1 - w.utilization} aria-label={title + msg('剩余额度')}/>}
          <small>{known && <span>{msg("已用")} {percent.format(w.utilization)}</span>}
            {reset && Number.isFinite(reset.getTime()) ? <time dateTime={reset.toISOString()} title={reset.toLocaleString(formatLocale()) + msg(' 重置')}>{resetTime().format(reset)} {msg("重置")}</time> : <span>{msg("未提供重置时间")}</span>}</small>
        </div>
      })}
    </section>)}
    {(row.dailyUsage || row.dailyLimit) && <>
      <p className="avail-note">{msg("今日")}{row.dailyUsage?.estimated ? msg('估算') : msg('费用')} {row.dailyUsage?.unknownUsd ? msg('数据不完整') : '$' + (row.dailyUsage?.usd ?? 0).toFixed(4)}
        {' / '}{row.dailyLimit?.dailyUsd == null ? msg('不限') : '$' + row.dailyLimit.dailyUsd}</p>
      <p className="avail-note">{msg("今日 Token")} {row.dailyUsage?.unknownTokens ? msg('数据不完整') : (row.dailyUsage?.tokens ?? 0).toLocaleString(formatLocale())}
        {' / '}{row.dailyLimit?.dailyTokens?.toLocaleString(formatLocale()) ?? msg('不限')}</p>
    </>}
    {row.todayCostUsd != null && !!row.budgetUsd && <p className="avail-note">{msg("Anthropic 合计 · 今日费用 $")}{row.todayCostUsd.toFixed(4)} / ${row.budgetUsd}</p>}
    <button type="button" className="btn" onClick={editBudget}>{msg("调整预算")}</button>
    {(row.state === 'rate-limited' || row.state === 'blocked' && !row.avoidingExhaustion) &&
      <button type="button" className="btn" onClick={() => void update(window.baton.clearBlock(row.agent))}>{msg("解除限制")}</button>}
  </div>
}

export default function AvailabilityBar({ editBudget, manage, onExpand }: { editBudget: (agent: string) => void; manage?: () => void; onExpand?: () => void }) {
  const { rows, checked, connections, error, update } = useAvailability()
  const [opened, setOpened] = useState<string | null>(null)
  const [folded, setFolded] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  function close() { setOpened(null); trigger.current?.focus() }
  useEffect(() => {
    if (!opened) return
    const outside = (e: PointerEvent) => { if (!root.current?.contains(e.target as Node)) setOpened(null) }
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape') close() }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('keydown', escape)
    return () => { document.removeEventListener('pointerdown', outside); document.removeEventListener('keydown', escape) }
  }, [opened])
  const items = connections.map(c => {
    const row: AgentAvailability = rows.find(r => r.agent === c.id) ?? { agent:c.id, state:'ok', quotaRead:checked ? undefined : 'loading' }
    const windows = (row.windows ?? []).filter(w => w.resetsAt == null || w.resetsAt > Date.now())
    const tightest = windows.filter(w => knownUsage(w.utilization)).sort((a,b) => b.utilization - a.utilization)[0]
    return { c, row, windows, tightest }
  })
  const refreshing = rows.some(r => r.quotaRead === 'loading')
  if (onExpand) {
    const login = items.filter(i => i.row.state === 'auth-required' || i.row.state === 'authenticating')
    return <div className="avail-bar rail-availability">{login.length ? login.map(({ c, row }) =>
      <button key={c.id} type="button" className="rail-btn avail-login" aria-label={c.name + ' · ' + labels[row.state]}
        disabled={row.state === 'authenticating'} title={c.name + ' · ' + labels[row.state]}
        onClick={() => { onExpand(); void update(window.baton.loginConnection(c.id)) }}><AgentAvatar agent={c.id} connection={c} size={19}/></button>) :
      <button type="button" className="rail-btn" onClick={onExpand} aria-label={msg("展开模型连接")} title={msg("展开模型连接")}><Icon name="plug" size={17}/></button>}</div>
  }
  const unavailable = items.filter(({ row }) => row.state !== 'ok').length
  return <div className="avail-bar" ref={root}>
    <div className="avail-heading">
      {items.length ? <button type="button" className="avail-toggle" aria-expanded={!folded} aria-controls="connection-readings"
        onClick={() => { setOpened(null); setFolded(!folded) }}>
        <Icon name="chevron" size={12}/>{msg("模型连接")}{folded && unavailable > 0 && <small>{unavailable} {msg("个状态提醒")}</small>}
      </button> : <span>{msg("模型连接")}</span>}
      <div>
      <button type="button" className="icon-btn" aria-label={msg("刷新额度")} title={msg("刷新额度")} disabled={refreshing}
        onClick={() => void update(window.baton.getAvailability(true))}><Icon name="retry" size={13}/></button>
      {manage && <button type="button" className="icon-btn" aria-label={msg("管理模型连接")} title={msg("管理模型连接")} onClick={manage}><Icon name="settings" size={13}/></button>}
    </div></div>
    <div className="avail-list" id="connection-readings" hidden={folded}>{items.map(({ c, row, tightest }) => {
      const login = row.state === 'auth-required' || row.state === 'authenticating'
      const normal = row.state === 'ok'
      const remaining = tightest && percent.format(1 - tightest.utilization)
      const summary = !normal ? labels[row.state] : remaining ? msg('剩余 ') + remaining : missingQuota(row, c)
      const title = c.name + ' · ' + labels[row.state] + (tightest ? msg('。最低剩余 ') + remaining + ' · ' + [tightest.scope, windowLabel(tightest)].filter(Boolean).join(' · ') : '')
      return <button type="button" key={c.id} className={'avail-row ' + row.state + (login ? ' avail-login' : '')}
        aria-label={login ? c.name + ' · ' + labels[row.state] : title} title={login ? msg('登录 ') + c.name : title}
        aria-controls={login ? undefined : 'quota-detail-' + c.id} aria-expanded={login ? undefined : opened === c.id}
        disabled={row.state === 'authenticating'} onClick={e => {
          if (login) { void update(window.baton.loginConnection(c.id)); return }
          trigger.current = e.currentTarget
          setOpened(opened === c.id ? null : c.id)
        }}>
        <AgentAvatar agent={c.id} connection={c} size={19}/><span className="avail-name">{c.name}</span>
        {normal && remaining && <span className="avail-track" aria-hidden="true"><i style={{width:remaining}}/></span>}
        <span className="avail-reading">{summary}</span><Icon name="chevron" size={11}/>
      </button>
    })}</div>
    {items.map(({ c, row, windows }) => <QuotaDetails key={c.id} row={row} windows={windows} connection={c}
      hidden={opened !== c.id || row.state === 'auth-required' || row.state === 'authenticating'} close={close}
      editBudget={() => { close(); editBudget(c.id) }}/>)}
    {error && <p role="alert" className="avail-note bad-text">{error}</p>}
  </div>
}
