import { msg, displayLabel } from './locale'
import { defaultModels } from './modelReasoning'
import { providerName } from './providers'
import { CONNECTION_LEVELS, type Band, type Difficulty, type ModelOption, type ModelRef, type Strategy, type TaskType } from './types'

export const DEFAULT_STRATEGY_ID = 'balanced'
export const PROVIDER_FIRST = 'provider-first'
export const AUTO_PRESET_IDS = [DEFAULT_STRATEGY_ID, 'quality', PROVIDER_FIRST, 'economy']
// IPC returns preset metadata in the host language. Custom names and descriptions are user data.
export function presetText(id: string, text: string): string {
  if (!AUTO_PRESET_IDS.includes(id)) return text
  for (const prefix of ['仅使用 · ', '供应商优先 · '] as const) {
    if (text.startsWith(prefix)) return msg(prefix) + displayLabel(text.slice(prefix.length))
  }
  return displayLabel(text)
}

export function bandFor(type: TaskType, difficulty: Difficulty): Band {
  if (type === 'design' && difficulty >= 3) return 'design'
  if (difficulty <= 2) return 'easy'
  return difficulty === 3 ? 'medium' : 'hard'
}
type Catalog = Record<string, ModelOption[]>
type Candidate = { ref: ModelRef; provider: string; rank: number }

export const NO_DISPATCH_MODELS = '没有可参与自动派单的模型。请前往「模型设置」打开「参与自动派单」，或切换到聊天。'

export function dispatchCatalog(options: Catalog): Catalog {
  return Object.fromEntries(Object.entries(options).map(([id, models]) => [id, models.filter(model => model.dispatchable !== false)]))
}

export function dispatchEligible(options: Catalog, ref?: ModelRef) {
  return !!ref && Object.hasOwn(options, ref.agent) && options[ref.agent].some(m => m.id === ref.model && m.dispatchable !== false)
}

export function enabledProviders(options: Catalog) {
  return [...new Set(Object.entries(options).flatMap(([agent, models]) => models.length ? [models[0].provider ?? agent] : []))]
}

/** Three-tier connections use ranks 1, 3 and 5 on the common five-tier scale. */
export function modelRank(model: ModelOption) {
  if (model.level && model.level !== 'single') return CONNECTION_LEVELS[5].indexOf(model.level) + 1
  return model.tier === 'strong' ? 5 : model.tier === 'cheap' ? 1 : 3
}

/** Higher tiers satisfy a missing target before any lower tier. */
function distance(rank: number, target: number) {
  return rank >= target ? rank - target : 5 + target - rank
}

function atTier(pool: Candidate[], target: number) {
  const at = pool.reduce((best, c) => distance(c.rank, target) < distance(best.rank, target) ? c : best).rank
  return pool.filter(c => c.rank === at)
}

export function dispatchPresets(options: Catalog, preferredProvider?: string, providerOnly = false): Strategy[] {
  const connections = Object.entries(options).filter(([, models]) => models.length).map(([agent, models]) =>
    defaultModels(models).map(m => ({ ref: { agent, model: m.id }, provider: m.provider ?? agent, rank: modelRank(m) })))
  const pool = connections.flat()
  if (!pool.length) return []
  const preferred = preferredProvider || connections[0][0].provider

  function create(id: string, name: string, description: string, priority?: string): Strategy {
    const quality = id === 'quality'
    const pick = (choices: Candidate[], used = new Set<string>()) => choices.find(c => c.provider === priority) ??
      choices.find(c => !used.has(c.provider)) ?? choices[0]
    const ladder = (...targets: number[]) => {
      const steps: Candidate[] = []
      const used = new Set<string>()
      for (const target of targets) {
        const choices = atTier(pool, target)
        if (steps.at(-1)?.rank === choices[0].rank) continue
        const next = pick(choices, used)
        steps.push(next)
        used.add(next.provider)
      }
      const alternate = (step: Candidate) => pool.find(c => c.rank === step.rank && c.provider !== step.provider)
      // With a preferred supplier, try its affordable same-tier alternate before escalating.
      const firstBackup = priority ? alternate(steps[0]) : undefined
      const last = steps[steps.length - 1]
      const backup = firstBackup ?? alternate(last) ?? pool.find(c => c.rank === last.rank && c !== last)
      if (backup && (steps.length < 4 || firstBackup || used.size === 1)) {
        if (steps.length === 4) steps.splice(2, 1)
        steps.splice(firstBackup ? 1 : steps.length, 0, backup)
      }
      return steps.map(c => c.ref)
    }
    const reviewerTier = quality ? 5 : 3
    const reviewer = pick(atTier(pool, reviewerTier)).ref
    const alternates = connections.map(c => atTier(c, reviewerTier)[0]).filter(c => c.ref.agent !== reviewer.agent)
      .sort((a, b) => distance(a.rank, reviewerTier) - distance(b.rank, reviewerTier))
    return { id, name, description, familyEfforts:true, planner: pick(atTier(pool, 5)).ref, reviewer, reviewers: [reviewer, ...alternates.map(c => c.ref)],
      ladders: { easy: quality ? ladder(3, 4, 5) : ladder(1, 2, 3, 5), medium: quality ? ladder(4, 5) : ladder(3, 4, 5),
        hard: quality ? ladder(5) : ladder(4, 5), design: ladder(5) } }
  }
  const hasPreferred = pool.some(c => c.provider === preferred)
  if (providerOnly) {
    const normal = dispatchPresets(options, preferred).filter(s => s.id !== PROVIDER_FIRST)
    const allowed = Object.fromEntries(Object.entries(options).map(([id, models]) => [id, models.filter(m => (m.provider ?? id) === preferred)]))
    const strict = dispatchPresets(allowed, preferred).find(s => s.id === PROVIDER_FIRST)
    if (strict) normal.push({ ...strict, allowedProvider:preferred, name:msg('仅使用 · ') + providerName(preferred, options), description:msg('规划、执行、验收和备用模型限于此供应商。') })
    return normal
  }
  return [
    create(DEFAULT_STRATEGY_ID, msg('均衡'), msg('简单任务从低档开始，难题从高档开始。同档可用时，升级会兼顾其他供应商。')),
    create('quality', msg('质量优先'), msg('简单任务从中档开始，难题、设计和验收优先用最高档。')),
    create(PROVIDER_FIRST, msg('供应商优先 · ') + providerName(preferred, options), hasPreferred
      ? msg('同档优先使用所选供应商，缺少该档时由其他供应商补位。')
      : msg('这个供应商目前没有启用的模型，暂按均衡规则派单。'), hasPreferred ? preferred : undefined),
    create('economy',msg('省钱'),msg('在质量达标的阶梯中优先选择每项通过任务预计费用较低的方案。'))
  ]
}
