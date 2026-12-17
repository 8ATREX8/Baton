import { msg } from '../../shared/locale'
import type { AgentAvailability, ConnectionBudget, ModelConnection, Settings } from '../../shared/types'
import { billingKind } from '../../shared/billing'
import { avoidsOverage, budgetReason } from '../../shared/connectionBudget'
import { useAvailability } from './AvailabilityBar'
import { protocolNames } from './ConnectionGuide'
import { AgentAvatar } from './icons'
import './connection-budgets.css'

const number = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 8 })
const billingLabels = { get api() { return msg('API 计费') }, get subscription() { return msg('订阅') }, get local() { return msg('本地') }, get unknown() { return msg('计费方式未知') } }
const protection = {
  get 'claude-cli'() { return msg('收到付费额度信号时避开。') },
  get 'jsonl-cli'() { return msg('仅支持明确报告付费状态的适配器。') },
  get 'codex-cli'() { return msg('可在套餐窗口耗尽时避开，无法确认实际扣费。') },
  get 'antigravity-cli'() { return msg('全部已知额度组耗尽时避开，无法确认实际扣费。') }
}

function LimitField({ name, unit, row, value, onChange, focus }: {
  name: string; unit: 'USD' | 'Token'; row?: AgentAvailability; value?: number
  onChange: (limit?: number) => void; focus?: boolean
}) {
  const usd = unit === 'USD'
  const usage = row?.dailyUsage
  const unknown = usd ? usage?.unknownUsd : usage?.unknownTokens
  const used = (usd ? usage?.usd : usage?.tokens) ?? 0
  const label = usd ? msg('每日美元上限') : msg('每日 Token 上限')
  const amount = (usd ? '$' : '') + number.format(used)
  return <label className="budget-field">
    <span>{label}</span>
    <input type="number" min="0" step={usd ? 'any' : '1'} autoFocus={focus} placeholder={msg("不限")}
      aria-label={name + ' ' + label} value={value ?? ''}
      onChange={e => onChange(e.target.value === '' ? undefined : e.target.valueAsNumber)}/>
    <small>{!row ? msg('等待用量数据') : unknown ? used ? msg('已知 ') + amount + msg(' · 数据不完整') : msg('未回报完整用量')
      : msg('今日') + (usd && usage?.estimated ? msg('估算 ') : msg('已用 ')) + amount}</small>
    {value !== undefined && value > 0 && row && !unknown &&
      <progress aria-label={name + ' ' + (usd ? msg('美元') : unit) + msg('用量')} value={Math.min(1, used / value)} max={1}/>}
  </label>
}

export default function ConnectionBudgets({ connections, draft, onChange, focusBudget, legacyBudget, manage }: {
  connections: ModelConnection[]; draft: Settings; onChange: (draft: Settings) => void
  focusBudget?: string; legacyBudget: boolean; manage: () => void
}) {
  const availability = useAvailability()
  function change(id: string, patch: ConnectionBudget) {
    const budgets = { ...draft.connectionBudgets }
    const next = { ...budgets[id], ...patch }
    if (Object.values(next).every(v => v === undefined)) delete budgets[id]
    else budgets[id] = next
    onChange({ ...draft, connectionBudgets: Object.keys(budgets).length ? budgets : undefined })
  }

  return <div className="connection-budgets">
    {availability?.error && <p className="error-box" role="alert">{availability.error}</p>}
    {!connections.length && <section className="settings-card">
      <p>{msg("请先添加一个 CLI 或 API 连接。")}</p>
      <button type="button" className="btn" onClick={manage}>{msg("管理模型连接")}</button>
    </section>}
    {legacyBudget && <section className="settings-card quota-settings">
      <h3>{msg("原有 Anthropic 共享上限")}</h3>
      <label>{msg("每日合计（美元）")}<input type="number" min="0" step="any" name="claudeBudget" placeholder={msg("不限")}
        value={draft.claudeDailyBudgetUsd ?? ''} onChange={e => onChange({ ...draft, claudeDailyBudgetUsd: e.target.valueAsNumber || undefined })}/></label>
      <p className="muted">{msg("沿用旧版所有 Anthropic 连接的合计预算，与下方各连接的上限同时生效。清空后只按连接限制。")}</p>
    </section>}
    {!!connections.length && <p className="budget-help">{msg("留空不限，填 0 暂停调用。Token 按输入和输出合计，缓存不重复计算。")}</p>}
    {connections.map(c => {
      const row = availability?.rows.find(item => item.agent === c.id)
      const limit = draft.connectionBudgets?.[c.id] ?? {}
      const reason = budgetReason(limit, row?.dailyUsage)
      const tokenFirst = limit.dailyTokens != null && (limit.dailyUsd == null || limit.dailyTokens <= (row?.dailyUsage?.tokens ?? 0))
      const cli = c.protocol.endsWith('-cli')
      const kind = billingKind(c)
      const hint = protection[c.protocol as keyof typeof protection]
      return <section key={c.id} className="settings-card budget-card" aria-label={c.name + msg(' 预算')}>
        <div className="budget-heading">
          <AgentAvatar agent={c.id} connection={c} size={26}/>
          <h3 title={c.name}>{c.name}</h3>
          <small>{protocolNames[c.protocol]} · {billingLabels[kind]}</small>
        </div>
        <div className="budget-fields">
          <LimitField name={c.name} unit="USD" row={row} value={limit.dailyUsd} focus={focusBudget === c.id && !tokenFirst}
            onChange={dailyUsd => change(c.id, {dailyUsd})}/>
          <LimitField name={c.name} unit="Token" row={row} value={limit.dailyTokens} focus={focusBudget === c.id && tokenFirst}
            onChange={dailyTokens => change(c.id, {dailyTokens})}/>
        </div>
        {cli && <div className="budget-protection">
          <label className="check"><input type="checkbox" aria-label={c.name + msg(' 自动避开付费额度')}
            disabled={!hint} checked={!!hint && avoidsOverage(draft, c.id, c.protocol)}
            onChange={e => change(c.id, {avoidOverage: e.target.checked})}/>{msg("自动避开付费额度")}</label>
          <small>{hint ?? msg('当前 CLI 不报告付费状态，只能按每日上限保护。')}</small>
        </div>}
        {reason && <p role="status" className="budget-alert">{reason}</p>}
        {limit.dailyUsd !== undefined && !reason && !Object.keys(c.prices ?? {}).length &&
          <small>{msg("未配置单价。若连接不返回美元费用，将暂停后续调用。可在「模型设置」中补充单价，或只用 Token 上限。")}</small>}
      </section>
    })}
    {!!connections.length && <div className="budget-help">
      <p>{msg("只统计 Baton 收到的用量。美元取自接口回报或模型单价估算，订阅的参考费用不代表真实扣款。")}</p>
      <p>{msg("已发送的请求（含并行请求）仍可能超限。缺少所限项目的用量时，暂停后续调用，直到次日或调整该项上限。")}</p>
    </div>}
  </div>
}
