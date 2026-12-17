import type { AgentRunDiagnostic, AgentRunOutcome } from '../../../shared/agentRunDiagnostic'
import type { ChatDelta } from '../../../shared/types'
import { classifyFailure, ModelError, type ModelFailure } from './failure'

export const LOCAL_DEADLINE = '达到本地模型运行时限'
export const HTTP_REQUEST_DEADLINE = '达到 Baton 的 HTTP 单次请求等待时限'

export class LocalRequestDeadline extends ModelError {
  constructor() { super('deadline', HTTP_REQUEST_DEADLINE) }
}

/** The signal is owned by the caller. Use its structured reason, not provider text or HTTP status. */
export function stoppedRun(signal: AbortSignal): ModelFailure | undefined {
  if (!signal.aborted) return
  const reason: unknown = signal.reason
  if (reason instanceof ModelError) return classifyFailure(reason)
  if (reason instanceof DOMException && reason.name === 'TimeoutError')
    return { kind:'deadline', message:LOCAL_DEADLINE }
  return { kind:'cancelled', message:'已取消' }
}

type Mark = 'launchMs' | 'firstOutputMs' | 'firstEventMs' | 'firstTextMs' | 'resultMs' | 'closeMs' | 'lastToolResultMs'

/** No input from an argv, prompt, endpoint, response body, stderr line or runtime identifier is retained. */
export function observeRun(transport: AgentRunDiagnostic['transport'], wall = Date.now, clock = () => performance.now()) {
  const startedAt = wall(), start = clock()
  const times: Partial<Record<Mark, number>> = {}
  const elapsed = () => Math.max(0, Math.round(clock() - start))
  let exitCode: number | null | undefined
  let httpStatus: number | undefined
  function mark(point: Exclude<Mark, 'lastToolResultMs'>) { times[point] ??= elapsed() }
  return {
    mark,
    markLatest(point: 'lastToolResultMs') { times[point] = elapsed() },
    text(text: string) { if (text.trim()) mark('firstTextMs') },
    preview(delta: ChatDelta) { if (delta.type !== 'thinking' && delta.text.trim()) mark('firstTextMs') },
    status(code: number) {
      mark('firstEventMs')
      if (Number.isInteger(code) && code >= 100 && code <= 599) httpStatus = code
    },
    exit(code: number | null) {
      mark('closeMs')
      exitCode = code
    },
    finish(ok: boolean, failure?: ModelFailure, {localRequestDeadline = false, missingResult = false} = {}): AgentRunDiagnostic {
      const outcome: AgentRunOutcome = ok ? 'ok' : failure?.kind === 'cancelled' ? 'cancelled' :
        failure?.kind === 'deadline' ? 'local-deadline' : failure?.kind === 'output' || missingResult ? 'invalid-result' : 'failed'
      return {
        transport, outcome, startedAt, elapsedMs:elapsed(), ...times,
        ...(exitCode !== undefined && {exitCode}), ...(httpStatus !== undefined && {httpStatus}),
        ...(outcome === 'local-deadline' && {deadlineScope:localRequestDeadline ? 'http-request' as const : 'run' as const})
      }
    }
  }
}

export type RunObservation = ReturnType<typeof observeRun>

/** A user-readable stage hint. The transport milestone is not proof the model received the prompt. */
export function deadlineSummary(reason: ModelFailure, diagnostic: AgentRunDiagnostic): string {
  const at = diagnostic.resultMs !== undefined ? '已收到完成记录' :
    diagnostic.firstTextMs !== undefined ? '已收到正文，结果未完成' :
    diagnostic.firstEventMs !== undefined ? (diagnostic.transport === 'http' ? '已收到 HTTP 响应头，未收到可用结果' : '已收到 CLI 事件，未收到完整结果') :
    diagnostic.firstOutputMs !== undefined ? 'CLI 有输出，未收到可解析的事件' :
    diagnostic.launchMs !== undefined ? (diagnostic.transport === 'http' ? 'HTTP 请求已启动，未收到响应头' : 'CLI 已启动，未收到标准输出') :
    '尚未启动'
  return reason.message + '（' + at + '）'
}

/** Used by the existing local report. Only fixed labels and bounded numeric data are rendered. */
export function formatRunDiagnostic(row: AgentRunDiagnostic): string {
  const transport = row.transport === 'cli' ? 'CLI' : row.transport === 'http' ? 'HTTP' : '未启动的连接'
  const outcomes: Record<AgentRunOutcome, string> = {
    ok:'成功', cancelled:'取消', 'local-deadline':row.deadlineScope === 'http-request' ? '本地 HTTP 单次请求超时' : '本地运行超时',
    'invalid-result':'未返回有效结果', failed:'失败'
  }
  const timing = (name: string, value: number | undefined) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? name + ' ' + value + 'ms' : undefined
  const status = typeof row.httpStatus === 'number' && Number.isInteger(row.httpStatus) && row.httpStatus >= 100 && row.httpStatus <= 599 ?
    'HTTP 状态 ' + row.httpStatus : undefined
  const exit = row.exitCode === null ? '无退出码' : typeof row.exitCode === 'number' && Number.isSafeInteger(row.exitCode) ?
    '退出码 ' + row.exitCode : undefined
  const outcome = Object.hasOwn(outcomes, row.outcome) ? outcomes[row.outcome] : '未知结果'
  const marks = [
    timing('总耗时',row.elapsedMs),timing('启动',row.launchMs),timing('首个输出',row.firstOutputMs),
    timing(row.transport === 'http' ? '首响应头' : '首事件',row.firstEventMs),timing('首正文',row.firstTextMs),
    timing('最后工具结果',row.lastToolResultMs),timing('完成记录',row.resultMs),timing('结束',row.closeMs),status,exit
  ].filter(Boolean)
  return ['模型调用诊断',transport,outcome,...marks].join(' · ')
}
