import { spawnAgentProcess } from './spawnAgentProcess'
import { tmpdir } from 'node:os'
import { createInterface } from 'node:readline'
import type { DiscoveredModel, ModelConnection } from '../../../shared/types'
import { cliEnvironment, command, type NativeAgent } from './command'
import { catalogOptions, isCodexEffort, modelReasoning, type CatalogModel } from '../../../shared/modelReasoning'
import { claudeBenchmarkModel } from '../../../shared/modelMatch'

/** Metadata-only handshake with the driver-selected CLI. */
export async function cliModels(c: ModelConnection, native?: NativeAgent): Promise<DiscoveredModel[]> {
  const codex = native === 'codex', claude = native === 'claude', gemini = native === 'gemini'
  const antigravity = native === 'antigravity'
  const args = antigravity ? ['models'] : gemini ? ['models','list','--output-format','json'] : codex ? ['app-server','--listen','stdio://'] : claude ?
    ['-p','--input-format','stream-json','--output-format','stream-json','--verbose','--no-session-persistence','--strict-mcp-config','--tools','','--settings','{"disableAllHooks":true}'] : []
  const cmd = command(native,args,c)
  const { child:proc, killWindows:killTree } = spawnAgentProcess(cmd.file,cmd.args,{cwd:tmpdir(),env:cliEnvironment(native),windowsHide:true,detached:process.platform!=='win32'})
  const results: CatalogModel[] = []
  function add(id: unknown, label: unknown, efforts?: unknown, resolved?: unknown) {
    if (typeof id !== 'string' || !id.trim()) return
    const name = typeof label === 'string' && label ? label : id
    results.push({ id, label:name, efforts, benchmarkModel:claude ? claudeBenchmarkModel(id,name,resolved) : undefined })
  }
  const send = (v: object) => proc.stdin.write(JSON.stringify(v)+'\n')
  let complete = false
  try {
    await new Promise<void>((accept,reject)=>{
      let bytes = 0, requestId = 1
      const cursors = new Set<string>()
      const timer=setTimeout(()=>fail(new Error('发现模型超时，可重试或手动录入')),15000)
      function fail(err: Error) { if (!complete) { complete=true;clearTimeout(timer);reject(err) } }
      function done() { if (!complete) { complete=true;clearTimeout(timer);accept() } }
      const json: Buffer[] = []
      proc.stdout.on('data', (chunk: Buffer)=>{
        bytes += chunk.length
        if (bytes > 8*1024*1024) return fail(new Error('模型目录过大'))
        if (gemini && !complete) json.push(chunk)
      })
      proc.stderr.resume() // Diagnostics may include account data; do not persist them.
      proc.once('error',fail)
      proc.stdin.on('error',fail)
      proc.once('close',code=>{
        if (complete) return
        if (antigravity) {
          if (code === 0 && results.length) return done()
          return fail(new Error('Antigravity CLI 未返回可用模型。请在终端运行 agy 登录，然后运行 agy models 核对目录。'))
        }
        if (!gemini || code !== 0) return fail(new Error('CLI 没有返回模型目录（退出码 '+code+'），可手动录入'))
        try {
          const rows: unknown = JSON.parse(Buffer.concat(json).toString('utf8'))
          if (!Array.isArray(rows)) throw new Error()
          for (const m of rows) add(m?.modelId ?? m?.id, m?.name ?? m?.displayName, [])
          done()
        } catch { fail(new Error('Gemini CLI 未返回兼容的模型目录，请检查 CLI 版本或手动录入')) }
      })
      if (gemini) {
        proc.stdin.end()
        return
      }
      createInterface({input:proc.stdout,crlfDelay:Infinity}).on('line',line=>{
        if (complete) return
        if (antigravity) {
          const [id, label] = line.split('\t')
          if (id?.trim() && label?.trim()) add(id.trim(), label.trim(), [])
          return
        }
        let row
        try { row=JSON.parse(line) } catch { return }
        if (!row || typeof row!=='object') return
        if (codex) {
          if (row.id!==requestId) return
          if (row.error) return fail(new Error('Codex 模型枚举失败：'+String(row.error.message)))
          if (requestId===1) {
            send({method:'initialized'})
            send({id:++requestId,method:'model/list',params:{includeHidden:false,limit:100}})
            return
          }
          if (!Array.isArray(row.result?.data)) return fail(new Error('Codex 未返回兼容的模型目录'))
          for (const m of row.result.data) {
            const id=m?.model ?? m?.id
            if (m?.hidden || typeof id!=='string' || !id || id.includes('@')) continue
            const label=m.displayName||id
            const efforts = Array.isArray(m.supportedReasoningEfforts)
              ? m.supportedReasoningEfforts.map((opt: { reasoningEffort?: unknown }) => opt?.reasoningEffort).filter(isCodexEffort) : undefined
            if (m.supportedReasoningEfforts?.length && efforts?.length === 0) {
              return fail(new Error('Codex 模型目录没有可识别的推理强度，未更新已有设置'))
            }
            add(id,label,efforts)
          }
          const cursor=row.result.nextCursor
          if (cursor == null || cursor === '') return done()
          if (typeof cursor!=='string' || cursors.has(cursor) || cursors.size>=100) return fail(new Error('Codex 模型目录分页异常'))
          cursors.add(cursor)
          send({id:++requestId,method:'model/list',params:{includeHidden:false,limit:100,cursor}})
        } else if (claude) {
          if (row.type!=='control_response' || row.response?.request_id!=='baton-models') return
          const options=row.response.response?.models
          if (!Array.isArray(options)) return fail(new Error('当前 Claude Code 未返回模型目录，可手动录入'))
          for (const m of options) add(m?.value,m?.displayName,m?.supportsEffort === false ? [] : m?.supportedEffortLevels,m?.resolvedModel)
          done()
        } else if (row.type==='models') {
          if (!Array.isArray(row.models)) return fail(new Error('CLI 模型目录格式不正确'))
          for (const m of row.models) add(m?.id,m?.label,m?.reasoningEfforts)
          done()
        } else if (row.type==='error') fail(new Error('CLI 模型枚举失败：'+String(row.message)))
      })
      if (antigravity) proc.stdin.end()
      else if (codex) send({id:1,method:'initialize',params:{clientInfo:{name:'baton',version:'1.0.0'}}})
      else if (claude) send({type:'control_request', request_id:'baton-models', request:{subtype:'initialize'}})
      else proc.stdin.end(JSON.stringify({type:'models'})+'\n')
    })
    const options = catalogOptions(results)
    if (antigravity || gemini) return options.map(({id, label}) => {
      const reasoning = modelReasoning({id, label}, c.protocol)
      return reasoning ? {id, label, reasoning} : {id, label, noReasoningEfforts:true}
    })
    return options
  } finally {
    proc.stdin.end()
    if (proc.pid && proc.exitCode===null && proc.signalCode===null) {
      if (killTree) await killTree().catch(()=>proc.kill())
      else { try { process.kill(-proc.pid,'SIGKILL') } catch { /* Already exited. */ } }
    }
  }
}
