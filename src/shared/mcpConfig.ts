import { msg } from './locale'
import type { McpServerConfig } from './types'

export const MAX_MCP_SERVERS = 50
export const MAX_MCP_ENV_KEYS = 32
const fields = new Set(['id','name','transport','command','args','url','envKeys','enabled','readOnly'])
const identifier = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/
const envName = /^[a-zA-Z_][a-zA-Z0-9_]{0,127}$/
const reservedNames = new Set(['__proto__','constructor','prototype'])
const shells = /^(?:cmd|command|powershell|pwsh|bash|sh|zsh|fish|dash|ksh|csh|tcsh|wscript|cscript|mshta)(?:\.exe)?$/i
const commandName = /^[a-zA-Z0-9][a-zA-Z0-9_.+-]{0,127}$/
const absoluteCommand = /^(?:[a-zA-Z]:[\\/]|\/)(?:[\p{L}\p{N}_.+() -]+[\\/])*[\p{L}\p{N}_.+() -]+$/u
const secretOption = /^-{1,2}(?:[a-z0-9_-]*(?:token|password|passwd|secret|credential|api[-_]?key|authorization|auth[-_]?key|bearer|cookie)[a-z0-9_-]*|auth|key|header|headers|env)(?:=|$)/i
const protectedEnv = new Set(['CLAUDE_CODE_MCP_ALLOWLIST_ENV','ENABLE_CLAUDEAI_MCP_SERVERS'])
const secretAssignment = /^[a-zA-Z_][a-zA-Z0-9_]*=/
const httpUrl = /^https?:\/\//i
const nonText = /[\x00-\x1f\x7f]/

function unsafeUrl(value: string) {
  try {
    const url = new URL(value)
    return !['http:', 'https:'].includes(url.protocol) || !url.hostname || !!(url.username || url.password || url.search || url.hash) ||
      /[?#\\\s]/u.test(value) || /\$\{/.test(value)
  } catch { return true }
}

/** Accept a single executable name or an absolute path, never a shell expression or a worktree-relative program. */
export function validMcpCommand(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 512 || value.trim() !== value ||
      (!commandName.test(value) && !absoluteCommand.test(value))) return false
  const parts = value.split(/[\\/]/)
  return !parts.some(part => part === '.' || part === '..' || /[. ]$/.test(part)) &&
    !shells.test(parts.at(-1)!) && !/\.(?:cmd|bat|ps1|sh|vbs|js|jse|wsf)$/i.test(value)
}

function validArg(arg: unknown): arg is string {
  // Credentials are declared through envKeys, not passed as argv or URL authentication.
  return typeof arg === 'string' && arg.length <= 2048 && !nonText.test(arg) &&
    !secretOption.test(arg) && !secretAssignment.test(arg) && !/^-(?:[HEe])(?:.|$)/.test(arg) &&
    !/\$\{|\b(?:Bearer|Basic)\s+|\b(?:Authorization|Cookie)\s*:/i.test(arg) &&
    !(httpUrl.test(arg) && unsafeUrl(arg)) &&
    !/^--[^=]+=(?:https?:\/\/)/i.test(arg)
}

function fieldError(index: number, field: string): never {
  // Never echo a rejected value: it may contain a credential.
  throw new Error(msg('MCP 第 ') + (index + 1) + msg(' 项的 ') + field + msg(' 无效'))
}

/** Shared validation for the settings form and persistence. Rebuild from known fields only. */
export function validateMcpServers(value: unknown): McpServerConfig[] | undefined {
  if (value === undefined) return
  if (!Array.isArray(value) || value.length > MAX_MCP_SERVERS) throw new Error(msg('MCP 配置必须是最多 50 项的列表'))
  const ids = new Set<string>(), names = new Set<string>()
  return value.map((raw: unknown, index): McpServerConfig => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some(key => !fields.has(key)))
      fieldError(index, msg('字段（凭证只允许配置环境变量名）'))
    const s = raw as Record<string, unknown>
    for (const key of ['id','name'] as const) {
      const text = s[key]
      const used = key === 'id' ? ids : names
      if (typeof text !== 'string' || !identifier.test(text) || reservedNames.has(text.toLowerCase()) || used.has(text.toLowerCase()))
        fieldError(index, key + msg('（须为唯一的字母、数字、下划线或连字符标识）'))
      used.add(text.toLowerCase())
    }
    if (typeof s.enabled !== 'boolean') fieldError(index, 'enabled')
    if (s.readOnly !== undefined && typeof s.readOnly !== 'boolean') fieldError(index, 'readOnly')
    let keys: string[] | undefined
    if (s.envKeys !== undefined) {
      if (!Array.isArray(s.envKeys) || s.envKeys.length > MAX_MCP_ENV_KEYS ||
          s.envKeys.some(key => typeof key !== 'string' || !envName.test(key) || reservedNames.has(key.toLowerCase()) || protectedEnv.has(key.toUpperCase())) ||
          new Set(s.envKeys.map(key => key.toUpperCase())).size !== s.envKeys.length) fieldError(index, msg('envKeys（只允许环境变量名）'))
      keys = [...s.envKeys]
    }
    const common = { id:s.id as string, name:s.name as string, enabled:s.enabled as boolean,
      ...(s.readOnly !== undefined && {readOnly:s.readOnly as boolean}), ...(keys !== undefined && {envKeys:keys}) }
    if (s.transport === 'stdio') {
      if (!validMcpCommand(s.command) || s.url !== undefined) fieldError(index, msg('stdio command（只允许独立可执行程序名或绝对路径）'))
      if (s.args !== undefined && (!Array.isArray(s.args) || s.args.length > 64 || !s.args.every(validArg)))
        fieldError(index, msg('args（请使用独立参数，凭证通过环境变量名提供）'))
      return {...common, transport:'stdio', command:s.command, ...(s.args !== undefined && {args:[...(s.args as string[])]})}
    }
    if (s.transport === 'http') {
      if (typeof s.url !== 'string' || s.url.length > 2048 || !httpUrl.test(s.url) || unsafeUrl(s.url) ||
          s.command !== undefined || s.args !== undefined) fieldError(index, msg('http url（仅允许无内嵌凭证的 HTTP(S) 地址）'))
      // The contract has no header-name mapping. One explicit key is the HTTPS bearer credential.
      if (keys?.length && (keys.length !== 1 || !s.url.toLowerCase().startsWith('https://'))) fieldError(index, msg('HTTP envKeys（HTTPS 仅支持一个 Bearer 变量名）'))
      return {...common, transport:'http', url:s.url}
    }
    return fieldError(index, 'transport')
  })
}
