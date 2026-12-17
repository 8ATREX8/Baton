import type { ConversationMemory, ConversationMemoryPatch, JobInfo, JobMode, ModelRef, Usage } from '../../shared/types'
import { clipText, conversationTurns, HISTORY_TURNS, turnChangedFiles } from './conversationContext'

export const MEMORY_GOAL_MAX_CHARS = 1200
export const MEMORY_ITEM_MAX_CHARS = 400
export const MEMORY_MAX_ITEMS = 24
export const MEMORY_FILE_MAX_CHARS = 260
export const MEMORY_MAX_FILES = 40
export const MEMORY_ARCHIVED_MAX_CHARS = 4000
export const MEMORY_PROMPT_MAX_CHARS = 10_000
export const MEMORY_COMPACT_PROMPT_MAX_CHARS = 2400
export const MEMORY_DISTILL_INPUT_MAX_CHARS = 56_000
export const MEMORY_REFRESH_TIMEOUT_MS = 120_000

const MODE_LABEL: Record<JobMode, string> = {
  auto: '派单',
  manual: '私聊',
  consensus: '讨论'
}

const TRIVIAL_DISSENT = /^(无|无分歧|暂无|暂无分歧|没有|没有分歧|一致|达成一致|none|n\/a)[。！!.]*$/i

function cleanText(value: string, maxChars: number): string {
  const normalized = value.replace(/\r\n?/g, '\n').trim()
  return normalized ? clipText(normalized, maxChars) : ''
}

function cleanList(items: readonly string[], maxItems: number, maxChars: number): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const raw of items) {
    const cleaned = cleanText(raw, maxChars)
    if (!cleaned || seen.has(cleaned)) continue
    seen.add(cleaned)
    result.push(cleaned)
    if (result.length >= maxItems) break
  }
  return result
}

function mergeLists(primary: readonly string[], secondary: readonly string[], maxItems: number, maxChars: number): string[] {
  return cleanList([...primary, ...secondary], maxItems, maxChars)
}

export function substantiveTurns(turns: readonly JobInfo[]): JobInfo[] {
  return turns.filter(t =>
    t.deletedAt === undefined &&
    t.status !== 'queued' &&
    (t.status !== 'cancelled' || !!t.answer || !!t.planSummary || !!t.consensus?.synthesis)
  )
}

function collectConversationFiles(turns: readonly JobInfo[], max = MEMORY_MAX_FILES): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (let i = turns.length - 1; i >= 0 && result.length < max; i--) {
    for (const path of turnChangedFiles(turns[i], max)) {
      const cleaned = cleanText(path, MEMORY_FILE_MAX_CHARS)
      if (!cleaned || seen.has(cleaned)) continue
      seen.add(cleaned)
      result.push(cleaned)
      if (result.length >= max) break
    }
  }
  return result
}

function summarizeArchivedTurn(turn: JobInfo, roundNumber: number, manualReply?: string): string {
  const parts: string[] = [`第 ${roundNumber} 轮（${MODE_LABEL[turn.mode]}）`]
  const prompt = cleanText(turn.prompt, 160)
  if (prompt) parts.push(`问：${prompt}`)

  const synthesis = turn.consensus?.synthesis
  if (synthesis?.decision?.trim()) {
    parts.push(`结论：${cleanText(synthesis.decision, 220)}`)
    if (synthesis.nextSteps.length) parts.push(`下一步：${cleanText(synthesis.nextSteps.join('；'), 160)}`)
  } else if (turn.answer?.trim()) {
    parts.push(`答：${cleanText(turn.answer, 220)}`)
  } else if (!turn.finalReview?.stale && turn.finalReview?.summary?.trim()) {
    parts.push(`终审：${cleanText(turn.finalReview.summary, 200)}`)
  } else if (turn.planSummary?.trim()) {
    parts.push(`方案：${cleanText(turn.planSummary, 200)}`)
  } else if (manualReply?.trim()) {
    parts.push(`答：${cleanText(manualReply, 200)}`)
  } else if (turn.subtasks.length) {
    parts.push(`任务：${cleanText(turn.subtasks.map(s => `${s.title}(${s.status})`).join('、'), 180)}`)
  }

  const files = turnChangedFiles(turn, 5)
  if (files.length) parts.push(`文件：${files.join('、')}`)
  return parts.join('｜')
}

/** Builds a compact chronological archive for turns that rolled out of the verbatim window. */
export function buildArchivedSummary(
  substantive: readonly JobInfo[],
  manualReplies?: ReadonlyMap<string, string>,
  historyWindow = HISTORY_TURNS
): string | undefined {
  if (substantive.length <= historyWindow) return undefined
  const archived = substantive.slice(0, substantive.length - historyWindow)
  if (!archived.length) return undefined
  const lines = archived.map((turn, idx) => summarizeArchivedTurn(turn, idx + 1, manualReplies?.get(turn.id)))
  const joined = lines.join('\n')
  if (Array.from(joined).length <= MEMORY_ARCHIVED_MAX_CHARS) return joined

  // Preserve the earliest founding turn plus as many recent archived turns as fit in the archive budget.
  const first = lines[0]
  const tail: string[] = []
  let budget = MEMORY_ARCHIVED_MAX_CHARS - Array.from(first).length - 40
  for (let i = lines.length - 1; i >= 1; i--) {
    const cost = Array.from(lines[i]).length + 1
    if (cost > budget) break
    tail.unshift(lines[i])
    budget -= cost
  }
  const omitted = lines.length - 1 - tail.length
  const parts = omitted > 0 ? [first, `…（中间 ${omitted} 轮已折叠）`, ...tail] : [first, ...tail]
  return clipText(parts.join('\n'), MEMORY_ARCHIVED_MAX_CHARS)
}

function buildAutoFields(root: JobInfo, substantive: readonly JobInfo[]) {
  const firstTurn = substantive[0] ?? root
  const goal = cleanText(firstTurn.prompt || root.title, 500) || cleanText(root.title, 500)

  const rawDecisions: string[] = []
  const rawConstraints: string[] = []
  for (const turn of substantive) {
    const decision = turn.consensus?.synthesis?.decision?.trim()
    if (decision) rawDecisions.push(decision)
    if (turn.planProposal?.summary?.trim()) rawDecisions.push(turn.planProposal.summary.trim())
    else if (turn.mode === 'auto' && ['answered', 'review', 'merged'].includes(turn.status) && turn.planSummary?.trim()) {
      rawDecisions.push(turn.planSummary.trim())
    }
    for (const task of turn.subtasks) {
      for (const rule of task.mustNotDo ?? []) rawConstraints.push(rule)
    }
  }
  const decisions = cleanList(rawDecisions.slice(-MEMORY_MAX_ITEMS), 12, MEMORY_ITEM_MAX_CHARS)
  const constraints = cleanList(rawConstraints, 12, MEMORY_ITEM_MAX_CHARS)

  const rawOpen: string[] = []
  const lastConsensusIdx = substantive.findLastIndex(t => !!t.consensus?.synthesis)
  if (lastConsensusIdx >= 0) {
    const laterMerged = substantive.slice(lastConsensusIdx + 1).some(t => t.mode === 'auto' && t.status === 'merged')
    const synth = substantive[lastConsensusIdx].consensus!.synthesis!
    if (!laterMerged) {
      for (const step of synth.nextSteps.slice(0, 6)) rawOpen.push(step)
    }
    const dissent = synth.dissent.trim()
    if (dissent && !TRIVIAL_DISSENT.test(dissent)) {
      rawOpen.push('待权衡分歧：' + clipText(dissent, 240))
    }
  }
  const latest = substantive[substantive.length - 1]
  if (latest?.status === 'failed' && latest.error?.trim()) {
    rawOpen.push('最近一轮未完成：' + clipText(latest.error.trim(), 200))
  }
  const openQuestions = cleanList(rawOpen, 10, MEMORY_ITEM_MAX_CHARS)
  const keyFiles = collectConversationFiles(substantive)

  return { goal, decisions, constraints, openQuestions, keyFiles }
}

/**
 * Computes the effective cross-mode memory brief for a conversation by combining any persisted
 * `root.conversationMemory` (user edits, AI distillation, pinned rules) with freshly derived
 * file lists, turn coverage counts, and archived rollover summaries.
 */
export function deriveConversationMemory(
  root: JobInfo,
  turns: readonly JobInfo[],
  manualReplies?: ReadonlyMap<string, string>,
  historyWindow = HISTORY_TURNS
): ConversationMemory {
  const substantive = substantiveTurns(turns)
  const archivedSummary = buildArchivedSummary(substantive, manualReplies, historyWindow)
  const allFiles = collectConversationFiles(substantive)
  const saved = root.conversationMemory

  if (saved && (saved.source === 'ai' || saved.source === 'user')) {
    return {
      ...saved,
      goal: cleanText(saved.goal, MEMORY_GOAL_MAX_CHARS),
      decisions: cleanList(saved.decisions, MEMORY_MAX_ITEMS, MEMORY_ITEM_MAX_CHARS),
      constraints: cleanList(saved.constraints, MEMORY_MAX_ITEMS, MEMORY_ITEM_MAX_CHARS),
      openQuestions: cleanList(saved.openQuestions, MEMORY_MAX_ITEMS, MEMORY_ITEM_MAX_CHARS),
      keyFiles: mergeLists(saved.keyFiles, allFiles, MEMORY_MAX_FILES, MEMORY_FILE_MAX_CHARS),
      pinnedNotes: cleanList(saved.pinnedNotes, MEMORY_MAX_ITEMS, MEMORY_ITEM_MAX_CHARS),
      totalTurns: substantive.length,
      ...(archivedSummary || saved.archivedSummary ? { archivedSummary: archivedSummary ?? saved.archivedSummary } : {})
    }
  }

  const auto = buildAutoFields(root, substantive)
  const pinnedNotes = saved ? cleanList(saved.pinnedNotes, MEMORY_MAX_ITEMS, MEMORY_ITEM_MAX_CHARS) : []
  const latestTs = substantive.at(-1)?.finishedAt ?? substantive.at(-1)?.startedAt ?? root.createdAt
  return {
    ...auto,
    pinnedNotes,
    source: 'auto',
    coveredTurns: substantive.length,
    totalTurns: substantive.length,
    updatedAt: saved?.updatedAt ?? latestTs,
    ...(archivedSummary ? { archivedSummary } : {})
  }
}

function assertOptionalStringArray(value: unknown, label: string): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || !value.every(item => typeof item === 'string')) {
    throw new Error(`${label}必须是字符串数组`)
  }
  return value
}

export function validateConversationMemoryPatch(raw: unknown): ConversationMemoryPatch {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('记忆简报更新参数无效')
  const patch = raw as Record<string, unknown>
  if (patch.goal !== undefined && typeof patch.goal !== 'string') throw new Error('核心目标必须是字符串')
  if (patch.resetToAuto !== undefined && typeof patch.resetToAuto !== 'boolean') throw new Error('resetToAuto 必须是布尔值')
  return {
    goal: patch.goal as string | undefined,
    decisions: assertOptionalStringArray(patch.decisions, '已定决策'),
    constraints: assertOptionalStringArray(patch.constraints, '约束与红线'),
    openQuestions: assertOptionalStringArray(patch.openQuestions, '待定问题'),
    keyFiles: assertOptionalStringArray(patch.keyFiles, '关键文件'),
    pinnedNotes: assertOptionalStringArray(patch.pinnedNotes, '固定约束'),
    resetToAuto: patch.resetToAuto as boolean | undefined
  }
}

/** Applies a user patch (editing fields, updating pinnedNotes, or resetting to auto) and returns what to persist + return. */
export function applyConversationMemoryPatch(
  root: JobInfo,
  turns: readonly JobInfo[],
  patch: ConversationMemoryPatch,
  manualReplies?: ReadonlyMap<string, string>,
  now = Date.now()
): { stored: ConversationMemory | undefined; effective: ConversationMemory } {
  const substantive = substantiveTurns(turns)
  const archivedSummary = buildArchivedSummary(substantive, manualReplies)
  const current = deriveConversationMemory(root, turns, manualReplies)

  if (patch.resetToAuto) {
    const auto = buildAutoFields(root, substantive)
    const pinnedNotes = patch.pinnedNotes !== undefined
      ? cleanList(patch.pinnedNotes, MEMORY_MAX_ITEMS, MEMORY_ITEM_MAX_CHARS)
      : current.pinnedNotes
    const next: ConversationMemory = {
      ...auto,
      pinnedNotes,
      source: 'auto',
      coveredTurns: substantive.length,
      totalTurns: substantive.length,
      updatedAt: now,
      ...(archivedSummary ? { archivedSummary } : {})
    }
    return { stored: pinnedNotes.length ? next : undefined, effective: next }
  }

  const touchedStructured = patch.goal !== undefined || patch.decisions !== undefined ||
    patch.constraints !== undefined || patch.openQuestions !== undefined || patch.keyFiles !== undefined

  const next: ConversationMemory = {
    goal: patch.goal !== undefined ? cleanText(patch.goal, MEMORY_GOAL_MAX_CHARS) : current.goal,
    decisions: patch.decisions !== undefined ? cleanList(patch.decisions, MEMORY_MAX_ITEMS, MEMORY_ITEM_MAX_CHARS) : current.decisions,
    constraints: patch.constraints !== undefined ? cleanList(patch.constraints, MEMORY_MAX_ITEMS, MEMORY_ITEM_MAX_CHARS) : current.constraints,
    openQuestions: patch.openQuestions !== undefined ? cleanList(patch.openQuestions, MEMORY_MAX_ITEMS, MEMORY_ITEM_MAX_CHARS) : current.openQuestions,
    keyFiles: patch.keyFiles !== undefined ? cleanList(patch.keyFiles, MEMORY_MAX_FILES, MEMORY_FILE_MAX_CHARS) : current.keyFiles,
    pinnedNotes: patch.pinnedNotes !== undefined ? cleanList(patch.pinnedNotes, MEMORY_MAX_ITEMS, MEMORY_ITEM_MAX_CHARS) : current.pinnedNotes,
    source: touchedStructured ? 'user' : current.source,
    coveredTurns: touchedStructured ? substantive.length : current.coveredTurns,
    totalTurns: substantive.length,
    updatedAt: now,
    ...(archivedSummary ? { archivedSummary } : {}),
    ...(!touchedStructured && current.refreshedBy ? { refreshedBy: current.refreshedBy } : {}),
    ...(!touchedStructured && current.refreshUsage ? { refreshUsage: current.refreshUsage } : {})
  }
  return { stored: next, effective: next }
}

export function hasSubstantiveMemory(memory: ConversationMemory): boolean {
  return memory.source === 'ai' ||
    memory.source === 'user' ||
    memory.pinnedNotes.length > 0 ||
    memory.decisions.length > 0 ||
    memory.constraints.length > 0 ||
    memory.openQuestions.length > 0 ||
    memory.keyFiles.length > 0 ||
    !!memory.archivedSummary
}

/** Formats the durable conversation brief for prompt injection across 私聊 / 讨论 / 派单 / /btw. */
export function formatConversationMemoryForPrompt(
  memory: ConversationMemory,
  options?: { compact?: boolean }
): string {
  if (!hasSubstantiveMemory(memory)) return ''
  const maxChars = options?.compact ? MEMORY_COMPACT_PROMPT_MAX_CHARS : MEMORY_PROMPT_MAX_CHARS
  const lines: string[] = ['【对话记忆简报（跨模式共享，请遵循其中的固定约束与已定决策）】']

  if (memory.pinnedNotes.length) {
    lines.push('固定约束（用户置顶，不可违背）：')
    memory.pinnedNotes.forEach((note, i) => lines.push(`${i + 1}. ${note}`))
  }
  if (memory.goal) lines.push(`核心目标：${memory.goal}`)
  if (memory.decisions.length) {
    lines.push('已定决策：')
    memory.decisions.forEach(item => lines.push(`- ${item}`))
  }
  if (memory.constraints.length) {
    lines.push('约束与红线：')
    memory.constraints.forEach(item => lines.push(`- ${item}`))
  }
  if (memory.openQuestions.length) {
    lines.push('待定问题 / 下一步：')
    memory.openQuestions.forEach(item => lines.push(`- ${item}`))
  }
  if (memory.keyFiles.length) {
    lines.push(`关键涉及文件：${memory.keyFiles.slice(0, options?.compact ? 12 : 30).join('、')}`)
  }
  if (memory.archivedSummary && !options?.compact) {
    lines.push('早期轮次归档摘要（超出逐轮窗口的前序记录）：\n' + memory.archivedSummary)
  }

  return clipText(lines.join('\n'), maxChars)
}

/** Compact reminder injected into an already-resumed native CLI chat session when memory changed since the last turn. */
export function formatMemorySyncNote(memory: ConversationMemory): string {
  const block = formatConversationMemoryForPrompt(memory, { compact: true })
  if (!block) return ''
  return '【提示：对话记忆简报或固定约束已更新，请以以下最新内容为准】\n' + block
}

export interface RawDistilledMemory {
  goal?: unknown
  decisions?: unknown
  constraints?: unknown
  openQuestions?: unknown
  keyFiles?: unknown
}

/** Builds a strictly read-only distillation prompt for the lead model to produce MEMORY_BRIEF_SCHEMA JSON. */
export function buildMemoryDistillPrompt(
  root: JobInfo,
  turns: readonly JobInfo[],
  existing: ConversationMemory,
  manualReplies?: ReadonlyMap<string, string>
): string {
  const substantive = substantiveTurns(turns)
  const historyNewestFirst = [...substantive].reverse().map(job => ({ job, manualReply: manualReplies?.get(job.id) }))
  const serialized = conversationTurns(historyNewestFirst, undefined, {
    maxTurns: 30,
    totalBudget: MEMORY_DISTILL_INPUT_MAX_CHARS
  })
  const allFiles = collectConversationFiles(substantive)

  const sections: string[] = [
    '你是 Baton 的跨模式对话记忆整理器。当前为只读整理，禁止修改任何文件或执行写入命令。',
    '请把下面整个对话迄今在「私聊 / 多模型讨论 / 派单执行」中沉淀出的有效信息，提炼为精炼、无遗漏的结构化中文记忆简报，以便后续切换到任何模式或新起模型时零断层。',
    '字段要求：',
    '- goal：用 1–3 句准确概括当前软件开发/任务的最终目标与核心需求（不要丢失早期定下的关键需求）。',
    '- decisions：逐条列出已经拍板的技术方案、产品取舍或已完成的里程碑结论。',
    '- constraints：逐条列出用户明确强调的禁止事项、架构边界、兼容要求或性能/安全红线。',
    '- openQuestions：逐条列出尚未闭环的问题、待权衡分歧或明确的下一步行动。',
    '- keyFiles：列出本对话涉及的关键项目相对路径（合并已有变更文件与讨论提及的核心文件）。',
    '只保留真实出自本对话的信息，不要臆造；去重合并过时中间过程，优先保留最新拍板结论。'
  ]

  if (existing.pinnedNotes.length) {
    sections.push('用户已置顶的固定约束（会独立保留，你的提炼不得与这些约束冲突）：\n' +
      existing.pinnedNotes.map((n, i) => `${i + 1}. ${n}`).join('\n'))
  }
  if (existing.source === 'ai' || existing.source === 'user') {
    sections.push('此前保存的记忆简报（请在此基础上增量融合新轮次信息，保留仍有效的早期需求与决策）：\n' + JSON.stringify({
      goal: existing.goal,
      decisions: existing.decisions,
      constraints: existing.constraints,
      openQuestions: existing.openQuestions,
      keyFiles: existing.keyFiles
    }))
  }
  if (allFiles.length) {
    sections.push('本对话已观测到的变更文件：\n' + JSON.stringify(allFiles))
  }
  if (existing.archivedSummary) {
    sections.push('更早轮次的归档摘要：\n' + existing.archivedSummary)
  }
  sections.push(`对话标题：${root.title}\n按时间顺序的对话轮次记录：\n` + JSON.stringify(serialized))
  return sections.join('\n\n')
}

export function parseDistilledMemory(
  raw: RawDistilledMemory | undefined,
  root: JobInfo,
  turns: readonly JobInfo[],
  existing: ConversationMemory,
  ref: ModelRef,
  usage?: Usage,
  manualReplies?: ReadonlyMap<string, string>,
  now = Date.now()
): ConversationMemory {
  if (!raw || typeof raw !== 'object') throw new Error('记忆整理模型未返回有效的结构化简报')
  if (typeof raw.goal !== 'string') throw new Error('记忆简报缺少有效的核心目标字段')
  const asStrings = (value: unknown, name: string) => {
    if (!Array.isArray(value) || !value.every(item => typeof item === 'string')) {
      throw new Error(`记忆简报的 ${name} 字段格式无效`)
    }
    return value as string[]
  }
  const substantive = substantiveTurns(turns)
  const allFiles = collectConversationFiles(substantive)
  const archivedSummary = buildArchivedSummary(substantive, manualReplies)
  const goal = cleanText(raw.goal, MEMORY_GOAL_MAX_CHARS) || existing.goal || cleanText(root.title, 500)
  return {
    goal,
    decisions: cleanList(asStrings(raw.decisions, 'decisions'), MEMORY_MAX_ITEMS, MEMORY_ITEM_MAX_CHARS),
    constraints: cleanList(asStrings(raw.constraints, 'constraints'), MEMORY_MAX_ITEMS, MEMORY_ITEM_MAX_CHARS),
    openQuestions: cleanList(asStrings(raw.openQuestions, 'openQuestions'), MEMORY_MAX_ITEMS, MEMORY_ITEM_MAX_CHARS),
    keyFiles: mergeLists(asStrings(raw.keyFiles, 'keyFiles'), allFiles, MEMORY_MAX_FILES, MEMORY_FILE_MAX_CHARS),
    pinnedNotes: cleanList(existing.pinnedNotes, MEMORY_MAX_ITEMS, MEMORY_ITEM_MAX_CHARS),
    source: 'ai',
    coveredTurns: substantive.length,
    totalTurns: substantive.length,
    updatedAt: now,
    ...(archivedSummary ? { archivedSummary } : {}),
    refreshedBy: { agent: ref.agent, model: ref.model },
    ...(usage ? { refreshUsage: usage } : {})
  }
}
