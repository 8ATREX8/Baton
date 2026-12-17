import { msg } from '../../shared/locale'
// Pure helpers for the discussion (consensus) views: states, counts, stage labels, previews and default picks.
import type { JobInfo, ModelRef, Opinion, Synthesis, Usage } from '../../shared/types'
import { callCharge } from '../../shared/dispatchCost'
import type { Tone } from './TaskTree'
import { fmtTokens } from './ui'

/** A participant that was stopped did not fail; only real errors are shown in red. */
export const STOPPED = /^(?:(?:在开始前)?已取消(?:补答)?|Baton 关闭时(?:作业|讨论)被中断)$/

export const isStopped = (o: Opinion) => o.status === 'error' && STOPPED.test(o.error ?? '')

export function opinionTone(o: Opinion): Tone {
  return o.status === 'running' ? 'run' : o.status === 'done' ? 'ok' : isStopped(o) ? 'off' : 'bad'
}

export const TONE_LABEL: Partial<Record<Tone, string>> = { get run() { return msg('作答中') }, get ok() { return msg('已答') }, get bad() { return msg('失败') }, get off() { return msg('已停止') } }

export function opinionCounts(opinions: Opinion[]) {
  const answered = opinions.filter(o => o.status === 'done').length
  const running = opinions.filter(o => o.status === 'running').length
  const stopped = opinions.filter(isStopped).length
  const failed = opinions.filter(o => o.status === 'error').length - stopped
  return { answered, running, stopped, failed, total: opinions.length }
}

/** "2 个已答、1 个失败": the wording the 各方意见 button has always used. */
export function countLabel(c: ReturnType<typeof opinionCounts>): string {
  return [c.answered + msg(' 个已答'), c.failed && c.failed + msg(' 个失败'), c.stopped && c.stopped + msg(' 个已停止'),
    c.running && c.running + msg(' 个作答中')].filter(Boolean).join(msg("、"))
}

/** "Codex GPT-6.2 Astra · 最高推理" → name and effort, so a narrow card can keep the effort as its own chip. */
export function splitModelLabel(label: string): { name: string; effort?: string } {
  const i = label.lastIndexOf(' · ')
  return i > 0 ? { name: label.slice(0, i), effort: label.slice(i + 3) } : { name: label }
}

/** Markdown reduced to readable text for a two-line preview. */
export function plainPreview(markdown: string | undefined, lines = 2): string {
  if (!markdown) return ''
  const text = markdown.replace(/```[\s\S]*?(```|$)/g, ' ')
    .split(/\r?\n/)
    .map(line => line.replace(/^\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+|\d+[.)]\s+)/, '')
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/(\*\*|__|`)/g, '').replace(/(^|\s)[*_](\S[^*_]*)[*_]/g, '$1$2').trim())
    .filter(Boolean)
  return text.slice(0, lines).join(' ')
}

/** One-line error for a card; the full text stays in the reader. */
export function shortError(error: string | undefined, limit = 80): string {
  const line = error?.trim().split('\n', 1)[0].trim() ?? ''
  return line.length > limit ? line.slice(0, limit) + '…' : line
}

export interface ConsensusFlags {
  active: boolean; canResume: boolean; canSummarize: boolean; canExecute: boolean; showPrevious: boolean
}

/** The same rules the conversation and the workbench use to offer 补答, 仅重新汇总 and 按结论执行. */
export function consensusFlags(job: JobInfo, conversationBusy: boolean): ConsensusFlags {
  const active = job.status === 'running' || job.status === 'planning' || job.status === 'queued'
  const { opinions = [], synthesis, needsSynthesis, retryStartedAt } = job.consensus ?? {}
  const answered = opinions.some(o => o.status === 'done')
  const running = opinions.some(o => o.status === 'running')
  const canResume = !conversationBusy && !!job.baseBranch && ['answered', 'failed', 'cancelled'].includes(job.status)
  return {
    active, canResume,
    canSummarize: canResume && answered && (!!needsSynthesis || !synthesis),
    canExecute: job.status === 'answered' && !!synthesis && !needsSynthesis,
    showPrevious: !!needsSynthesis || (active && !!retryStartedAt && running)
  }
}

/**
 * Which answer the reader opens with: one that can be retried right now (so 仅让 X 补答 is in view),
 * else the first answer, else the first participant.
 */
export function defaultOpinion(opinions: Opinion[], canResume: boolean): string | undefined {
  const retryable = canResume ? opinions.find(o => o.status === 'error' && !isStopped(o)) ?? opinions.find(o => o.status === 'error') : undefined
  return retryable?.streamId ?? opinions.find(o => o.status === 'done')?.streamId ?? opinions[0]?.streamId
}

/** Where the leader is in a discussion, for the workbench's root row. */
export function discussionStage(job: JobInfo): { label: string; tone: Tone; live: boolean } {
  const { opinions = [], synthesis, needsSynthesis } = job.consensus ?? {}
  const c = opinionCounts(opinions)
  switch (job.status) {
    case 'queued': return { label: msg('排队中'), tone: 'wait', live: false }
    case 'planning': return { label: msg('准备快照中'), tone: 'run', live: true }
    case 'running': return c.running
      ? { label: msg('等待各方作答（已答 ') + c.answered + '/' + c.total + msg("）"), tone: 'wait', live: false }
      // A follow-up to one participant runs without the leader.
      : opinions.some(o => o.followUps?.some(f => f.status === 'running')) ? { label: msg('等待点名追问的回答'), tone: 'wait', live: false }
      : { label: msg('正在汇总 ') + c.answered + msg(' 份意见'), tone: 'run', live: true }
    case 'cancelled': return { label: msg('已停止'), tone: 'off', live: false }
    case 'discarded': return { label: msg('已丢弃'), tone: 'off', live: false }
  }
  if (needsSynthesis && c.answered) return { label: msg('尚待重新汇总'), tone: 'warn', live: false }
  if (job.status === 'answered' && synthesis) return { label: msg('已汇总'), tone: 'ok', live: false }
  return { label: msg('失败'), tone: 'bad', live: false }
}

/** The final plan as Markdown, for 复制最终方案. */
export function synthesisMarkdown(s: Synthesis): string {
  return [s.decision.trim(),
    s.agreement.trim() && msg('## 共识\n\n') + s.agreement.trim(),
    s.dissent.trim() && msg('## 分歧\n\n') + s.dissent.trim(),
    s.nextSteps.length && msg('## 下一步\n\n') + s.nextSteps.map((step, i) => (i + 1) + '. ' + step.trim()).join('\n')
  ].filter(Boolean).join('\n\n') + '\n'
}

/** "12.3k 输入 / 1.1k 输出 · US$0.012": tokens always, money only when the provider reported it. */
export function usageText(usage: Usage | undefined, ref: ModelRef | undefined): string {
  if (!usage || (usage.inputTokens == null && usage.outputTokens == null && usage.costUsd == null)) return ''
  const charge = callCharge(ref, usage)
  return fmtTokens(usage.inputTokens) + msg(' 输入 / ') + fmtTokens(usage.outputTokens) + msg(' 输出') +
    (charge.usd !== undefined ? ' · US$' + Number(charge.usd.toPrecision(3)) : '')
}
