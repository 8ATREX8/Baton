import { msg } from './locale'
import type { JobInfo } from './types'

// Matches ANSI CSI, OSC, and 2-byte ESC control sequences in both Node and browser environments.
// eslint-disable-next-line no-control-regex
const ANSI_PATTERN = /\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\)|[@-Z\\-_])/g

export function stripAnsi(text: string): string {
  return text ? text.replace(ANSI_PATTERN, '') : ''
}

export interface CheckFailureDiagnostics {
  failedFiles?: string[]
  firstError?: string
  testCounts?: string
  failureSnippet?: string
  durationMs?: number
}

const MAX_FAILED_FILES = 10
const MAX_SNIPPET_CHARS = 1200

const TEST_FILE_LINE = /^\s*(?:FAIL|×|✕|✗)\s+([^\s>│|]+\.(?:test|spec)\.[cm]?[jt]sx?)(?:\s|$|>|:)/
const FAIL_HEADER_LINE = /^\s*FAIL\s+([^\s>│|]+)(?:\s*>|\s*$)/
const TSC_ERROR_LINE = /^([^\s(]+\.[cm]?[jt]sx?)\(\d+,\d+\):\s*error\s+TS\d+:\s*(.+)$/
const CONCRETE_ERROR_LINE = /^(?:AssertionError\b|Error\s*\[ERR_ASSERTION\]|Assertion failed\b|TypeError:|ReferenceError:|SyntaxError:|RangeError:|Error:|ENOENT:|EACCES:|EPERM:)/
const SUMMARY_COUNT_LINE = /^\s*(Test Files|Tests|Test Suites)\s+(\d+.*)$/
const SNIPPET_TRIGGER = /^(?:FAIL\s+|⎯+\s*Failed\s+Tests|×\s+|✕\s+|✗\s+|AssertionError\b|Error\s*\[ERR_ASSERTION\]|Assertion failed\b|TypeError:|ReferenceError:|SyntaxError:|RangeError:|[^\s(]+\.[cm]?[jt]sx?\(\d+,\d+\):\s*error\s+TS\d+:)/

function normalizeFilePath(raw: string): string {
  return raw.trim().replace(/^\.\//, '').replace(/[:[\]]+$/, '')
}

function compactSpaces(text: string): string {
  return text.trim().replace(/\s+/g, ' ')
}

/** Collects structured failure clues incrementally from a check stream before the tail buffer drops them. */
export function createCheckDiagnosticCollector() {
  const files: string[] = []
  const fileSet = new Set<string>()
  const counts = new Map<string, string>()
  let firstErrorLine: string | undefined
  let firstFailHeader: string | undefined
  let capturingSnippet = false
  let snippet = ''

  function addFile(raw: string) {
    const file = normalizeFilePath(raw)
    if (!file || fileSet.has(file) || files.length >= MAX_FAILED_FILES) return
    fileSet.add(file)
    files.push(file)
  }

  function feedLine(rawLine: string) {
    const clean = stripAnsi(rawLine).replace(/\r/g, '')
    const trimmed = clean.trim()
    if (!trimmed) {
      if (capturingSnippet && snippet.length < MAX_SNIPPET_CHARS && !snippet.endsWith('\n\n')) snippet += '\n'
      return
    }
    const testFile = TEST_FILE_LINE.exec(trimmed)
    if (testFile) {
      addFile(testFile[1])
      firstFailHeader ??= trimmed.slice(0, 240)
    } else {
      const failHeader = FAIL_HEADER_LINE.exec(trimmed)
      if (failHeader && !/^\[/.test(failHeader[1])) {
        addFile(failHeader[1])
        firstFailHeader ??= trimmed.slice(0, 240)
      }
    }
    const tsc = TSC_ERROR_LINE.exec(trimmed)
    if (tsc) {
      addFile(tsc[1])
      firstErrorLine ??= trimmed.slice(0, 240)
    } else if (!firstErrorLine && CONCRETE_ERROR_LINE.test(trimmed)) {
      firstErrorLine = trimmed.slice(0, 240)
    }
    const summary = SUMMARY_COUNT_LINE.exec(trimmed)
    if (summary) {
      counts.set(summary[1], `${summary[1]} ${compactSpaces(summary[2])}`)
    }
    if (!capturingSnippet && SNIPPET_TRIGGER.test(trimmed)) {
      capturingSnippet = true
    }
    if (capturingSnippet && snippet.length < MAX_SNIPPET_CHARS) {
      const next = (snippet ? '\n' : '') + clean.slice(0, 300)
      snippet = (snippet + next).slice(0, MAX_SNIPPET_CHARS)
    }
  }

  function finish(): CheckFailureDiagnostics | undefined {
    const testCounts = counts.size ? [...counts.values()].join(' · ') : undefined
    const firstError = firstErrorLine ?? firstFailHeader
    const failureSnippet = snippet.trim() || undefined
    if (!files.length && !firstError && !testCounts && !failureSnippet) return undefined
    return {
      ...(files.length ? { failedFiles: files } : {}),
      ...(firstError ? { firstError } : {}),
      ...(testCounts ? { testCounts } : {}),
      ...(failureSnippet ? { failureSnippet } : {})
    }
  }

  return { feedLine, finish }
}

export function formatDurationShort(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return ''
  if (ms < 1000) return msg('不到 1 秒')
  const totalSec = Math.round(ms / 1000)
  const min = Math.floor(totalSec / 60)
  const sec = totalSec % 60
  if (!min) return msg("{0} 秒", sec)
  return sec ? msg("{0} 分 {1} 秒", min, sec) : msg("{0} 分", min)
}

export function formatCheckFailureReport(params: {
  timedOut: boolean
  output: string
  assertion?: string
  diagnostics?: CheckFailureDiagnostics
  durationMs?: number
  subject?: string
}): { headline: string; summaryLines: string[]; detail: string; failedFiles: string[]; firstError?: string; testCounts?: string } {
  const subject = params.subject ?? msg('合并前全量检查')
  const cleanOutput = stripAnsi(params.output)
  const tail = cleanOutput.slice(-1500).trim()
  const diag = params.diagnostics
  const failedFiles = diag?.failedFiles ?? []
  const firstError = params.assertion ? stripAnsi(params.assertion).trim() : diag?.firstError
  const testCounts = diag?.testCounts
  const meta: string[] = []
  const dur = params.durationMs != null ? formatDurationShort(params.durationMs) : ''
  if (dur) meta.push(msg("耗时 {0}", dur))
  if (testCounts) meta.push(testCounts)
  const baseTitle = params.timedOut ? msg("{0}超时", subject) : msg("{0}未通过", subject)
  const headline = msg("{0}{1}，已保留候选。", baseTitle, meta.length ? `（${meta.join(' · ')}）` : '')

  const summaryLines: string[] = []
  if (failedFiles.length) {
    const shown = failedFiles.slice(0, 5).join(msg("、"))
    summaryLines.push(msg("失败文件：{0}{1}", shown, failedFiles.length > 5 ? msg(" 等共 {0} 个", failedFiles.length) : ''))
  }
  if (firstError) {
    summaryLines.push(msg("首个报错：{0}", firstError))
  }

  const sections: string[] = [headline, ...summaryLines]
  const snippet = diag?.failureSnippet?.trim()
  if (snippet && (!tail || !tail.includes(snippet.slice(0, Math.min(80, snippet.length))))) {
    sections.push(msg("失败摘录：\n{0}", snippet))
  }
  if (tail) {
    sections.push(msg("输出末尾：\n{0}", tail))
  }
  return { headline, summaryLines, detail: sections.join('\n'), failedFiles, firstError, testCounts }
}

/** Builds a concise, ready-to-send prompt so the user can hand a failed pre-merge check back to AI with one click. */
export function buildMergeCheckFixPrompt(params: {
  job: Pick<JobInfo, 'title' | 'baseBranch' | 'branch' | 'finalCheck'>
  summary: string
  rawDetail?: string
}): string {
  const check = params.job.finalCheck
  const summary = stripAnsi(params.summary).trim()
  const detail = stripAnsi(params.rawDetail ?? check?.detail ?? '').trim()
  const lines: string[] = [
    msg("请基于本对话当前待合并改动，修复合并前检查失败的问题并重新通过验证。"),
    '',
    msg("- 目标分支：`{0}`{1}{2}", params.job.baseBranch, params.job.branch ? msg(" · 候选分支：`{0}`", params.job.branch) : '', check?.revision ? msg(" · 候选提交：`{0}`", check.revision.slice(0, 8)) : ''),
    ...(check?.command ? [msg("- 检查命令：`{0}`", check.command)] : []),
    ...(summary ? [msg("- 失败摘要：{0}", summary)] : []),
    ...(check?.failedFiles?.length ? [msg("- 失败文件：{0}", check.failedFiles.map(f => `\`${f}\``).join(msg("、")))] : []),
    ...(check?.firstError ? [msg("- 首个报错：{0}", check.firstError)] : [])
  ]
  const excerpt = detail.length > 1400 ? detail.slice(0, 1400) + msg('\n…（已截断）') : detail
  if (excerpt && excerpt !== summary) {
    lines.push('', msg('诊断详情：'), '```text', excerpt, '```')
  }
  lines.push('', msg('请定位根因完成修复，运行相关检查确认通过后再汇总修改点。'))
  return lines.join('\n')
}
