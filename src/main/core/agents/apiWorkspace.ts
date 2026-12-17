import { lstat, mkdir, open, readdir, realpath, rename, unlink } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative } from 'node:path'
import { randomUUID } from 'node:crypto'
import { isRecord, schemaValue } from './protocol'
import { toolCall } from './events'
import { maxWebQueryLength, maxWebResults, normalizeWebQuery, webReference, type WebSearchClient } from '../webSearch'
import { validatePublicWebUrl } from '../webSnapshot'
import type { AgentEvent } from '../../../shared/types'
import { PermissionDeniedError, type ApprovalOperation } from '../../../shared/permissionMode'

const maxFileBytes = 256 * 1024
const field = {type: 'string'}
export function fileTools(readOnly: boolean) {
  const definitions = [
    ['list_files', '列出工作区某目录的直接子项，根目录用 .'],
    ['read_file', '读取工作区相对路径的 UTF-8 文本文件，最大 256 KiB']
  ]
  if (!readOnly) definitions.push(['write_file', '创建或覆盖工作区内的 UTF-8 文件，content 为完整内容'])
  return definitions.map(([name, description]) => {
    const required = name === 'write_file' ? ['path', 'content'] : ['path']
    return { name, description, parameters: { type: 'object', additionalProperties: false,
      properties: Object.fromEntries(required.map(key => [key, field])), required } }
  })
}

export function safeName(part: string) {
  return part !== '..' && !/[<>:"|?*\x00-\x1f]/.test(part) && !/[. ]$/.test(part) &&
    !/^\.git$/i.test(part) && !/^git~\d+$/i.test(part) && !/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i.test(part)
}

/** Inspect existing components without creating any of the proposed path. */
export async function validateWorkspacePath(root: string, raw: string, allowRoot = false) {
  if (!raw || isAbsolute(raw) || /^[\\/]/.test(raw)) throw new Error('只能使用工作区相对路径')
  const parts = raw.split(/[\\/]/).filter(part => part && part !== '.')
  if (parts.some(part => !safeName(part)) || (!parts.length && !allowRoot)) throw new Error('路径超出允许范围')
  const base = await realpath(root)
  let path = base
  for (const part of parts) {
    path = join(path, part)
    const entry = await lstat(path).catch(err => {
      if (err.code !== 'ENOENT') throw err
      return undefined
    })
    if (!entry) continue
    if (entry.isSymbolicLink() || (!entry.isDirectory() && (!entry.isFile() || entry.nlink !== 1))) throw new Error('不能访问链接或特殊文件')
    const canonical = relative(base, await realpath(path))
    if (isAbsolute(canonical) || canonical.split(/[\\/]/).some(p => !safeName(p))) throw new Error('文件路径越界')
  }
  return path
}

export type AskForOperation = (op: ApprovalOperation, signal?:AbortSignal) => Promise<boolean>

async function snapshot(path: string) {
  const file = await open(path, 'r').catch((e:NodeJS.ErrnoException) => { if (e.code !== 'ENOENT') throw e })
  if (!file) return undefined
  try {
    const st = await file.stat({bigint:true})
    if (!st.isFile() || st.nlink !== 1n || st.size > BigInt(maxFileBytes)) throw new Error('文件类型或大小不支持审批预览')
    const data = Buffer.alloc(maxFileBytes + 1)
    const {bytesRead} = await file.read(data)
    if (bytesRead > maxFileBytes) throw new Error('文件超出审批预览范围')
    const text = new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(data.subarray(0,bytesRead))
    if (text.includes('\0')) throw new Error('无法预览二进制文件')
    return {id:st.dev + ':' + st.ino, text}
  } finally { await file.close() }
}

// A missing file can still acquire a different destination when an ancestor is renamed during approval.
export async function parentIdentity(path:string):Promise<string> {
  for (let parent = dirname(path); ; parent = dirname(parent)) {
    const st = await lstat(parent,{bigint:true}).catch((err:NodeJS.ErrnoException) => {
      if (err.code !== 'ENOENT' || dirname(parent) === parent) throw err
    })
    if (st) return parent + ':' + st.dev + ':' + st.ino
  }
}

/** An approval describes the file visible before the wait, including whether it already existed. */
export async function approveWorkspaceWrite(root:string, raw:string, operation:{toolName:string; content:string; oldString?:string; replaceAll?:boolean},
  ask:AskForOperation, signal:AbortSignal) {
  const path = await validateWorkspacePath(root, raw)
  const parent = await parentIdentity(path)
  const before = await snapshot(path)
  const edit = operation.oldString !== undefined
  const detail = (edit && operation.replaceAll ? '替换全部匹配\n' : '') + '修改前\n' +
    (edit ? operation.oldString : before?.text ?? '（新文件）') + '\n修改后\n' + operation.content
  signal.throwIfAborted()
  if (!await ask({kind:'file_write',toolName:operation.toolName,title:'修改文件',detail,path,cwd:root},signal))
    throw new PermissionDeniedError('用户拒绝了写入文件 ' + raw)
  signal.throwIfAborted()
  try {
    const current = await validateWorkspacePath(root, raw)
    const after = await snapshot(current)
    if (current === path && await parentIdentity(current) === parent && before?.id === after?.id && before?.text === after?.text) return
  } catch (error) {
    throw new PermissionDeniedError('审批后无法核对原目标：' + raw + ' · ' + (error instanceof Error ? error.message : String(error)))
  }
  throw new PermissionDeniedError('审批期间文件内容或目标已变化，请重新确认：' + raw)
}

/** Local file tools run in the API protocol. Each component must be an ordinary directory or file within the worktree. */
export async function executeFileTool(root: string, name: string, args: unknown, readOnly: boolean, signal: AbortSignal, ask?: AskForOperation) {
  signal.throwIfAborted()
  const tool = fileTools(readOnly).find(definition => definition.name === name)
  if (!tool) throw new Error('当前角色不能使用此工具')
  if (!args || typeof args !== 'object' || !('path' in args) || typeof args.path !== 'string') throw new Error('需要相对路径')
  const content = 'content' in args ? args.content : undefined
  if (name === 'write_file' && (typeof content !== 'string' || Buffer.byteLength(content) > maxFileBytes)) {
    throw new Error('文件内容必须为 256 KiB 以内的文本')
  }
  if (!schemaValue(args, tool.parameters)) throw new Error('工具参数与声明不符')
  const raw = args.path
  if (name !== 'write_file' && /^https?:\/\//i.test(raw)) throw new Error('此工具只读取本地工作区，外部资料需要具有外部读取能力的调查连接')
  if (ask && name === 'write_file') await approveWorkspaceWrite(root,raw,{toolName:name,content:content as string},ask,signal)
  const path = await validateWorkspacePath(root,raw,name === 'list_files')
  signal.throwIfAborted()
  if (name === 'list_files') {
    const files = await readdir(path, { withFileTypes: true })
    return files.filter(f => safeName(f.name) && (f.isFile() || f.isDirectory())).slice(0,1000).map(f => f.name + (f.isDirectory() ? '/' : '')).join('\n')
  }
  if (name === 'read_file') {
    const file = await open(path, 'r')
    try {
      const st = await file.stat()
      if (!st.isFile() || st.nlink !== 1 || st.size > maxFileBytes) throw new Error('文件类型或大小不支持')
      const data = Buffer.alloc(maxFileBytes + 1)
      const { bytesRead } = await file.read(data)
      if (bytesRead > maxFileBytes || data.subarray(0, bytesRead).includes(0)) throw new Error('文件过大或不是文本文件')
      return data.toString('utf8', 0, bytesRead)
    } finally { await file.close() }
  }
  const temp = join(dirname(path), '.baton-' + randomUUID())
  await mkdir(dirname(path),{recursive:true})
  await validateWorkspacePath(root,raw)
  const mode = await lstat(path).then(s=>s.mode, () => undefined)
  const file = await open(temp, 'wx', mode)
  try {
    try { await file.writeFile(content as string, { encoding: 'utf8', signal }) } finally { await file.close() }
    signal.throwIfAborted()
    await validateWorkspacePath(root,raw)
    await rename(temp, path)
    return '已写入 ' + raw
  } finally { await unlink(temp).catch(err => { if (err.code !== 'ENOENT') throw err }) }
}

export const maxChatWebCalls = 8
const webParameters = {
  web_search: {type:'object', additionalProperties:false, properties:{
    query: {type:'string', maxLength:maxWebQueryLength},
    maxResults: {type:'integer', minimum:1, maximum:maxWebResults}
  }, required:['query']},
  fetch_webpage: {type:'object', additionalProperties:false,
    properties:{ url: {type:'string', maxLength:4096} }, required:['url']}
}

export const webTools = [
  { name: 'web_search', description: '搜索公开网页，返回少量来源和摘要。关键词应是用户批准公开检索的内容。',
    parameters: webParameters.web_search },
  { name: 'fetch_webpage', description: '只读抓取公开网页的正文和来源信息。',
    parameters: webParameters.fetch_webpage }
]

export function isWebTool(name: string): name is 'web_search' | 'fetch_webpage' {
  return name === 'web_search' || name === 'fetch_webpage'
}

export async function executeWebTool(cwd: string, name: 'web_search' | 'fetch_webpage', args: unknown,
  client: WebSearchClient, signal: AbortSignal, emit: (event: AgentEvent) => void, ask?: AskForOperation) {
  signal.throwIfAborted()
  if (!isRecord(args) || !schemaValue(args, webParameters[name])) throw new Error('联网工具参数与声明不符')
  const search = name === 'web_search'
  let detail: string
  if (search) {
    detail = normalizeWebQuery(args.query as string)
    if (!detail || (args.query as string).length > maxWebQueryLength) throw new Error('搜索关键词须为 1–400 字')
  } else {
    const url = args.url as string
    if (!url || url.length > 4096) throw new Error('需要长度不超过 4096 字符的公开网址')
    // Preflight before any permission request. The actual fetch checks and pins DNS again after approval.
    detail = await validatePublicWebUrl(url, signal)
  }
  const title = search ? '联网搜索' : '读取网页'
  emit(toolCall(name, search ? { query: detail } : { url: detail }))
  signal.throwIfAborted()
  if (ask && !await ask({ kind:'tool', toolName:name, title, detail, cwd }, signal))
    throw new PermissionDeniedError('用户拒绝了' + title)
  signal.throwIfAborted()
  const result = search ? await client.search(detail, args.maxResults as number | undefined, signal) : await client.fetchPage(detail, signal)
  signal.throwIfAborted()
  const summary = result.ok ? (Array.isArray(result.data) ? '已找到 ' + result.data.length + ' 条公开结果' : '已读取网页正文') : result.message
  return { ok: result.ok, content: webReference(result.ok ? result.data : { error: result.message }), summary }
}
