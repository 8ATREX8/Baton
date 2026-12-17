/** Redacted timing and outcome of one adapter call. No prompts, arguments, paths, endpoints or raw output. */
export type AgentRunOutcome = 'ok' | 'cancelled' | 'local-deadline' | 'invalid-result' | 'failed'
export interface AgentRunDiagnostic {
  transport: 'cli' | 'http' | 'unresolved'
  outcome: AgentRunOutcome
  startedAt: number // Unix time, ms
  elapsedMs: number // Monotonic time since the start, as are the optional checkpoints below.
  launchMs?: number // CLI spawn confirmation or first HTTP request start
  firstOutputMs?: number // First nonblank CLI stdout line, even if not valid JSON
  firstEventMs?: number // First CLI JSON object or HTTP response headers; not proof a model started
  firstTextMs?: number // First observed assistant text; excludes thinking, tool preambles emitted as tools, and raw lines
  lastToolResultMs?: number // Latest observed tool result, successful or failed
  resultMs?: number // CLI completion record or successful HTTP adapter return
  closeMs?: number // CLI child close or HTTP adapter settlement
  exitCode?: number | null
  httpStatus?: number // Latest response, including a fallback or subsequent tool turn
  deadlineScope?: 'run' | 'http-request'
}
