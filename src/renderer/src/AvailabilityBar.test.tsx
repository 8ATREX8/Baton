import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AgentAvailability, ModelConnection } from '../../shared/types'
import { setDisplayLocale } from '../../shared/locale'
import AvailabilityBar, { AvailabilityContext, useBudgetNotice, watchAvailability } from './AvailabilityBar'

const connections: ModelConnection[] = [
  { id: 'claude-work', name: 'Claude', protocol: 'claude-cli', provider: 'anthropic', tierCount: 1, models: [] },
  { id: 'codex-work', name: 'Codex', protocol: 'codex-cli', provider: 'openai', tierCount: 1, models: [] },
  { id: 'lab', name: '实验室 CLI', protocol: 'jsonl-cli', provider: 'lab', tierCount: 1, models: [] }
]
const fiveHourReset = 1795022400000, sevenDayReset = 1795176000000
const now = fiveHourReset - 3_600_000
const claude: AgentAvailability = { agent: 'claude-work', state: 'ok', todayCostUsd: 0.25, budgetUsd: 2, windows: [
  { name: 'five_hour', utilization: 0.39, resetsAt: fiveHourReset },
  { name: 'seven_day', utilization: 0.18, resetsAt: sevenDayReset }
] }
const codex = { agent: 'codex-work', state: 'ok' as const, windows: [
  { name: 'primary', windowDurationMins: 300, utilization: 0.42, resetsAt: fiveHourReset },
  { name: 'secondary', windowDurationMins: 10080, utilization: 0.73, resetsAt: sevenDayReset }
] }
const labReset = now + 15 * 60_000
const lab = { agent: 'lab', state: 'ok' as const, windows: [
  { name: '实验窗口', windowDurationMins: 15, utilization: 0.125, resetsAt: labReset }
] }
beforeEach(() => { vi.spyOn(Date, 'now').mockReturnValue(now) })
afterEach(() => { setDisplayLocale('zh-CN'); vi.restoreAllMocks(); vi.unstubAllGlobals() })

function render(rows: AgentAvailability[]) {
  return renderToStaticMarkup(<AvailabilityContext.Provider value={{ connections, rows, checked: true, error: '', update: vi.fn() }}>
    <AvailabilityBar editBudget={vi.fn()}/>
  </AvailabilityContext.Provider>)
}

it('keeps system reset timestamps by default and formats them in English on request', () => {
  // Windows Node may ignore LANG. Model an English host even on a Chinese workstation.
  const original = Date.prototype.toLocaleString
  vi.spyOn(Date.prototype, 'toLocaleString').mockImplementation(function (this: Date, locale, options) {
    return original.call(this, locale ?? 'en-US', options)
  })
  const reset = new Date(fiveHourReset)
  expect(render([claude])).toContain(original.call(reset, 'en-US') + ' 重置')
  try {
    setDisplayLocale('en')
    const html = render([claude])
    expect(html).toContain(original.call(reset, 'en') + ' reset')
    expect(html).toContain('Refresh quota')
  } finally {
    setDisplayLocale('zh-CN')
  }
})

it('preserves Claude window names, used fractions, local resets and the separate daily budget', () => {
  const html = render([claude])
  expect(html).toContain('Claude · 可用')
  const windows = html.split('class="avail-window"').slice(1)
  expect(windows).toHaveLength(2)
  for (const [i, [name, used, left]] of [['5 小时','39%','61%'],['7 天','18%','82%']].entries()) {
    expect(windows[i]).toContain(name + '剩余额度')
    expect(windows[i]).toContain('已用 ' + used)
    expect(windows[i]).toContain('剩余 ' + left)
    expect(Number(windows[i].match(/<progress[^>]*value="([^"]+)"/)?.[1])).toBeCloseTo(parseFloat(left) / 100)
  }
  expect(html).toContain('最低剩余 61% · 5 小时')
  for (const reset of [fiveHourReset, sevenDayReset]) expect(html).toContain(new Date(reset).toLocaleString() + ' 重置')
  expect(html).toContain('今日费用 $0.2500 / $2')
})

it('renders Codex and an additional registered CLI from their reported windows and durations', () => {
  const html = render([codex, lab, { agent: 'removed', state: 'ok', windows: [{ name: '旧连接窗口', utilization: 1 }] }])
  expect(html).toContain('Codex · 可用')
  expect(html).toContain('最低剩余 27% · 7 天')
  expect(html).toContain('实验室 CLI · 可用')
  expect(html).toContain('实验窗口（15 分钟）剩余额度')
  const windows = html.split('class="avail-window"').slice(1)
  expect(windows).toHaveLength(3)
  for (const [i, reset] of [fiveHourReset, sevenDayReset, labReset].entries()) {
    expect(windows[i]).toContain(new Date(reset).toLocaleString() + ' 重置')
    expect(windows[i]).toContain('剩余 ' + ['58%','27%','87.5%'][i])
  }
  expect(html).not.toContain('旧连接窗口')
})

it.each(['before', 'after'])('keeps pushed windows when the empty initial read finishes %s the updates', async order => {
  let finishRead!: (rows: AgentAvailability[]) => void, push!: (rows: AgentAvailability[]) => void
  const firstRead = new Promise<AgentAvailability[]>(resolve => { finishRead = resolve })
  const off = vi.fn(), error = vi.fn(), checked = vi.fn()
  vi.stubGlobal('window', { baton: {
    getAvailability: () => firstRead,
    onAvailability: (listener: typeof push) => { push = listener; return off }
  } })
  let html = render([])
  const stop = watchAvailability(rows => { html = render(rows) }, checked, error)
  if (order === 'before') { finishRead([]); await firstRead }
  expect(html).not.toContain('<progress')
  push([claude])
  expect(html).toContain('剩余 61%')
  push([claude, codex])
  expect(html).toContain('剩余 58%')
  push([claude, codex, lab])
  if (order === 'after') {
    expect(checked).not.toHaveBeenCalled()
    finishRead([])
    await firstRead
  }
  expect(checked).toHaveBeenCalledOnce()
  expect(html).toContain('剩余 87.5%')
  expect(html.match(/<progress/g)).toHaveLength(5)
  push([{ agent: 'codex-work', state: 'ok' }])
  expect(html).toContain('等待读数')
  expect(html).not.toContain('<progress')
  expect(error).not.toHaveBeenCalled()
  stop()
  expect(off).toHaveBeenCalledOnce()
})

it('shows the tighter remaining daily budget without replacing a provider plan reading', () => {
  const limits = {dailyUsd:0.1, dailyTokens:1000}
  const usage = {usd:0.02,tokens:750}
  const html = render([{...lab, windows:[],dailyLimit:limits,dailyUsage:usage}])
  expect(html).toContain('预算剩余 25%')
  expect(html).toContain('今日 Token 750 / 1,000')
  expect(render([{...lab,dailyLimit:limits,dailyUsage:usage}])).toContain('剩余 87.5%')
})

it('shows unknown quota for absent, empty or expired windows and drops an expired window beside a live one', () => {
  expect(render([])).not.toMatch(/(?:已用|剩余) [\d.]+%|<progress/)
  const expired = { name: 'expired', utilization: 1, resetsAt: now }
  for (const windows of [undefined, [], [expired]]) {
    const html = render([{ agent: 'codex-work', state: 'ok', windows }])
    expect(html).toContain('等待读数')
    expect(html).not.toMatch(/(?:已用|剩余) [\d.]+%|<progress|expired/)
  }
  const html = render([{ agent: 'lab', state: 'ok', windows: [expired, { name: 'live', utilization: 0 }] }])
  expect(html).toContain('live剩余额度')
  expect(html).toContain('剩余 100%')
  expect(html).not.toContain('expired')
})

it.each([undefined, null, NaN, -0.1, 1.1])('keeps the known reset when utilization is invalid (%s)', utilization => {
  const html = render([{ agent: 'lab', state: 'ok', windows: [
    { name: 'partial', utilization: utilization as number, resetsAt: fiveHourReset }
  ] }])
  expect(html).toContain('未提供比例')
  expect(html).not.toMatch(/(?:已用|剩余) [\d.]+%|<progress/)
  expect(html).toContain(new Date(fiveHourReset).toLocaleString() + ' 重置')
})

it('keeps an unsuccessful initial login check outstanding after a quota push', async () => {
  let fail!: (reason: Error) => void, push!: (rows: AgentAvailability[]) => void
  const read = new Promise<AgentAvailability[]>((_, reject) => { fail = reject })
  vi.stubGlobal('window', { baton: {
    getAvailability: () => read,
    onAvailability: (listener: typeof push) => { push = listener; return () => {} }
  } })
  const receive = vi.fn(), checked = vi.fn(), error = vi.fn()
  const stop = watchAvailability(receive, checked, error)
  push([codex])
  fail(new Error('登录检查中断'))
  await read.catch(() => {})
  expect(receive).toHaveBeenLastCalledWith([codex])
  expect(error).toHaveBeenCalledWith('登录检查中断')
  expect(checked).not.toHaveBeenCalled()
  stop()
  push([])
  expect(receive).toHaveBeenCalledTimes(1)
})

it('keeps reported zero and full usage distinct and never uses the scheduling backoff as a window reset', () => {
  const html = render([{ agent: 'codex-work', state: 'blocked', until: sevenDayReset, windows: [
    { name: 'primary', utilization: 0 }, { name: 'secondary', utilization: 1, resetsAt: fiveHourReset }
  ] }])
  const [primary, secondary] = html.split('class="avail-window"').slice(1)
  expect(primary).toContain('primary剩余额度')
  expect(primary).toContain('剩余 100%')
  expect(primary).toContain('value="1"')
  expect(secondary).toContain('secondary剩余额度')
  expect(secondary).toContain('剩余 0%')
  expect(secondary).toContain('value="0"')
  expect(html).toContain('未提供重置时间')
  expect(html).toContain(new Date(fiveHourReset).toLocaleString() + ' 重置')
  expect(html).not.toContain(new Date(sevenDayReset).toLocaleString() + ' 重置')
})

it('shows all registered connections and distinguishes a failed refresh, no reported quota, and work in progress', () => {
  const html = render([{ ...claude, quotaRead:'failed' }, { agent:'codex-work', state:'ok', quotaRead:'loading' },
    { agent:'lab', state:'ok', quotaRead:'empty' }])
  expect(html.match(/class="avail-row /g)).toHaveLength(3)
  expect(html).toContain('本次读取失败，以下为上次有效读数。')
  expect(html).toContain('剩余 61%')
  expect(html).toContain('读取中')
  expect(html).toContain('未提供额度')
  expect(render([{ agent:'lab', state:'ok', quotaRead:'failed' }])).toContain('读取失败')
  expect(render([]).match(/class="avail-row /g)).toHaveLength(3)
})

it('labels the limiting pool in the summary and retains separate windows for the same duration', () => {
  const html = render([{ agent:'lab', state:'ok', windows:[
    { scope:'Gemini Models', name:'Gemini Models · weekly', utilization:.009489, windowDurationMins:10080 },
    { scope:'Other Models', name:'Other Models · weekly', utilization:0, windowDurationMins:10080 }
  ] }])
  expect(html).toContain('最低剩余 99.05% · Gemini Models · 7 天')
  expect(html).toContain('<h4>Gemini Models</h4>')
  expect(html).toContain('<h4>Other Models</h4>')
  expect(html.match(/7 天剩余额度/g)).toHaveLength(2)
})

it('localizes host reasons in both the quota detail and budget notice without translating provider text', () => {
  const row: AgentAvailability = { agent: 'claude-work', state: 'budget', reason: '预算已用完' }
  function Notice() { return useBudgetNotice(row.agent) ?? null }
  const notice = (editBudget?: () => void) => renderToStaticMarkup(
    <AvailabilityContext.Provider value={{ connections, rows:[row], checked:true, error:'', update:vi.fn(), editBudget }}>
      <Notice/>
    </AvailabilityContext.Provider>)
  setDisplayLocale('en')
  expect(render([row])).toContain('Budget exhausted')
  expect(notice()).toContain('Claude · Budget exhausted. Switch connections.')
  expect(notice(vi.fn()).replace(/<[^>]*>/g, '')).toBe('Claude · Budget exhausted. Switch connections or adjust budget.')
  for (const reason of ['正在使用付费额度', '额度已用尽', '套餐额度已用尽，按设置自动避开', '已达每日 Token 上限',
    '请在 Claude 登录窗口完成授权', '连接不可用']) {
    expect(render([{ ...row, reason }])).not.toContain(reason)
  }
  expect(render([{ ...row, state:'rate-limited', reason:'请求限流 · 用户原文' }])).toContain('Rate limited · 用户原文')
  expect(render([{ ...row, state:'blocked', reason:'文件' }])).toContain('文件')
  setDisplayLocale('zh-CN')
  expect(notice()).toContain('Claude · 预算已用完。可切换连接。')
})
