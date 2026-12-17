import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { AgentEvent } from '../../../shared/types'
import { toolCall, toolResult, usage } from './events'
import { parseAnswerText } from './protocol'
import { ModelError } from './failure'

const personal = 'oauth-personal'

/** Check the same settings scopes as Gemini before handing it a prompt. Only the auth selector is needed.
 * Gemini decides whether workspace/managed settings are trusted, so both their presence and absence must be safe. */
export function checkGeminiLogin(cwd: string) {
  function selected(path: string): string | undefined {
    let content: string
    try { content = readFileSync(path, 'utf8') }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return
      throw new Error('无法读取 Gemini CLI 登录设置：' + path)
    }
    try {
      // CLI settings use JSON with comments. Leave quoted strings (including URLs) intact.
      const json = content.replace(/"(?:\\.|[^"\\])*"|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g, match => match.startsWith('/') ? ' ' : match)
      return JSON.parse(json).security?.auth?.selectedType
    } catch { throw new ModelError('protocol', '无法解析 Gemini CLI 登录设置：' + path) }
  }
  const configDir = process.platform === 'win32' ? 'C:\\ProgramData\\gemini-cli' :
    process.platform === 'darwin' ? '/Library/Application Support/GeminiCli' : '/etc/gemini-cli'
  const system = resolve(cwd, process.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH || join(configDir, 'settings.json'))
  const user = selected(resolve(cwd, process.env.GEMINI_CLI_HOME || homedir(), '.gemini', 'settings.json'))
  const base = user ?? selected(resolve(cwd, process.env.GEMINI_CLI_SYSTEM_DEFAULTS_PATH || join(dirname(system), 'system-defaults.json')))
  const project = selected(join(cwd, '.gemini', 'settings.json'))
  if ([base, project, selected(system)].some(method => method != null && method !== personal)) {
    throw new ModelError('auth', 'Gemini CLI 此连接使用本机 Google 登录。请在终端运行 gemini，选择 Sign in with Google，并核对工作区与系统的认证设置。')
  }
}

/** Gemini CLI selects a tier only through the callable model ID, which `--model` already carries. A model@effort option has no
 *  argument to ride on, so refuse it rather than run every tier identically. */
export function geminiArgs(model?: string, schema?: string, effort?: string, readOnlyChat = false): string[] {
  if (effort) throw new ModelError('protocol', 'Gemini CLI 不能单独指定推理强度。请在连接中改选目录里带推理档的模型 ID，或取消勾选 ' + (model ?? '') + '@' + effort)
  return ['--output-format', 'stream-json', '--approval-mode', schema || readOnlyChat ? 'plan' : 'auto_edit', ...(model ? ['--model', model] : [])]
}

interface GeminiRecord {
  type?: string
  role?: string
  content?: string
  delta?: boolean
  tool_name?: string
  parameters?: unknown
  output?: string
  status?: string
  message?: string
  error?: { message?: string }
  stats?: Parameters<typeof usage>[0]
}

/** Messages arrive as deltas. Emit one answer at a tool boundary or at completion so markers and JSON stay intact. */
export function geminiParser(schema?: object) {
  let chunks: string[] = []
  let diagnostic: string | undefined
  return (row: GeminiRecord, onAnswer?: (value: unknown) => void): AgentEvent[] => {
    const events: AgentEvent[] = []
    if (row.type === 'message' && row.role === 'assistant' && typeof row.content === 'string') {
      if (row.delta) chunks.push(row.content)
      else chunks = [row.content]
    } else if (row.type === 'error') {
      diagnostic = row.message
    } else if (row.type === 'tool_result') {
      events.push(toolResult(row.error?.message ?? row.output, row.status === 'success'))
    } else if (row.type === 'tool_use' || row.type === 'result') {
      const text = chunks.join('').trim()
      chunks = []
      if (text) events.push({ kind:'text', text })
      if (row.type === 'tool_use') {
        events.push(toolCall(row.tool_name ?? 'Gemini', row.parameters))
      } else {
        events.push(...usage(row.stats))
        if (row.status !== 'success') {
          events.push({ kind:'error', message:row.error?.message || diagnostic || 'Gemini CLI 执行失败' })
        } else if (schema) {
          onAnswer?.(parseAnswerText(text))
        }
      }
    }
    return events
  }
}
