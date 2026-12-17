import type { ConversationDigest, ConversationMemory, JobInfo, JobMode, SideQuestionTurn } from '../../shared/types'
import { activeJob } from './state'
import { clipText, conversationTurns } from './conversationContext'
import { formatConversationMemoryForPrompt } from './conversationMemory'
import { withFileMentionHint } from '../prompts'

export const SIDE_QUESTION_MAX_CHARS = 8000
export const SIDE_QUESTION_TIMEOUT_MS = 120_000
const SIDE_HISTORY_MAX_TURNS = 6
const SIDE_HISTORY_QUESTION_CHARS = 600
const SIDE_HISTORY_ANSWER_CHARS = 1200
const SIDE_CONTEXT_JSON_MAX_CHARS = 4000
const DIGEST_SUMMARY_CHARS = 2400
const DIGEST_MAX_FILES = 30

const sideBudgets = {
  latest: { question: 1200, reply: 2000, synthesis: 2400 },
  recent: { question: 400, reply: 800, synthesis: 1000 },
  older: { question: 200, reply: 400, synthesis: 500 }
}

const MODE_LABEL: Record<JobMode, string> = {
  auto: '派单',
  manual: '聊天',
  consensus: '讨论'
}

export function sanitizeSideHistory(history: unknown): SideQuestionTurn[] {
  if (history === undefined) return []
  if (!Array.isArray(history)) throw new Error('侧问历史格式无效')
  const cleaned: SideQuestionTurn[] = []
  for (const item of history) {
    if (!item || typeof item !== 'object' || typeof (item as SideQuestionTurn).question !== 'string' ||
        typeof (item as SideQuestionTurn).answer !== 'string') {
      throw new Error('侧问历史条目格式无效')
    }
    const question = (item as SideQuestionTurn).question.trim()
    const answer = (item as SideQuestionTurn).answer.trim()
    if (!question && !answer) continue
    cleaned.push({
      question: clipText(question, SIDE_HISTORY_QUESTION_CHARS),
      answer: clipText(answer, SIDE_HISTORY_ANSWER_CHARS)
    })
  }
  return cleaned.slice(-SIDE_HISTORY_MAX_TURNS)
}

/**
 * Builds a compact read-only prompt for an ephemeral /btw side question.
 * `turns` is expected in chronological order (oldest -> newest).
 */
export function buildSideQuestionPrompt(
  turns: readonly JobInfo[],
  question: string,
  history: readonly SideQuestionTurn[] = [],
  manualReplies?: ReadonlyMap<string, string>,
  memory?: ConversationMemory
): string {
  const visible = turns.filter(t => t.deletedAt === undefined)
  const active = [...visible].reverse().find(t => activeJob(t.status))
  const contextTurns = [...visible]
    .reverse()
    .filter(t => t.status !== 'queued' && (t.status !== 'cancelled' || !!t.answer || !!t.planSummary || !!t.consensus?.synthesis))
  const serializedTurns = conversationTurns(
    contextTurns.map(job => ({ job, manualReply: manualReplies?.get(job.id) })),
    sideBudgets
  )

  const sections: string[] = [
    '这是用户在不打断主任务时的临时侧问（/btw）。请结合下方会话上下文直接、简明地回答。',
    '严格只读：不要修改任何文件、不要运行写入命令、不要创建分支或提交，也不要输出派单计划或 BATON_ANSWER 标记。'
  ]

  if (active) {
    sections.push(`当前主对话正在后台执行（${MODE_LABEL[active.mode]} · 状态：${active.status}）：\n${clipText(active.prompt || active.title, 600)}`)
  }

  const memoryBlock = memory ? formatConversationMemoryForPrompt(memory, { compact: true }) : ''
  if (memoryBlock) sections.push(memoryBlock)

  if (serializedTurns.length) {
    sections.push('主对话上下文摘要（按时间顺序，仅供理解背景）：\n' + clipText(JSON.stringify(serializedTurns), SIDE_CONTEXT_JSON_MAX_CHARS))
  }

  if (history.length) {
    const lines = history.map((item, i) => `Q${i + 1}: ${item.question}\nA${i + 1}: ${item.answer}`).join('\n\n')
    sections.push('本次临时侧问之前的问答（仅供参考）：\n' + lines)
  }

  sections.push('当前临时侧问：\n' + withFileMentionHint(question))
  return sections.join('\n\n')
}

function collectChangedFiles(turns: readonly JobInfo[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  const add = (path?: string) => {
    if (!path || seen.has(path) || result.length >= DIGEST_MAX_FILES) return
    seen.add(path)
    result.push(path)
  }
  for (let i = turns.length - 1; i >= 0 && result.length < DIGEST_MAX_FILES; i--) {
    const turn = turns[i]
    for (const f of turn.changedFiles ?? []) add(f.path)
    for (const f of turn.chatWorkspace?.turnFiles ?? []) add(f.path)
    for (const m of turn.partialMerges ?? []) {
      for (const f of m.files) add(f.path)
    }
  }
  return result
}

function formatTurnDigest(turn: JobInfo, index: number, total: number, manualReply?: string, budget = 900): string {
  const parts: string[] = []
  if (total > 1) parts.push(`第 ${index + 1} 轮（${MODE_LABEL[turn.mode]}）`)
  const prompt = turn.prompt.trim()
  if (prompt) parts.push('提问：' + clipText(prompt, Math.min(360, Math.floor(budget * 0.4))))

  const synthesis = turn.consensus?.synthesis
  if (synthesis) {
    if (synthesis.decision.trim()) parts.push('结论：' + synthesis.decision.trim())
    if (synthesis.agreement.trim()) parts.push('共识：' + synthesis.agreement.trim())
    if (synthesis.dissent.trim()) parts.push('分歧：' + synthesis.dissent.trim())
    if (synthesis.nextSteps.length) parts.push('下一步：' + synthesis.nextSteps.join('；'))
  } else if (turn.answer?.trim()) {
    parts.push('回复：' + turn.answer.trim())
  } else {
    const summary = turn.finalReview?.stale ? undefined : turn.finalReview?.summary?.trim()
    if (summary) parts.push('终审：' + summary)
    if (turn.planSummary?.trim() && turn.planSummary.trim() !== summary) {
      parts.push('方案：' + turn.planSummary.trim())
    }
    if (!summary && !turn.planSummary?.trim() && manualReply?.trim()) {
      parts.push('回复：' + manualReply.trim())
    }
    if (turn.subtasks.length) {
      parts.push('子任务：' + turn.subtasks.map(s => `${s.title} (${s.status})`).join('、'))
    }
    if (turn.error?.trim()) parts.push('错误：' + clipText(turn.error.trim(), 240))
    if (activeJob(turn.status) && parts.length <= 2) parts.push('状态：进行中')
  }

  return clipText(parts.join('\n'), budget)
}

/**
 * Builds a compact, prompt-ready digest of a conversation for @conversation mentions.
 * `turns` is expected in chronological order (oldest -> newest).
 */
export function buildConversationDigest(
  root: JobInfo,
  turns: readonly JobInfo[],
  manualReplies?: ReadonlyMap<string, string>
): ConversationDigest {
  const visible = turns.filter(t => t.deletedAt === undefined)
  const list = visible.length ? visible : [root]
  const latest = list[list.length - 1]
  const updatedAt = list.reduce((max, t) => Math.max(max, t.finishedAt ?? t.startedAt ?? t.createdAt), root.createdAt)

  const substantive = list.filter(t => t.status !== 'queued' && (t.status !== 'cancelled' || !!t.answer || !!t.planSummary || !!t.consensus?.synthesis))
  const chosen = (substantive.length ? substantive : list).slice(-3)
  const offset = (substantive.length ? substantive : list).length - chosen.length

  const summaryBlocks = chosen.map((turn, i) => {
    const isLatest = i === chosen.length - 1
    const budget = chosen.length === 1 ? DIGEST_SUMMARY_CHARS : isLatest ? 1400 : 500
    return formatTurnDigest(turn, offset + i, list.length, manualReplies?.get(turn.id), budget)
  }).filter(Boolean)

  const savedMemory = root.conversationMemory
  const memoryPrefix = savedMemory && (savedMemory.source === 'ai' || savedMemory.source === 'user' || savedMemory.pinnedNotes.length > 0)
    ? formatConversationMemoryForPrompt(savedMemory, { compact: true })
    : ''

  const summary = clipText(
    [memoryPrefix, ...summaryBlocks].filter(Boolean).join('\n\n') || root.title,
    DIGEST_SUMMARY_CHARS
  )
  const changedFiles = collectChangedFiles(list)

  return {
    conversationId: root.id,
    title: root.title,
    repoPath: root.repoPath,
    mode: latest.mode,
    turnCount: list.length,
    updatedAt,
    summary,
    ...(changedFiles.length ? { changedFiles } : {})
  }
}
