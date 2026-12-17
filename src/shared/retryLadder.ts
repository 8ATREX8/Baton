import { modelRank } from './dispatchPresets'
import { isEffort, modelReasoning } from './modelReasoning'
import type { ModelOption, ModelRef, Strategy } from './types'

export const refKey = (r:ModelRef) => JSON.stringify([r.agent,r.model])

function removedEffortFamily(ref:ModelRef, models:ModelOption[]) {
  const encoded = modelReasoning({id:ref.model,label:ref.model},models[0]?.protocol)
  if (encoded) return encoded.model
  const parts = /^(.+)@([^@]+)@*$/.exec(ref.model)
  if (!parts || !isEffort(parts[2])) return
  // Non-Codex protocols can use @ in literal IDs. Require a surviving
  // catalog variant with the generated selector syntax for this exact family.
  if (models.some(m => m.reasoning?.model === parts[1] && !m.reasoning.effortInId &&
      m.id.startsWith(parts[1] + '@'))) return parts[1]
}

export function retryConstraints(strategy:Strategy, base:ModelRef[], catalog:Record<string,ModelOption[]>, savedFloor?:number) {
  const option = (r:ModelRef) => catalog[r.agent]?.find(m => m.id === r.model)
  const start = base.map(option).find(m => !!m)
  const floorRank = savedFloor ?? (start && modelRank(start))
  const family = (r:ModelRef) => {
    const m = option(r)
    const reasoning = m && modelReasoning(m,m.protocol)
    return refKey({agent:r.agent,model:reasoning?.model ?? r.model})
  }
  const locks = new Map<string,Set<string>>()
  // Older strategy snapshots can carry explicit effort pins.
  for (const r of strategy.familyEfforts && !strategy.custom ? [] : base) {
    const m = option(r)
    const reasoning = m && modelReasoning(m,m.protocol)
    // Native Antigravity presets already used a concrete ID as their family representative.
    if (reasoning?.effortInId) continue
    const model = m ? reasoning?.model : removedEffortFamily(r,catalog[r.agent] ?? [])
    if (!model) continue
    const f = refKey({agent:r.agent,model}), ids = locks.get(f) ?? new Set<string>()
    ids.add(r.model)
    locks.set(f,ids)
  }
  const rank = (r:ModelRef) => {
    const m = option(r)
    return m ? modelRank(m) : 0
  }
  const withinScope = (r:ModelRef) => {
    const m = option(r), pinned = locks.get(family(r))
    return !!m && (!strategy.allowedProvider || (m.provider ?? r.agent) === strategy.allowedProvider) &&
      (!strategy.id.startsWith('connection-') || strategy.id === 'connection-' + r.agent) &&
      (!pinned || pinned.has(r.model))
  }
  const eligible = (r:ModelRef) => floorRank !== undefined && rank(r) >= floorRank && withinScope(r)
  return {rank,family,eligible,withinScope,floorRank}
}

/** Public and local selection share the same escalation, including unscored higher strategy rungs. */
export function buildRetryLadder(first:ModelRef, ranked:ModelRef[], base:ModelRef[],
  policy:ReturnType<typeof retryConstraints>, score:(r:ModelRef) => number | undefined) {
  if (!policy.eligible(first)) return []
  const start = policy.rank(first), firstScore = score(first)
  const seen = new Set<string>()
  const originalFallbacks = base.filter(r => policy.rank(r) > start ||
    (policy.rank(r) === start && start >= 4 && score(r) === undefined))
  const rungs = [first,...ranked,...originalFallbacks].flatMap(ref => {
    const rank = policy.rank(ref), family = policy.family(ref)
    if (rank < start || seen.has(family) || !policy.eligible(ref)) return []
    seen.add(family)
    return [{ref,rank,score:score(ref)}]
  }).sort((a,b) => a.rank-b.rank)
  const highest = rungs.at(-1)!.rank
  const tiers = new Map<number,number>()
  const refs = rungs.filter(r => {
    const score = r.score
    if (r.rank === start && firstScore !== undefined && score !== undefined && score < firstScore-10 &&
        rungs.some(h => h.rank > start && h.score !== undefined && h.score > score)) return false
    const count = tiers.get(r.rank) ?? 0
    tiers.set(r.rank,count+1)
    return r.rank === highest || count < 2
  }).map(r => r.ref)
  return refs.length > 4 ? [...refs.slice(0,3),refs.at(-1)!] : refs
}
