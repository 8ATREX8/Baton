import { msg } from './locale'
import { bandFor, modelRank } from './dispatchPresets'
import { capabilityLabel } from './legacyCapabilityLabels'
import { modelReasoning } from './modelReasoning'
import { refKey } from './retryLadder'
import { CONNECTION_LEVELS, type Attempt, type AttemptSelection, type ConnectionLevel, type JobInfo,
  type ModelConnection, type ModelOption, type ModelRef, type SubtaskInfo } from './types'

type Catalog = Record<string, ModelOption[]>
type SelectionOptions = Pick<AttemptSelection, 'trigger' | 'auto' | 'floorRank' | 'draftFromAttempt'> &
  { authorizedSource?: Attempt; samples?: number }
type HistoricalSelection = Omit<AttemptSelection, 'transition'> & { transition: AttemptSelection['transition'] | 'handoff' }
const equal = (a: ModelRef | undefined, b: ModelRef) => a?.agent === b.agent && a.model === b.model

export function levelNumber(level: ConnectionLevel, count: ModelConnection['tierCount']) {
  return CONNECTION_LEVELS[count].indexOf(level) + 1
}

export function modelTierLabel(model: ModelOption) {
  const level = model.level ?? ({cheap:'low',mid:'mid',strong:'high'} as const)[model.tier]
  const count = model.tierCount ?? (level === 'single' ? 1 : level === 'upperMid' || level === 'lowerMid' ? 5 : 3)
  return msg('档位 ') + levelNumber(level,count) + '/' + count
}

export function attemptSelectionLabel(selection?: Pick<HistoricalSelection,'transition'|'auto'|'trigger'>) {
  switch (selection?.transition) {
    case 'initial': return msg('首次尝试')
    case 'self-retry': return msg('原模型重试') + (selection.trigger === 'manual' ? msg(' · 手动续接') : selection.auto ? msg(' · 自动自修 1/1') : '')
    case 'same-tier': return msg('同档换模型')
    case 'escalate': return msg('升档')
    case 'downgrade': return msg('降档备用')
    default: return msg('接手')
  }
}

export function actuallyExecuted(a: Attempt) {
  if (a.result === 'skipped') return false
  if (a.candidateRevision || a.reviews?.length) return true
  if (a.failureCode === 'merge-conflict' && a.execFinishedAt === undefined) return false
  if (a.cause === 'quota' || a.quota) return false
  if (a.cause === 'environment') return a.failureCode !== 'execution-failed' && (a.execFinishedAt !== undefined || !!a.usage)
  return true
}

export function interruptedFallback(a?: Attempt) {
  return !!a?.fallbackDraftSha && (a.result === 'cancelled' || a.failureCode === 'interrupted')
}

function triggerAfter(a?: Attempt): AttemptSelection['trigger'] {
  if (!a) return
  if (a.quota || a.cause === 'quota') return 'quota'
  if (a.cause === 'environment' || a.failureCode === 'review-call-failed') return 'environment'
  if (a.cause === 'quality' || a.failureCode === 'review-rejected' || a.failureCode === 'no-changes') return 'quality'
}

function explain(job: JobInfo, task: SubtaskInfo, a: Attempt, catalog: Catalog | null | undefined, opts: SelectionOptions): HistoricalSelection {
  const history = task.attempts.filter(prev => prev.n < a.n)
  const lastExecuted = history.findLast(actuallyExecuted)
  const previous = lastExecuted ?? opts.authorizedSource
  const diverted = task.routing?.from
  const from = previous?.ref
  const option = (ref?: ModelRef) => ref && catalog?.[ref.agent]?.find(m => m.id === ref.model)
  const model = option(a.ref), fromModel = option(from)
  const prefix = previous?.selection
  const fromTier = prefix?.tier ?? (fromModel && modelTierLabel(fromModel)), tier = model && modelTierLabel(model)
  const fromRank = prefix?.rank ?? (fromModel && modelRank(fromModel)), rank = model && modelRank(model)
  const band = bandFor(task.type,task.difficulty), category = task.capability
  const route = category && job.capabilityRoutes?.[band]?.[category]
  const scoreOf = (ref: ModelRef) => route?.priors?.find(p => equal(p.ref,ref))?.score ??
    route?.belowFloor?.find(p => equal(p.ref,ref))?.score ??
    (equal(task.capabilityPick?.ref,ref) ? task.capabilityPick?.metric.score : undefined)
  const fromScore = (prefix?.category === category ? prefix?.score : undefined) ?? (from && scoreOf(from))
  const score = scoreOf(a.ref)
  const trigger = opts.trigger ?? triggerAfter(history.at(-1)) ?? (!previous && diverted ? 'quota' : undefined)
  const floorModel = option(job.strategy?.ladders[band]?.[0])
  const floorRank = opts.floorRank ?? prefix?.floorRank ?? (floorModel && modelRank(floorModel))
  const routing = task.routing
  const localSamples = opts.samples ?? (routing?.samplesByModel ? routing.samplesByModel[refKey(a.ref)] ?? 0 :
    equal(task.ladder[0],a.ref) ? routing?.samples ?? 0 : 0)
  const parts: string[] = []
  if (opts.authorizedSource) {
    parts.push(msg('用户确认低档备用'))
    if (lastExecuted && lastExecuted.n !== opts.authorizedSource.n)
      parts.push(msg('上次执行 ') + lastExecuted.ref.model + msg('，本次从 ') + opts.authorizedSource.ref.model + msg(' 的高档草稿降档续接'))
  }
  if (trigger) parts.push(({quality:msg('质量未达标'),quota:msg('额度分流'),environment:msg('环境或连接不可用'),manual:msg('手动续接')})[trigger])
  if (previous?.failureCode === 'review-rejected') parts.push(msg('第 ') + previous.n + msg(' 次验收退回'))
  if (previous?.failureCode === 'check-failed') parts.push(msg('第 ') + previous.n + msg(' 次宿主检查未过'))
  if (diverted && !previous) parts.push(msg('原定模型 ') + diverted.model)
  const tierName = (n?:number) => n ? [msg('低档'),msg('中低档'),msg('中档'),msg('中高档'),msg('高档')][n-1] : msg('未知')
  parts.push(msg('档位 ') + (from ? tierName(fromRank) + ' → ' : '') + tierName(rank))
  if (from && from.agent !== a.ref.agent) parts.push(msg('连接 ') + (job.connectionSnapshot?.[from.agent]?.name ?? from.agent) + ' → ' +
    (job.connectionSnapshot?.[a.ref.agent]?.name ?? a.ref.agent))
  if (fromModel && model) {
    const effort = (m:ModelOption, agent:string) => modelReasoning(m,m.protocol ?? (agent === 'codex' ? 'codex-cli' : undefined))?.effort ?? msg('连接默认')
    const prior = effort(fromModel,from!.agent), current = effort(model,a.ref.agent)
    if (current !== prior) parts.push(msg('推理档 ') + prior + ' → ' + current)
  }
  if (floorRank !== undefined) parts.push(msg('最低标准档 ') + floorRank + '/5')
  const dimension = category ? capabilityLabel(category) : msg('本任务')
  if (from && fromScore !== undefined && score !== undefined) {
    const delta = Number((score - fromScore).toFixed(2))
    parts.push(dimension + ' ' + fromScore + ' → ' + score + msg(' 分（') + (delta === 0 ? msg('持平') : (delta > 0 ? msg('高 ') : msg('低 ')) + Math.abs(delta) + msg(' 分')) + msg("）"))
  } else if (score !== undefined) parts.push(dimension + ' ' + score + msg(' 分') + (from ? msg('，上次无可比成绩') : ''))
  else parts.push(dimension + msg('无公开分（本次路由未记录可比成绩）'))
  parts.push(msg('本地样本 ') + localSamples + (localSamples < 5 ? msg('（未参与）') : ''))
  if (opts.draftFromAttempt !== undefined) parts.push(msg('接手第 ') + opts.draftFromAttempt + msg(' 次尝试的草稿'))
  const transition = opts.authorizedSource ? 'downgrade' : !from ? 'initial' : equal(from,a.ref) ? 'self-retry' :
    fromRank === undefined || rank === undefined ? 'handoff' : rank > fromRank ? 'escalate' : rank < fromRank ? 'downgrade' : 'same-tier'
  return {transition, trigger, auto:opts.auto, from, fromRank, fromTier, tier, rank, floorRank, fromScore, score, category,
    localSamples, draftFromAttempt:opts.draftFromAttempt, reason:parts.join(' · ')}
}

export function buildAttemptSelection(job: JobInfo, task: SubtaskInfo, attempt: Attempt, catalog: Catalog,
  options: SelectionOptions = {}): AttemptSelection | undefined {
  const selection = explain(job,task,attempt,catalog,options)
  return selection.transition === 'handoff' ? undefined : {...selection,transition:selection.transition}
}

/** Saved choices take precedence over any current catalog, including when a connection has been removed. */
export function inferAttemptSelection(job: JobInfo, task: SubtaskInfo, attempt: Attempt, catalog?: Catalog | null): HistoricalSelection {
  return attempt.selection ?? explain(job,task,attempt,catalog,{})
}
