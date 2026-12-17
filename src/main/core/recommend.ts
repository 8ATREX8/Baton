import type { AgentId, BandModelStat, EscalationStat, JobInfo, LadderEstimate, ModelOption, ModelRef, Recommendation, Strategy } from '../../shared/types'
import { refKey as key } from '../../shared/retryLadder'
import { BANDS, BAND_NAMES } from '../../shared/strategyRules'
import { CONFIDENCE_LEVEL, formatRiskRange, MIN_RECOMMEND_SAMPLES, passPosterior, probabilityRange, type Moments } from '../../shared/recommendationStats'
import { buildStats } from './stats'
import { cascadeEstimate } from './routeEconomics'

const fmtMs = (ms: number) => (ms / 60_000).toFixed(2) + ' 分钟'
const usd = (cost: number) => '$' + cost.toFixed(4)
const zero = { n: 0, pass: 0 }
const tolerance = .02

interface Stage extends Moments { samples: number; usd: number; ms?: number }

// Conditional on band, predecessor and the fitted priors, distinct stage parameters are independent.
// A stage shared by two ladders is the *same* parameter. Cache each one once per band.
function stageLookup(rows: Map<string, BandModelStat>, paths: EscalationStat[]) {
  const pair = (prev: ModelRef | undefined, curr: ModelRef) => JSON.stringify([prev?.agent, prev?.model, curr.agent, curr.model])
  const directed = new Map(paths.map(p => [pair(p.from, p.to), { n:p.count, pass:p.passedAfter }]))
  const cache = new Map<string, Stage>()
  return (curr: ModelRef, prev?: ModelRef) => {
    const id = pair(prev, curr)
    const cached = cache.get(id)
    if (cached) return cached
    const row = rows.get(key(curr))
    const observed = (prev ? directed.get(id) : row?.firstPass) ?? zero
    let priorPass = 1, priorFail = prev ? 2 : 1
    if (prev && observed.n < MIN_RECOMMEND_SAMPLES && row?.retryPass) {
      // Leave this edge out of its own empirical prior. Other handoffs lend at most two
      // pseudo-observations, fading to zero at ten direct observations.
      const others = row.retryPass.n - observed.n
      if (others >= MIN_RECOMMEND_SAMPLES) {
        const strength = 2 * (1 - observed.n / MIN_RECOMMEND_SAMPLES)
        const peerPass = (row.retryPass.pass - observed.pass) / others
        priorPass += strength * peerPass
        priorFail += strength * (1 - peerPass)
      }
    }
    const { mean, variance } = passPosterior(observed, priorPass, priorFail)
    const stage = { mean:1 - mean, variance, samples:observed.n, usd:row?.avgCostUsd ?? 0, ms:row?.avgMs }
    cache.set(id,stage)
    return stage
  }
}

// For independent X,Y, Var(XY) = Var(X)Var(Y) + Var(X)E[Y]² + Var(Y)E[X]².
function product(stages: Moments[]): Moments {
  let mean = 1, variance = 0
  for (const s of stages) {
    variance = variance * (s.variance + s.mean ** 2) + mean ** 2 * s.variance
    mean *= s.mean
  }
  return { mean, variance }
}

function estimate(ladder: ModelRef[], stages: Stage[]): LadderEstimate {
  const risk = product(stages)
  // Historical IPC expresses spend in Claude-only list-price units.
  const costs = cascadeEstimate(stages.map(s => ({first:1-s.mean, retry:1-s.mean, usd:s.usd, ms:s.ms})))
  return { ladder:[...ladder], pFailAll:risk.mean, pFailAllRange:probabilityRange(risk), confidenceLevel:CONFIDENCE_LEVEL,
    expMs:costs.ms, expClaudeUsd:costs.expectedSpend!, minFirstSamples:stages[0].samples,
    ...(stages.length > 1 && { minRetrySamples:Math.min(...stages.slice(1).map(s=>s.samples)) }),
    minSamples:Math.min(...stages.map(s=>s.samples)) }
}

// Paired difference D = S(A-B): S contains shared stages, A and B the two independent remainders.
// Cantelli bounds P(D > .02) by .10 if E[D] + 3 SD[D] <= .02. No normal approximation or sampling.
function passesRiskGate(next: Stage[], current: Stage[], difference: number) {
  const removed = current.filter(s => !next.includes(s))
  if (!removed.length) return true // adding stages can only decrease failure for every draw
  const shared = product(current.filter(s => next.includes(s)))
  const a = product(next.filter(s => !current.includes(s))), b = product(removed)
  const variance = (shared.mean ** 2 + shared.variance) * (a.variance + b.variance) + shared.variance * (a.mean-b.mean) ** 2
  return difference + 3 * Math.sqrt(variance) <= tolerance
}

function describe(e: LadderEstimate) {
  const retries = e.minRetrySamples === undefined ? '' : '，最少定向接手 ' + e.minRetrySamples + ' 次'
  return (100 * e.pFailAll).toFixed(1) + '%（90% 保守区间 ' + formatRiskRange(e.pFailAllRange!) +
    '，首级样本 ' + e.minFirstSamples + ' 次' + retries + '）'
}

export function recommend(jobs: JobInfo[], strategy: Strategy, optimizeFor: 'claude' | 'time',
  modelOptions: Record<AgentId, ModelOption[]>, now = Date.now()): Recommendation[] {
  const report = buildStats(jobs.filter(j => j.mode === 'auto'), { sinceDays: 90 }, now)
  const models = new Map(Object.entries(modelOptions).flatMap(([agent, options]) =>
    options.map(o => [key({agent,model:o.id}), o] as const)))
  return BANDS.map(band => {
    const samples = new Map(report.byBandModel.filter(r => r.band === band).map(r => [key(r.ref), r]))
    const stage = stageLookup(samples, report.escalations.filter(p=>p.band === band))
    const ladder = strategy.ladders[band]
    const currentStages = ladder.map((ref,i)=>stage(ref, ladder[i-1]))
    const current = estimate(ladder,currentStages)
    const base = { strategyId: strategy.id, band, current }
    const keep = (reason: string) => ({ ...base, reason: reason + ' 当前阶梯全部失败概率预计为 ' + describe(current) + '。' })
    const sampleCount = (row: BandModelStat | undefined, first: boolean) => (first ? row?.firstPass.n : row?.retryPass?.n) ?? 0
    for (const [i,ref] of ladder.entries()) {
      const n = sampleCount(samples.get(key(ref)), i === 0)
      if (n < MIN_RECOMMEND_SAMPLES) return keep((models.get(key(ref))?.label ?? ref.model) +
        (i === 0 ? ' 在该档首次尝试只有 ' : ' 在该档质量失败后接手只有 ') + n + ' 次记录，至少需要 ' + MIN_RECOMMEND_SAMPLES + ' 次。')
    }
    if (optimizeFor === 'time' && current.expMs === undefined) return keep('当前阶梯缺少完整尝试的耗时记录。')
    if (optimizeFor === 'claude' && current.ladder.some(r => samples.get(key(r))?.avgCostUsd === undefined))
      return keep('当前阶梯缺少可用于比较的 Claude 费用记录。')

    const candidates = [...samples.values()].filter(s => models.has(key(s.ref)) &&
      (optimizeFor === 'time' ? s.avgMs !== undefined : s.avgCostUsd !== undefined))
    const primary = (e: LadderEstimate) => optimizeFor === 'time' ? e.expMs ?? Infinity : e.expClaudeUsd
    const secondary = (e: LadderEstimate) => optimizeFor === 'time' ? e.expClaudeUsd : e.expMs ?? Infinity
    let best = current, uncertain = false
    function search(prefix: ModelRef[], stages: Stage[]) {
      for (const row of candidates) {
        const next = row.ref
        if (prefix.includes(next) || sampleCount(row, !prefix.length) < MIN_RECOMMEND_SAMPLES) continue
        const refs = [...prefix,next], rungs = [...stages,stage(next,prefix.at(-1))]
        if (models.get(key(next))?.tier === 'strong') {
          const e = estimate(refs,rungs)
          if (e.pFailAll <= current.pFailAll + tolerance &&
              (primary(e) < primary(best) || primary(e) === primary(best) && secondary(e) < secondary(best))) {
            if (passesRiskGate(rungs,currentStages,e.pFailAll-current.pFailAll)) best = e
            else if (primary(e) <= primary(current) * .9) uncertain = true
          }
        }
        if (refs.length < 4) search(refs,rungs)
      }
    }
    search([],[])
    if (primary(current) === 0 || primary(best) >= primary(current) || primary(best) > primary(current) * .9) {
      if (uncertain) return keep('候选阶梯的点估计满足要求，但现有样本不足以确认失败概率增幅在 2 个百分点以内。')
      const sparse = candidates.find(row => row.firstPass.n < MIN_RECOMMEND_SAMPLES)
      const why = sparse ? models.get(key(sparse.ref))!.label + ' 首次尝试只有 ' + sparse.firstPass.n +
        ' 次记录，至少需要 ' + MIN_RECOMMEND_SAMPLES + ' 次才能作为首级候选。' : ''
      return keep(BAND_NAMES[band] + '档暂无兼顾失败风险、且使主要目标改善至少 10% 的阶梯。' + why)
    }
    const fmt = optimizeFor === 'time' ? fmtMs : usd
    const first = samples.get(key(best.ladder[0]))!
    return { ...base, suggested: best, reason: BAND_NAMES[band] + '档建议由 ' + models.get(key(first.ref))!.label +
      ' 先执行，历史首次通过 ' + first.firstPass.pass + '/' + first.firstPass.n +
      '。预计' + (optimizeFor === 'time' ? '耗时' : 'Claude 花费') + '从 ' + fmt(primary(current)) + ' 降至 ' + fmt(primary(best)) +
      '，全部失败概率预计从 ' + describe(current) + ' 变为 ' + describe(best) + '。' }
  })
}
