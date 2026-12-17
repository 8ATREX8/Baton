import type { JobInfo, JobMode, Synthesis } from '../../shared/types'
import { failureAttempt } from '../../shared/jobs'

export const HISTORY_TURNS = 20
export const DEFAULT_TOTAL_BUDGET = 48_000
const PROTECTED_TURNS = 3
const HISTORY_JSON_LIMIT = 48_000
const MAX_CHANGED_FILES_PER_TURN = 15

export type Budget = { question: number; reply: number; synthesis: number }
export type TurnBudgets = { latest: Budget; recent: Budget; older: Budget }

export interface ConversationTurnOptions {
  /** Maximum number of recent turns to include verbatim. Defaults to HISTORY_TURNS (20) in elastic mode. */
  maxTurns?: number
  /** Shared Unicode character pool across all included turns. Defaults to DEFAULT_TOTAL_BUDGET (48,000) when limits are omitted. */
  totalBudget?: number
}

const maxCeilings: Budget = { question: 6000, reply: 16000, synthesis: 20000 }
const elasticBaseBudgets: TurnBudgets = {
  latest: { question: 6000, reply: 16000, synthesis: 20000 },
  recent: { question: 1200, reply: 3000, synthesis: 4000 },
  older: { question: 600, reply: 1200, synthesis: 1600 }
}

const chars = (text: string) => Array.from(text).length
const clipped = (length: number) => `…（已截断，原文 ${length} 字）`
const omittedSteps = (count: number, total: number, length: number) =>
  `…（其余 ${count} 条已省略，原共 ${total} 条 / ${length} 字）`

/** Count Unicode code points. The suffix is part of the budget, with one whole marker as the minimum. */
export function clipText(text: string, limit: number): string {
  if (text.length <= limit) return text
  const points = Array.from(text)
  if (points.length <= limit) return text
  const marker = clipped(points.length)
  return points.slice(0, Math.max(0, limit - marker.length)).join('') + marker
}

function synthesisLength(source: Synthesis): number {
  return chars(source.decision) + chars(source.agreement) + chars(source.dissent) +
    source.nextSteps.reduce((sum, step) => sum + chars(step), 0)
}

function clipSteps(steps: string[], lengths: number[], total: number, limit: number): string[] {
  if (total <= limit) return steps
  const omitted = (count: number) => omittedSteps(count, steps.length, total)
  const result: string[] = []
  let remaining = limit
  const excess = total - limit
  for (const [i, step] of steps.entries()) {
    if (lengths[i] > limit && lengths[i] - excess > clipped(lengths[i]).length) {
      // Shortening just this oversized step leaves every later step intact.
      return [...result, clipText(step, lengths[i] - excess), ...steps.slice(i + 1)]
    }
    const rest = steps.length - i - 1
    const available = remaining - (rest ? omitted(rest).length : 0)
    if (lengths[i] <= available) {
      result.push(step)
      remaining -= lengths[i]
    } else if (lengths[i] > limit && available > clipped(lengths[i]).length) {
      result.push(clipText(step, available))
      if (rest) result.push(omitted(rest))
      break
    } else {
      result.push(omitted(rest + 1))
      break
    }
  }
  return result
}

function fitSynthesis(source: Synthesis, limit: number, protectDecision: boolean): Synthesis {
  const { decision, nextSteps, dissent, agreement } = source
  const result = { decision, nextSteps, dissent, agreement }
  const lengths = nextSteps.map(chars)
  const stepsTotal = lengths.reduce((sum, n) => sum + n, 0)
  let excess = chars(decision) + stepsTotal + chars(dissent) + chars(agreement) - limit
  if (excess <= 0) return result

  // Spend the shared pool on complete steps first, while keeping part of the decision.
  const decisionFloor = protectDecision ? Math.min(limit, elasticBaseBudgets.recent.question) : 0
  for (const key of ['agreement', 'dissent', 'decision'] as const) {
    const length = chars(source[key])
    if (length <= clipped(length).length) continue
    const floor = key === 'decision' ? Math.max(decisionFloor, Math.floor(limit / 8)) : 0
    result[key] = clipText(source[key], Math.max(floor, length - excess))
    excess -= length - chars(result[key])
    if (excess <= 0) return result
  }
  result.nextSteps = clipSteps(nextSteps, lengths, stepsTotal, Math.max(0, stepsTotal - excess))
  return result
}

export function turnChangedFiles(job: JobInfo, max = MAX_CHANGED_FILES_PER_TURN): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  const add = (path?: string) => {
    if (!path || seen.has(path) || result.length >= max) return
    seen.add(path)
    result.push(path)
  }
  for (const f of job.changedFiles ?? []) add(f.path)
  for (const f of job.chatWorkspace?.turnFiles ?? []) add(f.path)
  for (const m of job.partialMerges ?? []) {
    for (const f of m.files) add(f.path)
  }
  return result
}

function unsynthesizedOpinions(job: JobInfo): string | undefined {
  if (job.mode !== 'consensus' || job.consensus?.synthesis) return undefined
  const done = (job.consensus?.opinions ?? []).filter(o => o.status === 'done' && (o.recommendation || o.reasoning))
  if (!done.length) return undefined
  return done.map(o => {
    const label = job.connectionSnapshot?.[o.ref.agent]?.models[o.ref.model] ?? o.ref.model
    const extras = (o.followUps ?? []).filter(f => f.status === 'done' && f.reply).map(f => `追问回应：${f.reply}`).join('；')
    return `【${label}】建议：${o.recommendation ?? ''}${o.reasoning ? '｜理由：' + o.reasoning : ''}${extras ? '｜' + extras : ''}`
  }).join('\n')
}

export interface HistoryTurn { job: JobInfo; manualReply?: string }

interface SlotDemand {
  naturalQ: number
  naturalB: number
  baseQ: number
  baseB: number
  ceilingQ: number
  ceilingB: number
  isSynthesis: boolean
}

function allocateElasticBudgets(demands: SlotDemand[], totalBudget: number, protectRecent: boolean): { question: number; body: number }[] {
  if (!demands.length) return []
  const result = demands.map(() => ({ question: 0, body: 0 }))

  // Fast path: when every turn fits within the shared pool at its natural size (bounded only by per-turn max ceilings),
  // avoid truncating earlier turns altogether.
  const naturalTotal = demands.reduce((sum, d) => sum + Math.min(d.naturalQ, d.ceilingQ) + Math.min(d.naturalB, d.ceilingB), 0)
  if (naturalTotal <= totalBudget) {
    return demands.map(d => ({ question: Math.min(d.naturalQ, d.ceilingQ), body: Math.min(d.naturalB, d.ceilingB) }))
  }

  // Pass 1: Protect the newest turn first up to its base ceiling (capped at totalBudget).
  const latest = demands[0]
  const latestQ = Math.min(latest.naturalQ, latest.baseQ)
  const latestB = Math.min(latest.naturalB, latest.baseB)
  if (latestQ + latestB <= totalBudget) {
    result[0].question = latestQ
    result[0].body = latestB
  } else {
    const ratio = totalBudget / Math.max(1, latestQ + latestB)
    result[0].question = Math.floor(latestQ * ratio)
    result[0].body = Math.max(0, totalBudget - result[0].question)
  }

  let remaining = Math.max(0, totalBudget - result[0].question - result[0].body)
  if (demands.length === 1 || remaining === 0) return result

  // Pass 2: Allocate remaining pool across older turns using tiered base demands.
  const olderBase = demands.slice(1).map(d => ({
    q: Math.min(d.naturalQ, d.baseQ),
    b: Math.min(d.naturalB, d.baseB)
  }))
  const olderBaseTotal = olderBase.reduce((sum, item) => sum + item.q + item.b, 0)

  if (olderBaseTotal <= remaining) {
    for (let i = 1; i < demands.length; i++) {
      result[i].question = olderBase[i - 1].q
      result[i].body = olderBase[i - 1].b
    }
    remaining -= olderBaseTotal
  } else {
    // Reserve the next two turns before scaling. A later JSON pass cannot recover a short answer lost here.
    const recent = olderBase.slice(0, PROTECTED_TURNS - 1).reduce((sum, item) => sum + item.q + item.b, 0)
    const reserved = protectRecent && recent <= remaining ? recent : 0
    const scale = (remaining - reserved) / (olderBaseTotal - reserved)
    let spent = 0
    for (let i = 1; i < demands.length; i++) {
      const share = reserved && i < PROTECTED_TURNS ? 1 : scale
      const q = Math.floor(olderBase[i - 1].q * share)
      const b = Math.floor(olderBase[i - 1].b * share)
      result[i].question = q
      result[i].body = b
      spent += q + b
    }
    remaining = Math.max(0, remaining - spent)
  }

  // Pass 3: Water-fill any leftover surplus from short turns to unsatisfied turns (up to per-turn ceilings).
  // Iterate water-filling so no unused budget is wasted while a rich earlier turn (like Turn 1 PRD) still needs room.
  while (remaining > 0) {
    const needy: { index: number; field: 'question' | 'body'; gap: number }[] = []
    for (let i = 0; i < demands.length; i++) {
      const d = demands[i]
      const qGap = Math.min(d.naturalQ, d.ceilingQ) - result[i].question
      const bGap = Math.min(d.naturalB, d.ceilingB) - result[i].body
      if (qGap > 0) needy.push({ index: i, field: 'question', gap: qGap })
      if (bGap > 0) needy.push({ index: i, field: 'body', gap: bGap })
    }
    if (!needy.length) break
    const totalGap = needy.reduce((sum, item) => sum + item.gap, 0)
    if (totalGap <= remaining) {
      for (const item of needy) result[item.index][item.field] += item.gap
      remaining -= totalGap
      break
    }
    const share = Math.max(1, Math.floor(remaining / needy.length))
    let distributed = 0
    for (const item of needy) {
      if (remaining - distributed <= 0) break
      const grant = Math.min(item.gap, share, remaining - distributed)
      result[item.index][item.field] += grant
      distributed += grant
    }
    if (distributed === 0) break
    remaining -= distributed
  }

  return result
}

export interface SerializedConversationTurn {
  mode: JobMode
  question: string
  attachments?: string[]
  status: JobInfo['status']
  synthesis?: Synthesis
  reply?: string
  tasks?: string
  changedFiles?: string[]
  error?: string
}

interface TurnSource { job: JobInfo; synthesis?: Synthesis; rawReply?: string }

/** Keep the original lengths outside the JSON. Never interpret a user's text as a host marker. */
function historyRenderer(turn: SerializedConversationTurn, source: TurnSource) {
  function field(text: string, original: string) {
    const points = Array.from(text)
    const cost = JSON.stringify(text).length
    const marker = clipped(chars(original))
    return (limit: number, protectedCost = 0) => {
      if (cost <= protectedCost || points.length <= limit || points.length <= marker.length) return text
      // The first pass used this same suffix. A smaller limit only needs the untouched prefix.
      return points.slice(0, Math.max(0, limit - marker.length)).join('') + marker
    }
  }
  const question = field(turn.question, source.job.prompt)
  const reply = turn.reply && field(turn.reply, source.rawReply!)
  const synthesis = turn.synthesis
  const original = source.synthesis
  const decision = synthesis && field(synthesis.decision, original!.decision)
  const agreement = synthesis && field(synthesis.agreement, original!.agreement)
  const dissent = synthesis && field(synthesis.dissent, original!.dissent)
  const steps = synthesis?.nextSteps ?? []
  const totalSteps = original?.nextSteps.length ?? 0
  const totalChars = original?.nextSteps.reduce((sum, step) => sum + chars(step), 0) ?? 0
  const costs = steps.map(step => JSON.stringify(step).length + 1)
  const stepsCost = costs.reduce((sum, cost) => sum + cost, 0)

  function renderSteps(limit: number): string[] {
    let count = 0
    let prefixCost = 0
    while (count < costs.length && prefixCost + costs[count] <= limit) {
      prefixCost += costs[count]
      count++
    }
    if (count === steps.length) return steps
    // A first-pass notice can only be last, so a strict prefix counts real steps.
    const marker = omittedSteps(totalSteps - count, totalSteps, totalChars)
    // Count the same separator on both sides. Prefix + notice grows with each step
    // (at most one digit disappears). Capping it at full cost keeps the search monotone.
    if (stepsCost - prefixCost <= JSON.stringify(marker).length + 1) return steps
    return [...steps.slice(0, count), marker]
  }

  return (limit: number, protectedCost = 0): SerializedConversationTurn => {
    const result = { ...turn, question: question(limit, protectedCost) }
    if (reply) result.reply = reply(limit, protectedCost)
    if (synthesis) {
      result.synthesis = {
        decision: decision!(limit, protectedCost),
        nextSteps: renderSteps(limit),
        dissent: dissent!(limit),
        agreement: agreement!(limit)
      }
    }
    return result
  }
}

/** Newest first. Measure the same JSON the model receives, including escaping and UTF-16 pairs. */
function fitHistoryJson(turns: SerializedConversationTurn[], sources: TurnSource[]): SerializedConversationTurn[] {
  // The elastic pass can give an old discussion fewer characters than a single notice.
  // Restore cheaper steps before measuring the full array or reserving recent fields.
  for (const [index, turn] of turns.entries()) {
    const original = sources[index].synthesis?.nextSteps
    if (!turn.synthesis || !original || original === turn.synthesis.nextSteps) continue
    if (JSON.stringify(original).length <= JSON.stringify(turn.synthesis.nextSteps).length) {
      turn.synthesis.nextSteps = original
    }
  }
  let excess = JSON.stringify(turns).length - HISTORY_JSON_LIMIT
  if (excess <= 0) return turns

  for (let index = turns.length - 1; index >= 0 && excess > 0; index--) {
    const turn = turns[index]
    const before = JSON.stringify(turn).length
    delete turn.attachments
    delete turn.changedFiles
    delete turn.tasks
    delete turn.error
    excess -= before - JSON.stringify(turn).length
  }
  const fits = (candidate: SerializedConversationTurn[]) => JSON.stringify(candidate).length <= HISTORY_JSON_LIMIT
  if (fits(turns)) return turns

  // First lower a common ceiling on older fields only. If necessary, water-fill the recent
  // fields too: a short field stays whole while longer fields compete for the remaining space.
  const recent = turns.slice(0, PROTECTED_TURNS)
  const render = turns.map((turn, index) => historyRenderer(turn, sources[index]))
  const recentRenderers = render.slice(0, PROTECTED_TURNS)
  const older = render.slice(PROTECTED_TURNS)
  const olderMinimum = older.map(renderTurn => renderTurn(0))
  // Lock whole recent questions, replies and decisions in order of actual JSON cost.
  // Agreement, dissent and steps only get the remaining space. Test each cost tier with
  // all mandatory records and their markers before admitting extra (custom window) turns.
  const primaryCosts = recent.flatMap(turn => [turn.question, turn.reply ?? turn.synthesis?.decision])
    .filter((text): text is string => !!text).map(text => JSON.stringify(text).length)
  const mandatory = olderMinimum.slice(0, HISTORY_TURNS - recent.length)
  let protectedCost = 0
  let reserve = recentRenderers.map(renderTurn => renderTurn(0))
  for (const cost of new Set(primaryCosts.sort((a, b) => a - b))) {
    const proposed = recentRenderers.map(renderTurn => renderTurn(0, cost))
    if (!fits([...proposed, ...mandatory])) break
    reserve = proposed
    protectedCost = cost
  }
  let available = HISTORY_JSON_LIMIT - JSON.stringify(reserve).length
  for (const [index, turn] of olderMinimum.entries()) {
    available -= JSON.stringify(turn).length + 1
    if (available < 0 && index + recent.length >= HISTORY_TURNS) {
      older.length = index
      olderMinimum.length = index
      break
    }
  }
  const keepRecent = fits([...recent, ...olderMinimum])
  // Even when recent text alone overflows, keep readable excerpts if the reservation allows.
  const excerpts = older.map(renderTurn => renderTurn(64))
  const fallback = fits([...reserve, ...excerpts]) ? excerpts : olderMinimum
  const candidate = (limit: number) => keepRecent
    ? [...recent, ...older.map(renderTurn => renderTurn(limit))]
    : [...recentRenderers.map(renderTurn => renderTurn(limit, protectedCost)), ...fallback]
  let best = candidate(0)
  let low = 1
  let high = HISTORY_JSON_LIMIT
  while (low <= high) {
    const limit = Math.floor((low + high) / 2)
    const attempt = candidate(limit)
    if (fits(attempt)) {
      best = attempt
      low = limit + 1
    } else {
      high = limit - 1
    }
  }
  return fits(best) ? best : []
}

/** Input is newest first from the parent chain. The model reads the selected turns chronologically. */
export function conversationTurns(
  history: readonly HistoryTurn[],
  limits?: TurnBudgets,
  options?: ConversationTurnOptions
): SerializedConversationTurn[] {
  const staticMode = limits !== undefined && options?.totalBudget === undefined
  // Distillation supplies its own character pool and side questions supply static tiers.
  const fixedWindow = limits === undefined && options?.totalBudget === undefined
  const maxTurns = options?.maxTurns ?? (staticMode ? 6 : HISTORY_TURNS)
  const selected = history.slice(0, maxTurns)
  const tierFor = (index: number, source: TurnBudgets) =>
    index === 0 ? source.latest : index < (staticMode ? 3 : 5) ? source.recent : source.older

  const extracted = selected.map(({ job, manualReply }) => {
    const synthesis = job.consensus?.synthesis
    const rawReply = (job.answer ?? (job.finalReview?.stale ? undefined : job.finalReview?.summary) ?? job.planSummary) || manualReply || unsynthesizedOpinions(job)
    return { job, synthesis, rawReply }
  })

  const allocated = staticMode
    ? extracted.map(({ synthesis }, index) => {
        const b = tierFor(index, limits)
        return { question: b.question, body: synthesis ? b.synthesis : b.reply }
      })
    : allocateElasticBudgets(
        extracted.map(({ job, synthesis, rawReply }, index) => {
          const base = tierFor(index, limits ?? elasticBaseBudgets)
          const ceiling = limits ? limits.latest : maxCeilings
          return {
            naturalQ: chars(job.prompt),
            naturalB: synthesis ? synthesisLength(synthesis) : rawReply ? chars(rawReply) : 0,
            baseQ: base.question,
            baseB: synthesis ? base.synthesis : base.reply,
            ceilingQ: ceiling.question,
            ceilingB: synthesis ? ceiling.synthesis : ceiling.reply,
            isSynthesis: !!synthesis
          }
        }),
        options?.totalBudget ?? DEFAULT_TOTAL_BUDGET,
        fixedWindow
      )

  const turns = extracted.map(({ job, synthesis, rawReply }, index) => {
    const budget = allocated[index]
    const tasks = job.subtasks.map(task => {
      const feedback = task.status === 'failed' ? failureAttempt(task)?.feedback : undefined
      return task.title + ' (' + task.status + ')' + (feedback ? ' ' + clipText(feedback, 180) : '')
    }).join('、')
    const changed = turnChangedFiles(job)
    return {
      mode: job.mode,
      question: clipText(job.prompt, budget.question),
      attachments: job.attachments?.map(a => a.name),
      status: job.status,
      synthesis: synthesis && fitSynthesis(synthesis, budget.body, fixedWindow && index < PROTECTED_TURNS),
      reply: synthesis || !rawReply ? undefined : clipText(rawReply, budget.body),
      tasks: tasks ? clipText(tasks, 650) : undefined,
      changedFiles: changed.length ? changed : undefined,
      error: job.error && clipText(job.error, 500)
    }
  })
  return (fixedWindow ? fitHistoryJson(turns, extracted) : turns).reverse()
}
