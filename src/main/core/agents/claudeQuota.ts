import { spawnAgentProcess } from './spawnAgentProcess'
import { tmpdir } from 'node:os'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import type { ModelConnection, QuotaWindow } from '../../../shared/types'
import { cliEnvironment, command } from './command'
import { quotaWindow } from './events'

interface UsageMeter {
  kind?: string
  percent?: unknown
  resets_at?: unknown
  scope?: { model?: unknown; surface?: unknown }
}

/** Claude Code's structured /usage data. Its get_usage response omits limits[] when serving an older
 * saved reading after a failed fetch, without saying how old it is. Don't re-date that snapshot. */
export function parseClaudeQuota(value: unknown): QuotaWindow[] {
  const result = value as { rate_limits_available?: boolean; rate_limits?: { limits?: UsageMeter[] } } | null
  if (result?.rate_limits_available === false) return []
  if (result?.rate_limits_available !== true) throw new Error('Claude Code 返回的额度格式不兼容')
  const meters = result.rate_limits?.limits
  if (!Array.isArray(meters)) throw new Error('Claude Code 暂未返回可核实的套餐读数')
  const windows = new Map<string, QuotaWindow>()
  let sawPlan = false
  for (const meter of meters) {
    const name = meter?.kind === 'session' ? 'five_hour' : meter?.kind === 'weekly_all' ? 'seven_day' : undefined
    if (!name || meter.scope?.model || meter.scope?.surface) continue
    sawPlan = true
    if (typeof meter.percent !== 'number') continue
    const reset = typeof meter.resets_at === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(meter.resets_at) ? Date.parse(meter.resets_at) : undefined
    const window = quotaWindow(name, meter.percent / 100, reset, name === 'five_hour' ? 300 : 10080)
    if (window) windows.set(name, window)
  }
  if (sawPlan && !windows.size) throw new Error('Claude Code 返回的套餐用量无效')
  return [...windows.values()]
}

/** Run only the CLI's metadata control channel. No user message is sent. skip_behaviors also prevents
 * the usage dialog from scanning local transcripts for its optional activity analysis. */
export async function readClaudeQuota(c: Pick<ModelConnection, 'executable' | 'args'>, signal: AbortSignal): Promise<QuotaWindow[]> {
  signal.throwIfAborted()
  const cmd = command('claude', ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--no-session-persistence', '--strict-mcp-config', '--tools', '', '--settings', '{"disableAllHooks":true}'], c)
  const stop = AbortSignal.any([signal, AbortSignal.timeout(20000)])
  const { child:proc, killWindows:killTree } = spawnAgentProcess(cmd.file, cmd.args, { cwd: tmpdir(), env: cliEnvironment('claude'), windowsHide: true, detached: process.platform !== 'win32' })
  const closed = new Promise<void>(resolve => proc.once('close', () => resolve()))
  const lines = createInterface({ input: proc.stdout, crlfDelay: Infinity })
  const send = (id: string, request: object) => proc.stdin.write(JSON.stringify({ type: 'control_request', request_id: id, request }) + '\n')
  let cancel: (() => void) | undefined
  try {
    return await new Promise<QuotaWindow[]>((resolve, reject) => {
      cancel = () => reject(new Error(signal.aborted ? '已取消' : '读取 Claude 额度超时'))
      stop.addEventListener('abort', cancel, { once: true })
      proc.stderr.resume() // May include account information. Keep it out of application logs.
      proc.once('error', reject)
      proc.stdin.on('error', reject)
      proc.once('close', code => reject(new Error('Claude Code 没有返回额度（退出码 ' + code + '）')))
      let expected = 'baton-init'
      lines.on('line', line => {
        let row
        try { row = JSON.parse(line) } catch { return }
        if (row?.type !== 'control_response' || row.response?.request_id !== expected) return
        if (row.response.subtype !== 'success') return reject(new Error('Claude Code 未能读取套餐额度，请确认已登录并支持 /usage'))
        if (expected === 'baton-init') {
          expected = 'baton-usage'
          send(expected, { subtype: 'get_usage', skip_behaviors: true })
        } else {
          try { resolve(parseClaudeQuota(row.response.response)) } catch (error) { reject(error) }
        }
      })
      send(expected, { subtype: 'initialize' })
    })
  } finally {
    if (cancel) stop.removeEventListener('abort', cancel)
    lines.close()
    proc.stdin.end()
    if (proc.pid && !await Promise.race([closed.then(() => true), delay(300, false, { ref: false })])) {
      if (killTree) await killTree().catch(() => proc.kill())
      else { try { process.kill(-proc.pid, 'SIGKILL') } catch { /* Already exited. */ } }
    }
  }
}
