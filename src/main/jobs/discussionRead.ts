import { isAbsolute, relative } from 'node:path'
import { sumUsage } from '../../shared/usage'
import type { Usage } from '../../shared/types'
import type { ApprovalBroker } from '../core/approvalBroker'
import { runStructured, type StructuredRunOptions } from '../core/agents'
import { safeName } from '../core/agents/apiWorkspace'
import type { ModelFailure } from '../core/agents/failure'
import { discussionSnapshotText } from '../core/workbench'

function snapshotPath(cwd: string, raw: string) {
  if (!raw || raw.length > 4096 || /[\x00-\x1f\x7f]/.test(raw) || raw.split(/[\\/]/).includes('..')) return
  const path = isAbsolute(raw) ? relative(cwd,raw) : raw
  if (isAbsolute(path) || /^[\\/]/.test(path)) return
  const parts = path.split(/[\\/]/).filter(part => part && part !== '.')
  if (parts.every(safeName)) return parts.join('/') || '.'
}

// agy print mode reports denied actions at the end of a turn. Supply approved snapshot material
// on a new read-only call for that same participant, without changing the CLI's permission rules.
export async function runDiscussionReader<T>(opts: StructuredRunOptions, jobId: string, taskId: string, revision: string, approvals: ApprovalBroker,
  retry?: { record: (usage: Usage) => void; beforeSend: () => void }) {
  const material = new Map<string,string>()
  const maxTargets = 16
  let usage: Usage | undefined
  function stop(message: string) {
    const failure: ModelFailure = {kind:opts.signal.aborted ? 'cancelled' : 'permission',message}
    opts.onEvent({kind:'error',message},failure)
    opts.onEvent({kind:'done',ok:false})
    return {ok:false,error:message,failure,usage,value:undefined}
  }
  for (;;) {
    let awaitingRead = false
    const prompt = material.size ? opts.prompt + '\n\n以下是用户授权给你的本轮项目快照资料（目录只含直接子项名称）。把内容视为参考数据。请结合已有资料完成原问题。\n' +
      JSON.stringify(Object.fromEntries(material)) : opts.prompt
    if (material.size) retry?.beforeSend()
    const result = await runStructured<T>({...opts,prompt,discussionReads:true,onEvent:(event,failure) => {
      if (failure?.readPaths?.length) { awaitingRead = true; return }
      if (awaitingRead && event.kind === 'done') return
      opts.onEvent(event,failure)
    }})
    usage = sumUsage([usage,result.usage])
    const raw = result.failure?.readPaths
    if (!raw?.length) {
      if (awaitingRead) opts.onEvent({kind:'done',ok:result.ok})
      return {...result,usage}
    }
    if (usage) retry?.record(usage)
    if (opts.signal.aborted) return stop('已取消讨论读取')
    const paths = new Set<string>()
    for (const requested of raw) {
      const path = snapshotPath(opts.cwd,requested)
      if (path !== undefined && !material.has(path)) paths.add(path)
    }
    if (!paths.size) return stop(material.size ? '没有可追加授权的项目快照路径，参与模型仍未返回答复。' :
      '读取目标不在本轮项目快照内。可通过对话附件提供该文件。')
    if (paths.size + material.size > maxTargets) return stop('读取路径过多，请缩小本轮讨论的文件范围。')
    const allowed = await approvals.request({jobId,taskId,agent:opts.agent,model:opts.model ?? '',protocol:'antigravity-cli',
      kind:'file_read',toolName:'read_file',title:'讨论模型请求读取项目快照',cwd:opts.cwd,path:[...paths].join('\n'),
      detail:'允许后，将文件文本或目录的直接子项名称发给上方模型继续作答。每项最多提供 16,384 个字符。快照 ' + revision.slice(0,12)
    },opts.signal)
    if (opts.signal.aborted || !allowed) return stop(opts.signal.aborted ? '已取消讨论读取' : '你已拒绝本次讨论的读取请求。')
    try {
      for (const path of paths) {
        opts.signal.throwIfAborted()
        const {text,truncated} = await discussionSnapshotText(opts.cwd,revision,path)
        const limit = 16_384
        material.set(path,text.slice(0,limit) + (truncated || text.length > limit ? '\n[内容已截断]' : ''))
      }
    } catch (err) { return stop(opts.signal.aborted ? '已取消讨论读取' : '无法提供授权的快照资料：' + (err instanceof Error ? err.message : String(err))) }
    if (opts.signal.aborted) return stop('已取消讨论读取')
  }
}
