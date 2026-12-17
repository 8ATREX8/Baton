import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import type { Settings } from '../../shared/types'
import { canUseConnection, validateBudgets } from '../../shared/connectionBudget'
import { SettingsStore } from '../settings'
import { AvailabilityStore } from './quota'
import { parseClaude } from './agents/claude'
import { jsonlEvents } from './agents/jsonl'
import { nextMidnight } from './dailyUsage'

const connections = [
  {id:'first', provider:'anthropic', protocol:'claude-cli'},
  {id:'second', provider:'anthropic', protocol:'claude-cli'},
  {id:'api', provider:'anthropic', protocol:'anthropic-api'},
  {id:'codex', provider:'openai', protocol:'codex-cli'},
  {id:'agy', provider:'google', protocol:'antigravity-cli'}
]
let dir: string, now: number, settings: Settings, store: AvailabilityStore
function open() {
  return new AvailabilityStore(dir, () => settings, () => 0, undefined, () => now, () => connections)
}
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'baton-budget-'))
  now = new Date(2026, 11, 13, 14).getTime()
  settings = new SettingsStore(dir).get()
  store = open()
})
afterEach(() => {
  store.dispose()
  rmSync(dir, {recursive:true, force:true})
})

it('round-trips independent settings including an explicit zero and the legacy shared protection', () => {
  const data = new SettingsStore(dir)
  const connectionBudgets = {first:{dailyUsd:0.25, dailyTokens:2500, avoidOverage:false}, api:{dailyTokens:0}}
  data.save({...settings, connectionBudgets, claudeDailyBudgetUsd:6})
  connectionBudgets.first.dailyTokens = 9999
  expect(data.get().connectionBudgets?.first.dailyTokens).toBe(2500)
  settings = new SettingsStore(dir).get()
  expect(settings).toMatchObject({claudeDailyBudgetUsd:6, connectionBudgets:{
    first:{dailyUsd:0.25, dailyTokens:2500, avoidOverage:false}, api:{dailyTokens:0}
  }})
  expect(() => store.budgetFor('api').check()).toThrow('Token')
  expect(store.unavailable('api')?.until).toBeUndefined()
  expect(() => data.save({...settings, connectionBudgets:{first:{dailyUsd:-1}}})).toThrow('美元')
  for (const dailyTokens of [-1, 0.1, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1, '100'])
    expect(() => validateBudgets({api:{dailyTokens}})).toThrow('Token')
  for (const invalid of [{first:{dailyUsd:Infinity}}, {first:{avoidOverage:1}}, {constructor:{}}, {'bad/path':{}}, {api:{unknown:true}}])
    expect(() => validateBudgets(invalid)).toThrow()
  expect(new SettingsStore(dir).get().connectionBudgets).toEqual(settings.connectionBudgets)
})

it('counts normalized cached tokens only once, persists until local midnight and cannot refund by clearing a block', () => {
  settings.connectionBudgets = {first:{dailyTokens:100, dailyUsd:1}, second:{dailyTokens:100}, api:{dailyUsd:0.3}}
  const first = store.budgetFor('first'), api = store.budgetFor('api')
  first.record({inputTokens:80, cacheReadTokens:50, outputTokens:19, costUsd:0.15})
  first.check()
  first.record({inputTokens:0, outputTokens:1, costUsd:0.05})
  api.record({inputTokens:9, outputTokens:1, costUsd:0.1}, true)
  api.check()
  api.record({inputTokens:1, outputTokens:2, costUsd:0.2})
  store.clearBlock('first')
  expect(() => first.check()).toThrow('每日 Token')
  expect(() => api.check()).toThrow('每日美元')
  expect(store.unavailable('second')).toBeUndefined()
  store.dispose()
  store = open()
  const midnight = nextMidnight(now)
  expect(store.unavailable('first')).toMatchObject({state:'budget', until:midnight, dailyUsage:{tokens:100, usd:0.2}})
  expect(store.unavailable('api')?.dailyUsage).toMatchObject({tokens:13, estimated:true})
  now = midnight
  expect(store.list().every(row => row.state === 'ok' && !row.dailyUsage)).toBe(true)
  store.budgetFor('first').record({inputTokens:2, outputTokens:1, costUsd:0.01})
  expect(store.list()[0].dailyUsage?.tokens).toBe(3)
})

it('attributes an in-flight receipt to the same ID after credential rotation, but stops the stale tool loop', () => {
  settings.connectionBudgets = {api:{dailyTokens:2}}
  let credentialRevision = 'one'
  const reopen = () => {
    store.dispose()
    store = new AvailabilityStore(dir, () => settings, () => 0, undefined, () => now,
      () => [{id:'api', provider:'anthropic', protocol:'anthropic-api', credentialRevision}])
  }
  reopen()
  const meter = store.budgetFor('api')
  meter.record({inputTokens:1, outputTokens:0, costUsd:0.01})
  meter.check()
  credentialRevision = 'two'
  store.refresh()
  meter.record({inputTokens:0, outputTokens:1, costUsd:0.02})
  expect(store.list()[0].dailyUsage).toMatchObject({tokens:2, usd:0.03})
  expect(() => meter.check()).toThrow('连接已变更')
  reopen()
  expect(() => store.budgetFor('api').check()).toThrow('每日 Token')
})

it('retains receipts from before a limit was set and fails closed only for missing metrics with an active limit', () => {
  const meter = store.budgetFor('first')
  meter.record({inputTokens:10, outputTokens:10})
  meter.check()
  settings.connectionBudgets = {first:{dailyUsd:10}}
  expect(() => meter.check()).toThrow('费用不完整')
  settings.connectionBudgets.first = {dailyTokens:21}
  meter.check()
  meter.record({inputTokens:0, costUsd:0})
  expect(() => meter.check()).toThrow('Token 用量不完整')
  delete settings.connectionBudgets.first
  meter.check()
})

it('applies each CLI paid-mode choice at both ranking and invocation, without relaxing an actual provider refusal', () => {
  settings.avoidClaudeOverage = false
  settings.connectionBudgets = {first:{avoidOverage:true}, second:{avoidOverage:false}}
  for (const agent of ['first','second']) store.observe({kind:'limit', agent, status:'allowed', overage:true, windows:[]})
  expect(canUseConnection(store.list()[0], true)).toBe(false)
  expect(canUseConnection(store.list()[1], false)).toBe(true)
  expect(() => store.budgetFor('first').check()).toThrow('付费额度')
  store.budgetFor('second').check()
  store.observe({kind:'limit',agent:'second',status:'rejected',windows:[]})
  expect(store.unavailable('second')?.state).toBe('blocked')
})

it('protects an explicit paid-mode signal without trusting a free-text notice, a reported agent id or a string boolean', () => {
  const [paid] = parseClaude({type:'rate_limit_event',rate_limit_info:{status:'allowed_warning',overageInUse:true}})
  if (paid?.kind !== 'limit') throw Error('missing paid-mode signal')
  store.observe({...paid,agent:'second'})
  expect(store.unavailable('second')?.state).toBe('overage')
  expect(jsonlEvents({type:'quota',overage:'true'},'test')).toEqual([])
  expect(jsonlEvents({type:'quota',overage:true,agent:'unrelated'},'test')).toEqual([
    {kind:'limit',agent:'test',overage:true,windows:[]}
  ])
})

it('distinguishes low quota, a fully exhausted subscription, separate pools and a paid signal', () => {
  const reset = now + 120000
  const full = {name:'primary', utilization:1, resetsAt:reset}
  const low = {...full, utilization:0.999}
  store.observe({kind:'limit', agent:'codex', windows:[low]})
  expect(store.unavailable('codex')).toBeUndefined()
  store.observe({kind:'limit', agent:'codex', windows:[full]})
  expect(store.unavailable('codex')).toMatchObject({state:'blocked', avoidingExhaustion:true, until:reset})
  store.observe({kind:'limit', agent:'agy', windows:[{...full,scope:'A'},{...low,scope:'B'}]})
  expect(store.unavailable('agy')).toBeUndefined()
  store.observe({kind:'limit', agent:'agy', windows:[{...full,scope:'A'},{...full,scope:'B',resetsAt:reset+30000}]})
  expect(store.unavailable('agy')?.state).toBe('blocked')
  settings.connectionBudgets = {agy:{avoidOverage:false}}
  expect(store.unavailable('agy')).toBeUndefined()
  now = reset
  expect(store.unavailable('codex')).toBeUndefined()
  settings.connectionBudgets.agy = {avoidOverage:true}
  expect(store.unavailable('agy')).toBeUndefined()
})
