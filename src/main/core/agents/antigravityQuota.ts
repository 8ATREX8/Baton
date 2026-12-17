import { execFile } from 'node:child_process'
import { tmpdir } from 'node:os'
import type { ModelConnection, QuotaWindow } from '../../../shared/types'
import { cliEnvironment, command } from './command'
import { quotaWindow } from './events'

interface QuotaGroup {
  name?: string
  buckets?: { name?: string; window?: string; remaining_fraction?: number; reset_time?: string }[]
}

export function parseAntigravityQuota(row: unknown): QuotaWindow[] {
  const report = row as { status?: string; num_turns?: number; command?: {name?: string; data?: {groups?: QuotaGroup[]}} } | null
  const groups = report?.command?.data?.groups
  if (report?.status !== 'SUCCESS' || report.num_turns !== 0 || report.command?.name !== 'usage' || !Array.isArray(groups)) {
    throw new Error('Antigravity CLI 未返回内置 /usage 的套餐额度')
  }
  const windows = new Map<string, QuotaWindow>()
  for (const group of groups) {
    if (typeof group?.name !== 'string' || !group.name.trim() || !Array.isArray(group.buckets)) continue
    const scope = group.name.trim()
    for (const bucket of group.buckets) {
      const remaining = bucket?.remaining_fraction
      if (typeof bucket?.name !== 'string' || !bucket.name.trim() || typeof remaining !== 'number' || remaining < 0 || remaining > 1) continue
      const duration = bucket.window === 'weekly' ? 10080 : bucket.window === '5h' ? 300 : undefined
      const reset = typeof bucket.reset_time === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(bucket.reset_time) ?
        Date.parse(bucket.reset_time) : undefined
      const window = quotaWindow(scope + ' · ' + bucket.name.trim(), 1 - remaining, reset, duration)
      if (window) windows.set(window.name, { ...window, scope })
    }
  }
  return [...windows.values()]
}

/** This fixed slash command is handled by the CLI itself. Keep slash commands enabled even when the profile
 * disables them for normal prompts. Never interpret generated prose, credits, or per-run token counters as quota. */
export async function readAntigravityQuota(c: Pick<ModelConnection, 'executable' | 'args'>, signal: AbortSignal): Promise<QuotaWindow[]> {
  signal.throwIfAborted()
  const env = cliEnvironment('antigravity')
  const query = (args: string[]) => new Promise<string>((resolve, reject) => {
    const cmd = command('antigravity', args, c)
    const proc = execFile(cmd.file, cmd.args, { cwd:tmpdir(), env, windowsHide:true, encoding:'utf8', signal, timeout:20000, maxBuffer:1024 * 1024 }, (error, output) => {
      // CLI diagnostics may identify the account. Only return normalized quota fields to Baton.
      if (error) reject(new Error(signal.aborted ? '已取消' : 'Antigravity CLI 未能读取套餐额度，请确认 agy 已登录后重试。'))
      else resolve(output)
    })
    proc.stdin?.end()
  })
  // Older print mode can send slash commands to the model. Local /usage arrived in agy 1.1.11.
  const version = /^(?:v)?(\d+)\.(\d+)\.(\d+)(?:\+[\w.-]+)?$/.exec((await query(['--version'])).trim())
  if (!version) throw new Error('无法确认 Antigravity CLI 是否支持本地额度查询')
  const [major, minor, patch] = version.slice(1).map(Number)
  if (major < 1 || (major === 1 && (minor < 1 || (minor === 1 && patch < 11)))) return []
  const stdout = await query(['--print', '/usage', '--disable-slash-commands=false', '--output-format', 'json', '--print-timeout', '15s'])
  let report: unknown
  try { report = JSON.parse(stdout) } catch { throw new Error('Antigravity CLI 的额度回复不是有效 JSON') }
  return parseAntigravityQuota(report)
}
