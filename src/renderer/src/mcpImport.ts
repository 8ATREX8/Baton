import { msg } from '../../shared/locale'
import type { McpServerConfig } from '../../shared/types'
import { validateMcpServers } from '../../shared/mcpConfig'

/** What one paste produced: the servers to merge, or the reasons nothing was imported. */
export type McpImport =
  | { ok: true; servers: McpServerConfig[]; notes: string[] }
  | { ok: false; errors: string[] }

const NAME = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/
const BEARER_REF = /^Bearer\s+\$\{([a-zA-Z_][a-zA-Z0-9_]{0,127})\}$/
const KNOWN = new Set(['type', 'transport', 'command', 'args', 'url', 'env', 'headers', 'disabled', 'enabled', 'readOnly'])

/** Line and column of a character offset, both counted from 1. */
function where(text: string, offset: number) {
  const before = text.slice(0, offset).split('\n')
  return msg('第 {0} 行第 {1} 列', before.length, before.at(-1)!.length + 1)
}

function parseJson(text: string): { value?: unknown; error?: string } {
  try { return { value: JSON.parse(text) } } catch (first) {
    // A copied entry often lacks the outer braces: "github": { ... }
    if (/^\s*"/.test(text)) {
      try { return { value: JSON.parse('{' + text.trim().replace(/,\s*$/, '') + '}') } } catch { /* report the original error */ }
    }
    const at = /position (\d+)/.exec(String((first as Error).message))
    return { error: msg('JSON 格式有误') + (at ? msg("（") + where(text, Number(at[1])) + msg('附近）') : '') + msg('，请检查逗号、引号和括号是否成对。') }
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const looksLikeServer = (v: unknown) => isObject(v) && ('command' in v || 'url' in v)

/** Find the name → server map in a pasted snippet: `{ mcpServers: {...} }`, a bare map, or one named entry. */
function serverMap(value: unknown): Record<string, unknown> | string {
  if (!isObject(value)) return msg('内容需要是 JSON 对象，例如 { "mcpServers": { "名称": { "command": "…" } } }。')
  if ('mcpServers' in value) return isObject(value.mcpServers) ? value.mcpServers : msg('mcpServers 需要是「名称 → 配置」的对象。')
  if (looksLikeServer(value)) return msg('缺少服务器名称：请粘贴 { "名称": { … } } 或完整的 mcpServers 片段。')
  if (Object.keys(value).length && Object.values(value).every(looksLikeServer)) return value
  return msg('没有找到 mcpServers：每个服务器需要 command（本地程序）或 url（远程地址）。')
}

/**
 * Turn a standard `mcpServers` snippet (Claude Desktop / Claude Code / Cursor style) into Baton declarations.
 * Credentials never enter Baton: `env` keeps only variable names, and the only accepted header is
 * `Authorization: Bearer ${VAR}`. Messages name servers and fields, never pasted values.
 */
export function parseMcpImport(text: string): McpImport {
  if (!text.trim()) return { ok: false, errors: [msg('请先粘贴 mcpServers JSON。')] }
  const parsed = parseJson(text)
  if (parsed.error) return { ok: false, errors: [parsed.error] }
  const map = serverMap(parsed.value)
  if (typeof map === 'string') return { ok: false, errors: [map] }
  const errors: string[] = [], notes: string[] = [], servers: McpServerConfig[] = []
  const droppedValues: string[] = [], ignored = new Set<string>()
  for (const [name, raw] of Object.entries(map)) {
    const label = msg("「") + name + msg("」")
    if (!NAME.test(name)) { errors.push(label + msg('的名称只能用字母、数字、下划线或连字符，最多 64 个字符。')); continue }
    if (!isObject(raw)) { errors.push(label + msg('的配置需要是对象。')); continue }
    Object.keys(raw).filter(k => !KNOWN.has(k)).forEach(k => ignored.add(k))
    const type = String(raw.type ?? raw.transport ?? (raw.url !== undefined ? 'http' : 'stdio')).toLowerCase()
    const transport = type === 'stdio' ? 'stdio' : ['http', 'streamable-http', 'streamablehttp'].includes(type) ? 'http' : undefined
    if (!transport) { errors.push(label + msg('使用') + (type === 'sse' ? ' SSE ' : msg("「") + type + msg("」")) + msg('传输，Baton 目前只支持 stdio 和 HTTP。')); continue }
    let envKeys: string[] = []
    if (raw.env !== undefined) {
      if (!isObject(raw.env)) { errors.push(label + msg('的 env 需要是对象。')); continue }
      envKeys = Object.keys(raw.env)
      // A reference to the same variable ("KEY": "${KEY}") says nothing more; anything else was a value we dropped.
      if (Object.entries(raw.env).some(([k, v]) => v !== '' && v !== '$' + '{' + k + '}')) droppedValues.push(name)
    }
    if (raw.headers !== undefined) {
      const headers = isObject(raw.headers) ? Object.entries(raw.headers) : []
      const auth = headers.length === 1 && headers[0][0].toLowerCase() === 'authorization' && typeof headers[0][1] === 'string'
        ? BEARER_REF.exec(headers[0][1]) : null
      if (!auth) {
        errors.push(label + msg('的 headers 无法导入：Baton 只接受一个 Authorization: Bearer ${环境变量名}，令牌本身请放在系统环境变量里。'))
        continue
      }
      envKeys = [...envKeys, auth[1]]
    }
    const server = {
      id: crypto.randomUUID(), name, transport, enabled: raw.disabled !== true && raw.enabled !== false,
      ...(raw.readOnly === true && { readOnly: true }),
      ...(transport === 'stdio' ? { command: raw.command, ...(raw.args !== undefined && { args: raw.args }) } : { url: raw.url }),
      ...(envKeys.length && { envKeys })
    }
    if (transport === 'http' && raw.command !== undefined) { errors.push(label + msg('同时填写了 url 和 command，请只保留一种。')); continue }
    try {
      servers.push(validateMcpServers([server])![0])
    } catch (err) {
      errors.push(String((err as Error).message)
        .replace(/^MCP 第 1 项的 ?/, label + msg('的 '))
        .replace(/） 无效$/, msg('）无效'))
        .replace(/([\u4e00-\u9fff])\s*envKeys\s*([\u4e00-\u9fff])/g, msg('$1环境变量名$2'))
        .replace(/envKeys/g, msg('环境变量名')) + msg("。"))
    }
  }
  const names = new Set<string>()
  for (const s of servers) {
    if (names.has(s.name.toLowerCase())) errors.push(msg("「") + s.name + msg('」重复出现，名称不区分大小写。'))
    names.add(s.name.toLowerCase())
  }
  if (errors.length) return { ok: false, errors }
  if (!servers.length) return { ok: false, errors: [msg('mcpServers 是空的，没有可导入的服务器。')] }
  if (droppedValues.length) notes.push(msg('已丢弃') + droppedValues.map(n => msg("「") + n + msg("」")).join(msg("、")) + msg('的 env 取值，只保留变量名；请在系统环境变量中设置后重启 Baton。'))
  if (ignored.size) notes.push(msg('已忽略 Baton 暂不支持的字段：') + [...ignored].join(msg("、")) + msg("。"))
  return { ok: true, servers, notes }
}

/**
 * Merge imported servers into the list. A server whose name already exists keeps its id, on/off state and (unless
 * the paste says otherwise) its read-only mark, and takes the pasted declaration; new names are appended.
 */
export function mergeMcpServers(current: readonly McpServerConfig[], imported: readonly McpServerConfig[]) {
  const next = [...current], replaced: string[] = [], added: string[] = []
  for (const server of imported) {
    const at = next.findIndex(s => s.name.toLowerCase() === server.name.toLowerCase())
    if (at < 0) { next.push(server); added.push(server.name); continue }
    const { readOnly } = next[at]
    next[at] = { ...server, id: next[at].id, enabled: next[at].enabled, ...(server.readOnly === undefined && readOnly !== undefined && { readOnly }) }
    replaced.push(next[at].name)
  }
  return { next, added, replaced }
}
