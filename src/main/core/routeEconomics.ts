import type { AgentAvailability, ModelRef } from '../../shared/types'

/** Return pressure in [0,1] below 20% remaining. A window only applies to its reported model pool. */
export function quotaPressure(ref: ModelRef, row: AgentAvailability | undefined, now: number): number {
  const words = (s: string) => s.toLowerCase().match(/[a-z0-9]+/g) ?? []
  const model = new Set(words(ref.model))
  let pressure = 0
  for (const w of row?.windows ?? []) {
    if (w.resetsAt !== undefined && w.resetsAt <= now) continue
    if (w.scope && !w.scope.toLowerCase().split(/\s+and\s+|[,/]/).some(part => {
      const terms = words(part).filter(s => s !== 'model' && s !== 'models')
      return terms.length > 0 && terms.every(s => model.has(s))
    })) continue
    pressure = Math.max(pressure, Math.min(1, (w.utilization-.8)/.2))
  }
  return pressure
}

export interface RungEstimate { first: number; retry: number; usd?: number; ms?: number }
export function cascadeEstimate(rungs: RungEstimate[]) {
  let reach = 1, usd: number | undefined = 0, ms: number | undefined = 0
  for (const [i,r] of rungs.entries()) {
    usd = usd !== undefined && r.usd !== undefined ? usd + reach*r.usd : undefined
    ms = ms !== undefined && r.ms !== undefined ? ms + reach*r.ms : undefined
    reach *= 1 - (i === 0 ? r.first : r.retry)
  }
  const success = 1-reach
  return {success, expectedSpend:usd, usdPerPass:success > 0 && usd !== undefined ? usd/success : undefined, ms}
}

export interface RouteOption { index: number; first: number; success: number; pressure: number; rework?: number; usdPerPass?: number; ms?: number }

/** Compare money only between fully priced routes. Across billing groups, use the common quality/time/quota axes. */
export function selectRoute<T extends RouteOption>(options: T[], mode: string): T {
  const quality = mode === 'quality', saver = mode === 'economy'
  const floor = Math.max(...options.map(c => c.first)) - (quality ? .04 : saver ? .18 : .12)
  const eligible = options.filter(c => c.first >= floor)
  function choose(group: T[], money: boolean) {
    const timed = group.every(c => c.ms !== undefined)
    const maxMs = Math.max(1,...group.map(c => c.ms ?? 0))
    const maxUsd = Math.max(1e-12,...group.map(c => c.usdPerPass ?? 0))
    const dimensions = (c:T) => [c.first,c.success,-c.pressure,-(c.rework ?? 0),...(money ? [-c.usdPerPass!] : []),...(timed ? [-c.ms!] : [])]
    const front = group.filter(c => !group.some(d => {
      const x = dimensions(c), y = dimensions(d)
      return y.every((v,i) => v >= x[i]) && y.some((v,i) => v > x[i])
    }))
    const score = (c:T) => c.first + .25*c.success - .30*c.pressure - .03*(c.rework ?? 0) -
      (timed ? (quality ? .02 : .10)*c.ms!/maxMs : 0) - (money ? (quality ? .025 : saver ? .75 : .22)*c.usdPerPass!/maxUsd : 0)
    return front.sort((a,b) => score(b)-score(a) || a.index-b.index)[0]
  }
  const priced = eligible.filter(c => c.usdPerPass !== undefined)
  const other = eligible.filter(c => c.usdPerPass === undefined)
  if (!priced.length) return choose(other,false)
  const paid = choose(priced,true)
  return other.length ? choose([paid,...other],false) : paid
}
