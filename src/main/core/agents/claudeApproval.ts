import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { isAbsolute, relative, resolve } from 'node:path'
import type { Writable } from 'node:stream'
import type { ChatWebSearchMode, ModelConnection } from '../../../shared/types'
import { PermissionDeniedError } from '../../../shared/permissionMode'
import { command } from './command'
import { ModelError } from './failure'
import { approveWorkspaceWrite, validateWorkspacePath, type AskForOperation } from './apiWorkspace'
import { isRecord } from './protocol'
import { validatePublicWebUrl } from '../webSnapshot'

const exec = promisify(execFile)
const tools = ['Read','Glob','Grep','Edit','Write']

/** Probe the actual configured executable, including a wrapper's fixed argv. Never start a writing session to probe. */
export async function supportsClaudeApproval(connection?: Pick<ModelConnection,'executable'|'args'>) {
  try {
    const cli = command('claude',['--help'],connection)
    const {stdout} = await exec(cli.file,cli.args,{windowsHide:true,timeout:5000,maxBuffer:256*1024})
    return ['--input-format','stream-json','--permission-prompts','--permission-prompt-tool','--safe-mode','--setting-sources','--strict-mcp-config'].every(flag => stdout.includes(flag)) &&
      /--permission-mode\s+<mode>[\s\S]{0,420}"manual"/.test(stdout)
  } catch (error) {
    if (error instanceof ModelError) throw error
    return false
  }
}

export function claudeAskArgs(model?:string, effort?:string, webSearch?: ChatWebSearchMode) {
  const enabledTools = webSearch === 'live' ? [...tools, 'WebSearch', 'WebFetch'] : tools
  return ['-p','--output-format','stream-json','--input-format','stream-json','--verbose',
    '--permission-mode','manual','--permission-prompts','host','--permission-prompt-tool','stdio',
    '--safe-mode','--setting-sources','','--settings',JSON.stringify({permissions:{ask:enabledTools}}),
    '--strict-mcp-config','--tools',enabledTools.join(','),...(model ? ['--model',model] : []),...(effort ? ['--effort',effort] : [])]
}

export function claudeUserMessage(prompt:string) {
  return JSON.stringify({type:'user',message:{role:'user',content:prompt},parent_tool_use_id:null}) + '\n'
}

/** Only this branch keeps stdin open. A denied tool can still yield a successful Claude result. */
export function claudeApprovalSession(cwd:string, attachments:string[], ask:AskForOperation, signal:AbortSignal, stdin:Writable,
  webSearch?: ChatWebSearchMode, checkUrl = validatePublicWebUrl) {
  let denied: PermissionDeniedError | undefined
  let active = true
  let decided = Promise.resolve()
  const pending = new Set<string>()
  let awaitingResponse = 0
  async function authorize(tool:string, input:Record<string,unknown>) {
    signal.throwIfAborted()
    if (denied) throw denied
    if (webSearch === 'live' && (tool === 'WebSearch' || tool === 'WebFetch')) {
      const query = tool === 'WebSearch' ? input.query : input.url
      if (typeof query !== 'string' || !query.trim() || query.length > 8192)
        throw new Error('联网工具参数无效')
      const detail = tool === 'WebFetch' ? await checkUrl(query, signal) : query.trim()
      signal.throwIfAborted()
      if (!await ask({kind:'tool', toolName:tool, title:tool === 'WebSearch' ? '联网搜索' : '读取网页', detail, cwd}, signal))
        throw new PermissionDeniedError('联网工具未获授权')
      return tool === 'WebFetch' ? {...input, url:detail} : input
    }
    const reading = tool === 'Read' || tool === 'Glob' || tool === 'Grep'
    if (!reading && tool !== 'Edit' && tool !== 'Write') throw new Error('未开放的工具：' + tool)
    const given = tool === 'Glob' || tool === 'Grep' ? (input.path ?? '.') : input.file_path
    if (typeof given !== 'string' || !given) throw new Error('工具路径无效')
    if (tool === 'Read' && attachments.includes(resolve(cwd,given))) return
    const raw = isAbsolute(given) ? (relative(cwd,given) || '.') : given
    if (reading) {
      if (tool === 'Glob' && (typeof input.pattern !== 'string' || isAbsolute(input.pattern) || input.pattern.split(/[\\/]/).includes('..'))) {
        throw new Error('搜索范围不在工作树内')
      }
      await validateWorkspacePath(cwd,raw,tool !== 'Read')
      return
    }
    const content = tool === 'Edit' ? input.new_string : input.content
    if (typeof content !== 'string' || (tool === 'Edit' && typeof input.old_string !== 'string')) throw new Error('编辑参数无效')
    await approveWorkspaceWrite(cwd,raw,{toolName:tool,content,oldString:tool === 'Edit' ? input.old_string as string : undefined,
      replaceAll:input.replace_all === true},ask,signal)
  }
  return {
    request(row:Record<string,unknown>) {
      const id = row.request_id
      const req = row.request
      if (typeof id !== 'string' || !isRecord(req) || pending.has(id)) {
        denied ??= new PermissionDeniedError('Claude 权限请求缺少有效标识或重复发送')
        this.finish()
        return
      }
      pending.add(id)
      awaitingResponse++
      decided = decided.then(async () => {
        let response
        try {
          if (req.subtype !== 'can_use_tool' || typeof req.tool_name !== 'string' || !isRecord(req.input)) throw new Error('不支持的权限请求')
          const checked = await authorize(req.tool_name,req.input)
          signal.throwIfAborted()
          response = {behavior:'allow',updatedInput:checked ?? req.input}
        } catch (error) {
          const message = error instanceof Error ? error.message : '操作未获授权'
          denied ??= error instanceof PermissionDeniedError ? error : new PermissionDeniedError(message)
          response = {behavior:'deny',message}
        }
        if (active && !stdin.destroyed && !stdin.writableEnded)
          stdin.write(JSON.stringify({type:'control_response',response:{subtype:'success',request_id:id,response}})+'\n')
        awaitingResponse--
      })
    },
    finish() {
      active = false
      if (awaitingResponse) denied ??= new PermissionDeniedError('Claude 在审批完成前结束本轮请求')
      if (!stdin.destroyed && !stdin.writableEnded) stdin.end()
    },
    failure() { return denied }
  }
}
