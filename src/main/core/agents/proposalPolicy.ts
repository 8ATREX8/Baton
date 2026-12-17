import { readFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type { ModelConnection } from '../../../shared/types'
import { protocolCapabilities } from '../../../shared/protocolCapabilities'

type Policy = {blocked:string} | {args:string[]}

// A TOML table override merges with inherited MCP entries. Only accept simple, addressable
// server tables, then override each enabled flag. Never copy or reconstruct provider/auth data.
function codexPolicy(cwd:string):Policy {
  // Windows workers see a case-sensitive copy of the environment inherited by the CLI.
  const key = process.platform === 'win32'
    ? Object.keys(process.env).find(name => name.toUpperCase() === 'CODEX_HOME') : 'CODEX_HOME'
  const home = (key && process.env[key]) || join(homedir(),'.codex')
  const blocked = '无法在保留 Codex 原路由和认证的同时隔离工具，请改选其他队长。'
  if (!isAbsolute(home)) return {blocked}
  const files = new Set([join(home,'config.toml')])
  // The user's default config is not a project layer when CODEX_HOME points elsewhere.
  for (let dir = resolve(cwd); relative(homedir(),dir); dir = dirname(dir)) {
    files.add(join(dir,'.codex','config.toml'))
    if (dir === dirname(dir)) break
  }
  const servers = new Set<string>()
  for (const file of files) {
    let config:string
    try { config = readFileSync(file,'utf8') }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      return {blocked}
    }
    for (const line of config.split(/\r?\n/)) {
      const text = line.trim()
      if (!text || text.startsWith('#')) continue
      // Escaped keys and layered profiles cannot be safely enumerated with this narrow grammar.
      if (/\\(?:u[0-9a-f]{4}|U[0-9a-f]{8}|x[0-9a-f]{2})/i.test(text) || /^["']?profile["']?\s*=/.test(text)) return {blocked}
      if (!text.includes('mcp_servers')) continue
      const match = /^\[\s*mcp_servers\s*\.\s*([a-zA-Z0-9_-]+)(?:\.[a-zA-Z0-9_-]+)*\s*\]\s*(?:#.*)?$/.exec(text)
      if (!match) return {blocked}
      servers.add(match[1])
    }
  }
  return {args:[...servers].flatMap(name => ['-c','mcp_servers.' + name + '.enabled=false'])}
}

export function proposalPolicy(connection:ModelConnection, cwd = tmpdir()):Policy {
  const {protocol,args} = connection
  if (protocol !== 'codex-cli' && protocol !== 'claude-cli') return {args:[]}
  const reserved = protocolCapabilities[protocol].reservedArgs
  if (args?.some(arg => arg === '--' || reserved?.test(arg) ||
      /^--(?:search|ignore-user-config|fallback-model|bare|remote|local-provider|oss)(?:=|$)/i.test(arg))) {
    return {blocked:'额外 CLI 参数与配队的原路由、认证或工具隔离冲突，请改选其他队长。'}
  }
  return protocol === 'codex-cli' ? codexPolicy(cwd) : {args:[]}
}
