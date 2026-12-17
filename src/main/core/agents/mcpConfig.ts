import { access, realpath, stat } from 'node:fs/promises'
import { constants } from 'node:fs'
import { delimiter, extname, isAbsolute, join } from 'node:path'
import type { McpServerConfig } from '../../../shared/types'
import type { AgentRunOptions } from './driver'
import { MAX_MCP_ENV_KEYS, MAX_MCP_SERVERS, validMcpCommand, validateMcpServers } from '../../../shared/mcpConfig'

const MAX_CHECKED_ENV_KEYS = MAX_MCP_SERVERS * MAX_MCP_ENV_KEYS
const envKeyPattern = /^[a-zA-Z_][a-zA-Z0-9_]{0,127}$/
const reservedEnvKeys = new Set(['__proto__', 'constructor', 'prototype'])

function environmentValue(env: NodeJS.ProcessEnv, key: string) {
  if (env[key] !== undefined || process.platform !== 'win32') return env[key]
  const actual = Object.keys(env).find(name => name.toUpperCase() === key.toUpperCase())
  return actual === undefined ? undefined : env[actual]
}

/** Check whether named MCP environment variables are non-empty. Never expose or echo values. */
export function checkMcpEnvPresence(keys: unknown, env: NodeJS.ProcessEnv = process.env): Record<string, boolean> {
  if (!Array.isArray(keys)) return {}
  const result: Record<string, boolean> = Object.create(null)
  let count = 0
  for (const key of keys) {
    if (count >= MAX_CHECKED_ENV_KEYS) break
    if (typeof key !== 'string' || !envKeyPattern.test(key) || reservedEnvKeys.has(key.toLowerCase()) || key in result) continue
    result[key] = Boolean(environmentValue(env, key))
    count++
  }
  return { ...result }
}

/** Search only absolute PATH entries. Do not let a worktree shadow the configured server executable. */
async function executable(command: string, env: NodeJS.ProcessEnv): Promise<string> {
  const windows = process.platform === 'win32'
  const absolute = windows ? /^[a-z]:[\\/]/i.test(command) : isAbsolute(command)
  const candidates = absolute ? [command] : command.includes('/') || command.includes('\\') ? [] :
    (environmentValue(env,'PATH') ?? '').split(delimiter)
      .map(dir => dir.replace(/^"|"$/g,''))
      .filter(dir => windows ? /^[a-z]:[\\/]/i.test(dir) : isAbsolute(dir))
      .map(dir => join(dir, windows && !extname(command) ? command + '.exe' : command))
  for (const candidate of candidates) {
    if (windows && extname(candidate).toLowerCase() !== '.exe') continue
    try {
      const path = await realpath(candidate)
      if (!validMcpCommand(path)) continue
      if (windows && extname(path).toLowerCase() !== '.exe') continue
      if (!(await stat(path)).isFile()) continue
      await access(path, constants.X_OK)
      return path
    } catch { /* Only installed, executable files are candidates. */ }
  }
  throw new Error('找不到 MCP 可执行程序，请使用已安装的程序名或绝对路径（Windows 使用 .exe）')
}

type ClaudeServer =
  {type:'stdio'; command:string; args:string[]; env?:Record<string,string>} |
  {type:'http'; url:string; headers?:Record<string,string>}

function environmentReference(key: string) {
  return '$' + '{' + key + '}'
}

/** Claude resolves environment references itself. Keep credential values out of JSON and argv. */
export async function claudeMcpConfig(opts: Pick<AgentRunOptions,'mcpServers'|'permissionMode'>, readOnly: boolean,
  parentEnv: NodeJS.ProcessEnv = process.env) {
  // The existing approval broker only understands workspace file tools. Never introduce a separate approval route.
  if (opts.permissionMode === 'ask') return
  const servers = validateMcpServers(opts.mcpServers)?.filter(server => server.enabled && (!readOnly || server.readOnly === true))
  if (!servers?.length) return
  const env = {...parentEnv}
  // Worker env lookups can be case-sensitive on Windows; set one canonical name per requested key.
  function setEnv(key: string, value: string) {
    if (process.platform === 'win32') {
      for (const other of Object.keys(env)) if (other !== key && other.toUpperCase() === key.toUpperCase()) delete env[other]
    }
    env[key] = value
  }
  setEnv('CLAUDE_CODE_MCP_ALLOWLIST_ENV', '1')
  setEnv('ENABLE_CLAUDEAI_MCP_SERVERS', 'false')

  async function entry(server: McpServerConfig): Promise<[string, ClaudeServer]> {
    const keys = server.envKeys ?? []
    for (const key of keys) {
      const value = environmentValue(parentEnv,key)
      if (!value) {
        throw new Error('MCP 服务器「' + server.name + '」需要环境变量 ' + key + '，请在系统环境变量中设置后重启 Baton，或到「设置 → MCP 工具」停用它')
      }
      setEnv(key, value)
    }
    if (server.transport === 'http') {
      return [server.name, {type:'http', url:server.url!,
        ...(keys.length && {headers:{Authorization:'Bearer ' + environmentReference(keys[0])}})}]
    }
    return [server.name, {type:'stdio', command:await executable(server.command!,parentEnv), args:server.args ?? [],
      ...(keys.length && {env:Object.fromEntries(keys.map(key => [key,environmentReference(key)]))})}]
  }
  const entries: [string, ClaudeServer][] = []
  for (const server of servers) entries.push(await entry(server))
  return {config:{mcpServers:Object.fromEntries(entries)}, env}
}
