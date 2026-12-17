import { spawnAgentProcess } from './spawnAgentProcess'
import { tmpdir } from 'node:os'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import type { ModelConnection, QuotaWindow } from '../../../shared/types'
import { cliEnvironment, command } from './command'
import { quotaWindow } from './events'

const record = (value: unknown) =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined

/** Plan windows from an `account/rateLimits/read` result. Only the main `codex` bucket counts: other limit IDs belong
 *  to individual models, not to the plan. Unusable windows are dropped, so absent data stays unknown rather than 0 %.
 *  Throws when the payload is not a rate-limit snapshot at all. */
export function parseCodexRateLimits(result: unknown): QuotaWindow[] {
  const root = record(result)
  const multiple = root?.rateLimitsByLimitId != null
  const buckets = record(root?.rateLimitsByLimitId)
  if (multiple && buckets && !Object.hasOwn(buckets, 'codex')) return []
  // The compatibility view can contain the first model bucket when the account has no main bucket.
  const snapshot = record(multiple ? buckets?.codex : root?.rateLimits)
  if (!snapshot) throw new Error('Codex 返回的额度格式不兼容')
  if (snapshot.limitId !== 'codex' && (!multiple || snapshot.limitId != null)) return []
  const windows: QuotaWindow[] = []
  for (const slot of ['primary', 'secondary'] as const) {
    const entry = record(snapshot[slot])
    if (!entry || typeof entry.usedPercent !== 'number') continue
    const minutes = entry.windowDurationMins
    // Same names Claude uses for the same durations, so every adapter's windows read alike.
    const known = minutes === 300 ? 'five_hour' : minutes === 10080 ? 'seven_day' : undefined
    const name = known && !windows.some(w => w.name === known) ? known : slot
    const reset = typeof entry.resetsAt === 'number' ? entry.resetsAt * 1000 : undefined
    const window = quotaWindow(name, entry.usedPercent / 100, reset, minutes)
    if (window) windows.push(window)
  }
  return windows
}

/** Ask the connection's own app-server for plan metadata without starting a thread. Signed-out, API-key-only
 *  and unsupported clients have no report. Transient failures reject so the store can retain its last reading. */
export async function readCodexQuota(c: Pick<ModelConnection, 'executable' | 'args'>, signal: AbortSignal): Promise<QuotaWindow[]> {
  signal.throwIfAborted()
  const stop = AbortSignal.any([signal, AbortSignal.timeout(20000)])
  const cmd = command('codex', ['app-server', '--listen', 'stdio://'], c)
  const { child:proc, killWindows:killTree } = spawnAgentProcess(cmd.file, cmd.args, { cwd: tmpdir(), env: cliEnvironment('codex'), windowsHide: true, detached: process.platform !== 'win32' })
  const closed = new Promise<void>(resolve => proc.once('close', () => resolve()))
  const lines = createInterface({ input: proc.stdout, crlfDelay: Infinity })
  const send = (message: object) => proc.stdin.write(JSON.stringify(message) + '\n')
  let cancel: (() => void) | undefined
  try {
    return await new Promise<QuotaWindow[]>((resolve, reject) => {
      cancel = () => reject(new Error(signal.aborted ? '已取消' : '读取 Codex 额度超时'))
      stop.addEventListener('abort', cancel, { once: true })
      proc.stderr.resume() // Diagnostics may include account data; do not persist them.
      proc.once('error', reject)
      proc.stdin.on('error', reject)
      proc.once('close', code => reject(new Error('Codex 没有返回额度（退出码 ' + code + '）')))
      let pending = 1
      lines.on('line', line => {
        let row: { id?: unknown; error?: { code?: unknown; message?: unknown }; result?: unknown }
        try { row = JSON.parse(line) } catch { return }
        if (!row || row.id !== pending) return
        if (pending === 1) {
          if (row.error) return reject(new Error('Codex 初始化失败'))
          send({ method: 'initialized' })
          send({ id: ++pending, method: 'account/rateLimits/read' })
        } else {
          if (row.error) {
            if (row.error.code === -32601 || /authentication required to read rate limits/i.test(String(row.error.message))) return resolve([])
            return reject(new Error('Codex 未能读取套餐额度'))
          }
          try { resolve(parseCodexRateLimits(row.result)) } catch (error) { reject(error) }
        }
      })
      send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'baton', version: '1.0.0' } } })
    })
  } finally {
    if (cancel) stop.removeEventListener('abort', cancel)
    lines.close()
    proc.stdin.end()
    // A normal server exits on EOF. If a wrapper (or its descendant) holds the pipes open, stop its tree.
    if (proc.pid && !await Promise.race([closed.then(() => true), delay(300, false, { ref: false })])) {
      if (killTree) await killTree().catch(() => proc.kill())
      else { try { process.kill(-proc.pid, 'SIGKILL') } catch { /* Already exited. */ } }
    }
  }
}
