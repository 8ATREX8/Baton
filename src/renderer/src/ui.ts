import { msg, currentLocale, formatLocale, displayLabel } from '../../shared/locale'
import type {
  AgentId,
  ConnectionSnapshot,
  JobInfo,
  JobStatus,
  ModelOption,
  ModelRef,
  SubtaskStatus,
  TaskType,
  Usage
} from '../../shared/types'
import { sumUsage } from '../../shared/usage'
export { levelNumber, modelTierLabel } from '../../shared/attemptSelection'

const LEGACY_NAMES: Record<string, string> = { claude: 'Claude', codex: 'Codex' }

export const JOB_STATUS_LABEL: Record<JobStatus, string> = {
  get queued() { return msg('排队中') },
  get planning() { return msg('规划中') },
  get running() { return msg('执行中') },
  get review() { return msg('待审') },
  get merged() { return msg('已合并') },
  get discarded() { return msg('已丢弃') },
  get failed() { return msg('未完成') },
  get cancelled() { return msg('已取消') },
  get answered() { return msg('已答复') }
}

export const SUB_STATUS_LABEL: Record<SubtaskStatus, string> = {
  get waiting() { return msg('等待') },
  get running() { return msg('执行中') },
  get verifying() { return msg('验收中') },
  get passed() { return msg('通过') },
  get failed() { return msg('失败') },
  get blocked() { return msg('被阻塞') },
  get cancelled() { return msg('已取消') }
}

export const TYPE_LABEL: Record<TaskType, string> = {
  get simple_edit() { return msg('小修改') },
  get inspect() { return msg('只读调查') },
  get docs() { return msg('文档') },
  get feature() { return msg('功能') },
  get test() { return msg('测试') },
  get refactor() { return msg('重构') },
  get debug() { return msg('修 bug') },
  get design() { return msg('设计') }
}

export type Models = Record<AgentId, ModelOption[]>

const EFFORT_NAMES: Record<string, string> = { get none() { return msg('不推理') }, get minimal() { return msg('最低') }, get low() { return msg('低') }, get medium() { return msg('中') }, get high() { return msg('高') }, get xhigh() { return msg('极高') }, get max() { return msg('最高') }, get ultra() { return msg('超高') } }

/** In menus: the Chinese level with the vendor's own word, so it still matches their documentation. */
export function effortLabel(effort?: string) {
  if (!effort) return msg('连接默认')
  return Object.hasOwn(EFFORT_NAMES, effort) ? EFFORT_NAMES[effort] + (currentLocale() === 'en' ? '' : ' (' + effort + ')') : effort
}

/** Catalogs name efforts "GPT-6.2 Astra · max" while older built-ins say "· 高推理"; show one wording everywhere. */
export function displayModelName(label: string): string {
  if (currentLocale() === 'en') {
    const suffix = label.split(' · ').at(-1)!
    if (suffix !== label && ['低推理', '中推理', '高推理'].includes(suffix)) {
      return label.slice(0, -suffix.length) + displayLabel(suffix)
    }
  }
  const m = / · ([a-z]+)$/.exec(label)
  if (!m || !Object.hasOwn(EFFORT_NAMES, m[1])) return label
  return label.slice(0, m.index) + ' · ' + (m[1] === 'none' ? EFFORT_NAMES.none : msg('{0}推理', EFFORT_NAMES[m[1]]))
}

export function connectionLabel(models: Models | null, agent: AgentId, snapshot?: ConnectionSnapshot): string {
  return snapshot?.[agent]?.name || models?.[agent]?.[0]?.connectionName || LEGACY_NAMES[agent] || agent
}

export function modelName(models: Models | null, ref: ModelRef, snapshot?: ConnectionSnapshot): string {
  const opt = models?.[ref.agent]?.find((m) => m.id === ref.model)
  return displayModelName(snapshot?.[ref.agent]?.models[ref.model] || opt?.label || ref.model)
}

export function modelLabel(models: Models | null, ref: ModelRef, snapshot?: ConnectionSnapshot): string {
  return connectionLabel(models, ref.agent, snapshot) + ' ' + modelName(models, ref, snapshot)
}

export function modeLabel(job: JobInfo, models: Models | null): string {
  if (job.mode === 'manual') return job.manual ? connectionLabel(models, job.manual.agent, job.connectionSnapshot) : msg('手动')
  return job.mode === 'consensus' ? msg('讨论') : msg('自动')
}


/** Sum usage over the planner and every attempt (executor + reviewer). */
export function jobUsage(job: JobInfo): Usage {
  const all = [job.planUsage, ...(job.previousFinalReviews ?? []).map(r=>r.usage), job.finalReview?.usage, job.consensus?.synthUsage, job.reportSynthesis?.usage]
  for (const call of job.consensus?.previousCalls ?? []) all.push(call.usage)
  for (const o of job.consensus?.opinions ?? []) all.push(o.usage)
  for (const s of job.subtasks) {
    all.push(s.reassessment?.usage)
    for (const a of s.attempts) all.push(a.usage, a.reviewUsage, a.expertDiagnosis?.usage, ...(a.reviewHistory ?? []).map(wave=>wave.usage))
  }
  return sumUsage(all) ?? {}
}

export function fmtTokens(n?: number): string {
  if (n == null) return '?'
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n)
}

/** Electron prefixes IPC errors with "Error invoking remote method 'x': Error: " — strip it. */
export function cleanError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err)
  return msg.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
}

export function timeAgo(ts: number): string {
  const s = Math.round((Date.now() - ts) / 1000)
  if (s < 60) return msg('刚刚')
  if (s < 3600) return msg("{0} 分钟前", Math.floor(s / 60))
  if (s < 86400) return msg("{0} 小时前", Math.floor(s / 3600))
  return new Date(ts).toLocaleDateString(formatLocale())
}
