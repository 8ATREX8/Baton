import { msg, type MessageKey } from './locale'
import type { AgentEvent, TaskEvent } from './types'

/** Tools whose detail is a file or folder; an empty one means an older run did not record it. */
export const PATH_TOOLS = new Set(['Read', 'Write', 'Edit', 'MultiEdit', 'read_file', 'write_file', 'edit_file', 'view_file', 'list_files', 'list_dir'])

/** Tool details arrive as raw JSON; show the one field a human cares about. */
export function toolSummary(detail: string, name?: string): string {
  if (!detail.trim() && name && PATH_TOOLS.has(name)) return msg('路径未记录')
  try {
    const v = JSON.parse(detail)
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const file = v.file_path ?? v.notebook_path ?? v.Path ?? v.AbsolutePath ?? v.TargetFile
      if (typeof file === 'string') return file.split(/[\\/]/).pop()!
      // A search is described by what it looks for; its folder only narrows it.
      const pick = v.command ?? v.CommandLine ?? v.pattern ?? v.query ?? v.url
      if (typeof pick === 'string') return typeof v.path === 'string' && v.pattern === pick ? pick + ' · ' + v.path : pick
      if (typeof v.path === 'string') return v.path.split(/[\\/]/).pop()!
    }
  } catch {
    // not JSON — plain command string
  }
  // Codex wraps every command as: "C:\...\powershell.exe" -Command '<cmd>'
  const m = /^"?[^"]*powershell\.exe"?\s+-Command\s+(['"]?)([\s\S]*)\1$/i.exec(detail)
  return m ? m[2] : detail
}

// Persist the same keys in every locale, including when resuming a saved fold.
const TOOL_VERB: Record<string, MessageKey> = {
  command_execution: '运行命令', Bash: '运行命令', PowerShell: '运行命令', check: '运行检查',
  Read: '读取', Write: '写入', Edit: '修改', MultiEdit: '修改', file_change: '修改文件',
  Grep: '搜索', Glob: '查找文件', WebFetch: '打开网页', WebSearch: '搜索网页', web_search: '搜索网页', fetch_webpage: '打开网页',
  TodoWrite: '更新待办', Task: '分派子代理', Agent: '分派子代理',
  read_file: '读取', view_file: '读取', write_file: '写入', edit_file: '修改', list_files: '列出文件', list_dir: '列出文件',
  run_command: '运行命令', grep_search: '搜索', search_files: '搜索', find_by_name: '查找文件'
}

const builtInVerbs = new Set<string>(Object.values(TOOL_VERB))

export function toolVerb(verb: string) {
  return builtInVerbs.has(verb) ? msg(verb as MessageKey) : verb
}

export type Step = { key: number; kind: 'text' | 'tool' | 'phase' | 'error'; text: string; verb?: string }

export interface StreamSummary {
  stepCount: number
  latestStep?: Step
  workSummary?: string
  /**
   * Tool calls by what they did (读取, 运行命令 …). Absent on a stream folded before counts were kept:
   * its earlier tools were never counted, so it shows no count rather than a short one.
   */
  toolCounts?: Record<string, number>
}

/** 「读取 6 次 · 运行命令 2 次 · 修改 1 次」: the most frequent first, at most `limit` kinds, then how many more. */
export function toolCountText(counts: Record<string, number> | undefined, limit = 4): string {
  const rows = Object.entries(counts ?? {}).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1])
  const shown = rows.slice(0, limit).map(([verb, n]) => msg('{0} {1} 次', toolVerb(verb), n))
  return shown.join(' · ') + (rows.length > limit ? msg(' 等 {0} 类', rows.length) : '')
}

export function activityStep(e: AgentEvent, key: number): Step | undefined {
  if (e.kind === 'text') {
    const text = e.text.trim()
    if (text && !/^[{[]/.test(text)) return { key, kind:'text', text }
  } else if (e.kind === 'tool') return { key, kind:'tool', verb:Object.hasOwn(TOOL_VERB, e.name) ? TOOL_VERB[e.name] : e.name, text:toolSummary(e.detail, e.name) }
  else if (e.kind === 'phase') return { key, kind:'phase', text:e.text }
  else if (e.kind === 'error') return { key, kind:'error', text:e.message }
}

export function steps(events: TaskEvent[]): Step[] {
  const list: Step[] = []
  events.forEach(({event}, i) => { const step = activityStep(event, i); if (step) list.push(step) })
  return list
}

export function previewStep(step: Step): Step {
  const line = step.text.trimStart().split('\n', 1)[0].trimEnd()
  return { ...step, text:line.slice(0, 512) }
}

/** Fold in disk order so loading history and appending live rows yield the same summary. */
export class StreamSummaryBuilder {
  readonly result: StreamSummary
  private executorText?: string
  private reviewing: boolean

  constructor(state?: StreamFoldState) {
    const counts = state ? state.result.toolCounts : {}
    this.result = { ...state?.result, stepCount:state?.result.stepCount ?? 0, ...(counts && { toolCounts:{ ...counts } }) }
    this.executorText = state?.executorText
    this.reviewing = state?.reviewing ?? false
  }

  snapshot(): StreamFoldState {
    return { result:this.result, executorText:this.executorText, reviewing:this.reviewing }
  }

  append({event}: TaskEvent, index: number) {
    const step = activityStep(event, index)
    if (!step) return
    this.result.stepCount++
    this.result.latestStep = previewStep(step)
    if (step.kind === 'tool' && this.result.toolCounts) this.result.toolCounts[step.verb!] = (this.result.toolCounts[step.verb!] ?? 0) + 1
    if (step.kind === 'phase') {
      if (/^第 \d+ 次尝试/.test(step.text)) { this.reviewing = false; this.executorText = undefined }
      else if (step.text.startsWith('验收')) this.reviewing = true
      else if (step.text.startsWith('✓')) this.result.workSummary = this.executorText
    } else if (step.kind === 'text' && !this.reviewing) this.executorText = step.text
  }
}

interface StreamFoldState {
  result: StreamSummary
  executorText?: string
  reviewing: boolean
}

export function summarizeStream(events: TaskEvent[]): StreamSummary {
  const summary = new StreamSummaryBuilder()
  events.forEach((row, i) => summary.append(row, i))
  return summary.result
}
