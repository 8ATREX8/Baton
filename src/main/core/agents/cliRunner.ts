import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, extname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { AgentEvent, ChatAttachment, InspectTool, Usage } from '../../../shared/types'
import type { AttachmentContent } from '../../attachments'
import { claudeLoginRequired } from '../../../shared/claudeAuth'
import { PermissionDeniedError } from '../../../shared/permissionMode'
import { classifyFailure, ModelError, type FailureEvent, type ModelFailure } from './failure'
import { invalidAnswer, isRecord, missingAnswer, modelArguments, schemaValue } from './protocol'
import { proposalPolicy } from './proposalPolicy'
import { codexProposalCatalog } from './codex'
import { claudeMcpConfig } from './mcpConfig'
import { cliEnvironment, command } from './command'
import { billingKind, modelPrices, tokenCost } from '../../../shared/billing'
import { supportedChatWebSearch } from '../../../shared/protocolCapabilities'
import type { AgentDriver, AgentRunOptions } from './driver'
import { spawnAgentProcess } from './spawnAgentProcess'
import { inspectTools } from './registry'
import { deadlineSummary, HTTP_REQUEST_DEADLINE, LocalRequestDeadline, observeRun, stoppedRun } from './runDiagnostic'
export { spawnAgentProcess } from './spawnAgentProcess'

const exec = promisify(execFile)
const FAST_CLI_EXIT_GRACE_MS = 400
const sessionUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const usageAmounts = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'cacheWrite1hTokens', 'costUsd'] as const

/** Give the CLI disposable copies. Workspace-relative wrappers must never stage them with git add. */
async function writeCliAttachments(dir: string, contents: AttachmentContent[], inWorktree: boolean) {
  const files: (ChatAttachment & { path: string })[] = []
  const extensions: Record<string, string> = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp', 'application/pdf': '.pdf' }
  if (inWorktree) await writeFile(join(dir, '.gitignore'), '*\n', { flag: 'wx' })
  for (const { data, ...attachment } of contents) {
    const extension = extensions[attachment.mimeType] ?? /^\.[a-z0-9]{1,16}$/i.exec(extname(attachment.name))?.[0] ?? ''
    const filename = String(files.length + 1) + extension
    await writeFile(join(dir, filename), data, { flag: 'wx', mode: 0o400 })
    files.push({ ...attachment, path: join(inWorktree ? basename(dir) : dir, filename) })
  }
  return files
}

export async function runDriver<T>(driver: AgentDriver | undefined, opts: AgentRunOptions, structured?: { schema: object; discussionReads?: boolean; requiredInspectTools?: readonly InspectTool[] }) {
  const { agent, signal, onEvent } = opts
  const c = opts.connection
  const cli = driver && !driver.runApi ? driver : undefined
  const native = cli?.native
  const trace = observeRun(cli ? 'cli' : driver?.runApi ? 'http' : 'unresolved')
  let requestDeadline = false
  let missingResult = false
  function complete(ok: boolean, reason?: ModelFailure, summary?: string) {
    const diagnostic = trace.finish(ok, reason, {localRequestDeadline:requestDeadline,missingResult})
    if (reason?.kind === 'deadline') summary = deadlineSummary(reason, diagnostic)
    onEvent({kind:'done',ok,...(summary && {summary}),diagnostic})
    return { diagnostic, summary }
  }
  const caps = driver?.capabilities
  const readOnlyChat = !structured && opts.readOnlyChat === true
  const resume = process.platform==='win32' && !structured && !opts.batchApproved &&
    ((!readOnlyChat && (!opts.permissionMode || opts.permissionMode==='auto' || opts.permissionMode==='acceptEdits')) ||
      (opts.nativeChat && (readOnlyChat || (opts.permissionMode === 'ask' && !!cli?.approvals)))) &&
    !c?.executable && !c?.args?.length && !opts.attachments?.length ? cli?.sessionResume : undefined
  const requested = opts.resumeSessionId
  const wantsApproval = !structured && !readOnlyChat && opts.permissionMode === 'ask' && !opts.batchApproved
  const interactive = wantsApproval ? cli?.approvals : undefined
  const fastCliExit = opts.fastCliExit && cli && !interactive && !wantsApproval && !requested &&
    !opts.batchApproved && opts.permissionMode !== 'ask' && !opts.nativeChat
  let sessionId: string | undefined
  let sessionUsageTotal: Usage | undefined
  let responseLines = 0
  let missingSession = false
  let missingEchoSeen = false
  let unconfirmedSession = false
  let cliActivity = false
  const confirmed = () => !requested || (requested === sessionId && !unconfirmedSession)
  const preview: typeof opts.preview = !structured && opts.preview ? delta => {
    if (cli && delta.text) cliActivity = true
    if (confirmed()) { trace.preview(delta); opts.preview?.(delta) }
  } : undefined
  const parse = cli?.createParser({agent, schema:structured?.schema, discussionReads:structured?.discussionReads, readOnlyChat, preview})
  if (cli?.windowsWritePrompt && process.platform === 'win32' && !structured && !readOnlyChat && !(opts.nativeChat && requested)) {
    opts = {...opts, prompt:cli.windowsWritePrompt + opts.prompt}
  }
  const { model: wireModel, effort } = modelArguments(c, opts.model)
  const prices = opts.model ? modelPrices(c, c?.models.find(m => m.id === opts.model) ?? opts.model) : undefined
  let receivedResult = false
  let receiptHasUsage = false
  let missingTurnUsage = false
  let fastExitTimer: ReturnType<typeof setTimeout> | undefined
  // A later answer or tool invalidates a former completion, including in ask mode.
  // Keep the bill for all turns, but never settle a new turn with an old receipt.
  function invalidateReceipt() {
    if (!receivedResult) return
    if (!receiptHasUsage) missingTurnUsage = true
    clearTimeout(fastExitTimer)
    fastExitTimer = undefined
    receivedResult = false
    receiptHasUsage = false
  }
  let cliDiagnostic: string | undefined
  let failure: ModelFailure | undefined
  let limitDiagnostic: ModelFailure | undefined
  let loginDiagnostic = false
  let runnerFailed: boolean | undefined
  let runnerStderr = false
  let finalText: string | undefined
  let hasFinalAnswer = false
  let invalidText: string | undefined
  let usage: Usage | undefined
  const cliMeter: Usage = {}
  let estimatedCost = false
  let value: unknown
  const onAnswer = structured ? (answer: unknown) => {
    invalidateReceipt()
    value = answer
  } : undefined
  function fail(reason: ModelFailure) {
    if (signal.aborted && reason.kind !== 'deadline') return
    failure = reason
    onEvent({ kind: 'error', message: reason.message }, reason)
  }
  function emit(event: AgentEvent | FailureEvent) {
    if (cli && (event.kind === 'text' || event.kind === 'tool' || event.kind === 'tool_result')) cliActivity = true
    // A CLI can describe its next tool call or exit unsuccessfully after streaming some text.
    if (opts.nativeChat && event.kind === 'text' && !confirmed()) return
    if (event.kind==='text') {
      hasFinalAnswer = !!event.text.trim()
      if (structured) invalidText=event.text
    }
    if (event.kind==='tool' || event.kind==='tool_result') {
      invalidText=undefined
      hasFinalAnswer=false
      if (cli) {
        value = undefined
        invalidateReceipt()
      }
    }
    if (cli && event.kind === 'text') trace.text(event.text)
    if (cli && event.kind === 'tool_result') trace.markLatest('lastToolResultMs')
    if ((readOnlyChat || cli?.bufferFinalText || preview) && event.kind === 'text') {
      finalText = event.text
      preview?.({type:'replace',text:event.text})
      return
    }
    if ((readOnlyChat || cli?.bufferFinalText || preview) && (event.kind === 'tool' || event.kind === 'tool_result')) {
      finalText = undefined
      preview?.({type:'replace',text:''})
    }
    if (event.kind === 'error') {
      if ('errorKind' in event) {
        const { kind: _event, errorKind, ...diagnostic } = event
        fail({ kind: errorKind, ...diagnostic })
      } else fail(classifyFailure(event.message))
      return
    }
    if (event.kind === 'usage') {
      const quoted = event.costUsd !== undefined
      if (requested && (requested!==sessionId || unconfirmedSession)) {
        // A different session can report its whole bill here. Only explicit zeros are attributable.
        for (const key of usageAmounts) {
          if (event[key]===undefined || event[key]===0) continue
          delete event[key]
          event.incompleteCost = true
          unconfirmedSession = true
        }
      } else if (billingKind(c) === 'api') {
        event.costUsd ??= tokenCost(event, prices)
        if (event.costUsd === undefined) event.incompleteCost = true
      }
      if (event.incompleteCost) (usage ??= {}).incompleteCost = true
      if (event.incompleteTokens) (usage ??= {}).incompleteTokens = true
      // One API run can issue multiple billed requests, including after tool calls.
      if (driver?.runApi) opts.budget?.record(event, !quoted && event.costUsd !== undefined)
      else if (opts.budget) {
        // Meter each normalized receipt separately. A later partial report cannot borrow the
        // previous turn's inputs, outputs or price, and a known earlier charge must survive.
        const charge = event.costUsd ?? (!event.incompleteCost ? tokenCost(event, prices) : undefined)
        if (charge !== undefined) {
          cliMeter.costUsd = (cliMeter.costUsd ?? 0) + charge
          if (!quoted) estimatedCost = true
        }
        if (charge === undefined || event.incompleteCost) cliMeter.incompleteCost = true
        if (event.inputTokens === undefined || event.outputTokens === undefined || event.incompleteTokens)
          cliMeter.incompleteTokens = true
      }
      for (const key of usageAmounts) {
        const amount = event[key]
        if (typeof amount === 'number') {
          receiptHasUsage = true
          usage ??= {}
          usage[key] = (usage[key] ?? 0) + amount
        }
      }
    }
    onEvent(event)
  }

  let code: number | null = null
  let cliLaunched = false
  let schemaDir: string | undefined
  let attachmentDir: string | undefined
  let mcpDir: string | undefined
  let permissionFailure: PermissionDeniedError | undefined
  try {
    let schemaArg: string | undefined
    let policyPath: string | undefined
    if (!driver || (c && c.id !== agent)) {
      throw new ModelError('protocol', '找不到匹配的模型连接')
    }
    if (requested !== undefined && !signal.aborted) {
      let verified = false
      if (resume && sessionUuid.test(requested) && (!resume.accounting || resume.accounting.hasBaseline(opts.resumeUsageBaseline))) {
        const version = command(native,['--version'],c,caps)
        // A failed or timed-out version probe never starts a model turn.
        const check = await exec(version.file,version.args,{cwd:opts.cwd,env:cliEnvironment(native),signal,
          windowsHide:true,timeout:5000,maxBuffer:16*1024}).catch(() => undefined)
        verified = check?.stdout.trim()===resume.version
      }
      signal.throwIfAborted()
      if (!verified) {
        const error='当前 CLI、会话标识或执行配置未经跨工作树续接验证'
        const { diagnostic } = complete(false, undefined, error)
        return {ok:false,error,resumeUnavailable:true,diagnostic}
      }
    }
    const required = structured?.requiredInspectTools
    if (required?.length) {
      const supported = inspectTools(driver.protocol, c)
      if (required.some(tool => !supported.includes(tool))) throw new ModelError('protocol', '此连接缺少本项调查必需的只读工具')
    }
    if (caps?.readOnly === 'unsupported' && readOnlyChat)
      throw new PermissionDeniedError('此自定义 JSONL 连接无法保证只读，请改选支持只读聊天的模型连接。')
    if (opts.permissionMode === 'plan' && !structured && !readOnlyChat) throw new PermissionDeniedError('计划模式不启动写入执行器')
    if (caps?.readOnly === 'unsupported' && (opts.permissionMode === 'ask' || opts.permissionMode === 'plan'))
      throw new PermissionDeniedError('此 JSONL 连接不能验证只读隔离，无法执行此权限模式')
    if (opts.disableTools && (!structured || required?.length || opts.mcpServers?.length || !c)) {
      throw new PermissionDeniedError('配队不允许额外工具或原生联网选项')
    }
    const webSearch = opts.webSearch
    if (webSearch !== undefined && webSearch !== 'off' && (structured ||
        !supportedChatWebSearch(c?.protocol ?? (native === 'codex' ? 'codex-cli' : native === 'claude' ? 'claude-cli' : undefined), c).includes(webSearch)))
      throw new PermissionDeniedError('此模型连接或调用方式不支持所选联网搜索模式，请关闭联网搜索或换用支持的连接。')
    if (wantsApproval && cli && !interactive) throw new PermissionDeniedError('此连接需要先确认整批改动方案')
    if (interactive && (!opts.onApproval || !await interactive.supports(c)))
      throw new PermissionDeniedError('当前 Claude CLI 不支持本轮实时审批，请重新确认整批改动方案')
    if (structured && !signal.aborted) {
      try { schemaArg = (cli?.serializeSchema ?? JSON.stringify)(structured.schema) }
      catch { throw new ModelError('protocol', '无法序列化结构化结果的 schema') }
      if (schemaArg === undefined) throw new ModelError('protocol', '无法序列化结构化结果的 schema')
      if (caps?.schema === 'file') {
        schemaDir = await mkdtemp(join(tmpdir(), 'baton-schema-'))
        const path = join(schemaDir, 'schema.json')
        await writeFile(path, schemaArg, 'utf8')
        schemaArg = path
      }
    }
    if (cli?.sessionSettings && !signal.aborted) {
      // Existing permission rules can contain private paths. Keep them off the process command line.
      schemaDir ??= await mkdtemp(join(tmpdir(), 'baton-policy-'))
      policyPath = join(schemaDir, 'settings.json')
      await writeFile(policyPath, JSON.stringify(cli.sessionSettings(!!(structured || readOnlyChat),opts.disableTools)), {mode:0o600})
    }
    if (!signal.aborted && c && driver.runApi) {
      try {
        value = await driver.runApi(c,opts.apiKey,wireModel!,opts.cwd,opts.prompt,structured?.schema,signal,emit,effort,opts.attachments,
          readOnlyChat ? 'plan' : opts.permissionMode,opts.onApproval,opts.saveImages,preview, webSearch, opts.webSearchClient,trace,
          {systemPrompt:opts.systemPrompt,compactWriteDone:opts.compactWriteDone,budget:opts.budget,disableTools:opts.disableTools})
        trace.mark('resultMs')
        code = 0
      } finally { trace.mark('closeMs') }
    } else if (!signal.aborted && cli && parse) {
      cli.checkEnvironment?.(opts.cwd)
      const approvalArgs = interactive?.args(wireModel, effort, webSearch)
      const nativeArgs = requested && resume ? resume.args(requested, opts.cwd, wireModel, effort, readOnlyChat, approvalArgs, webSearch) :
        approvalArgs ?? cli.buildArgs(wireModel, schemaArg, effort, readOnlyChat, required?.includes('external-read'), webSearch, opts.disableTools)
      if (opts.disableTools && native === 'codex') {
        const slug = nativeArgs[nativeArgs.indexOf('-m')+1]
        const catalog = join(schemaDir!,'catalog.json')
        await writeFile(catalog,JSON.stringify(codexProposalCatalog(slug)),{mode:0o600})
        nativeArgs.splice(1,0,'-c','model_catalog_json=' + JSON.stringify(catalog))
      }
      if (opts.disableTools && native === 'gemini') {
        schemaDir ??= await mkdtemp(join(tmpdir(), 'baton-policy-'))
        const policy = join(schemaDir,'no-tools.toml')
        await writeFile(policy,'[[rule]]\ntoolName = "*"\ndecision = "deny"\npriority = 999\n',{mode:0o600})
        nativeArgs.push('--admin-policy',policy,'--extensions','none')
      }
      if (preview && native === 'claude') nativeArgs.push('--include-partial-messages')
      let prompt = opts.systemPrompt ? opts.systemPrompt + '\n\n' + opts.prompt : opts.prompt
      let files
      if (opts.attachments?.length) {
        // Some native file tools reject Git-ignored paths even on an explicit read. Scope their
        // extra directory to this invocation's copies, away from both the repository and the profile.
        const includeDir = caps?.images === 'include-directory' ? '--include-directories' :
          caps?.images === 'add-directory' ? '--add-dir' : undefined
        attachmentDir = await mkdtemp(includeDir ? join(tmpdir(), 'baton-attachments-') : join(opts.cwd, '.baton-attachments-'))
        files = await writeCliAttachments(attachmentDir, opts.attachments, !includeDir)
        if (includeDir) nativeArgs.push(includeDir, attachmentDir)
        prompt += '\n\n用户附件（只读参考，请按所列路径读取）：\n' + JSON.stringify(files.map(({ name, path, sourceUrl }) => ({ name, path, sourceUrl })))
        if (caps?.images === 'image-argument') nativeArgs.splice(1, 0, ...files.filter(f => f.kind === 'image').flatMap(f => ['--image', f.path]))
        signal.throwIfAborted()
      }
      if (policyPath) {
        nativeArgs.push('--settings', policyPath)
      }
      let env = cliEnvironment(native)
      if (caps?.mcpPassthrough === 'claude-config') {
        const injected = await claudeMcpConfig(opts, !!structured || readOnlyChat || opts.permissionMode === 'plan', env)
        if (injected) {
          mcpDir = await mkdtemp(join(tmpdir(), 'baton-mcp-'))
          const path = join(mcpDir, 'mcp.json')
          await writeFile(path, JSON.stringify(injected.config), {flag:'wx', mode:0o600})
          // claudeArgs (including resume and approval paths) already enforces --strict-mcp-config.
          nativeArgs.push('--mcp-config', path)
          env = injected.env
        }
      }
      signal.throwIfAborted()
      // Recheck after prefetch, immediately before launch, without overriding the CLI's route.
      if (opts.disableTools && c) {
        const policy = proposalPolicy(c,opts.cwd)
        if ('blocked' in policy) throw new PermissionDeniedError(policy.blocked)
        if (policy.args.length) nativeArgs.splice(1,0,...policy.args)
      }
      const { file, args } = command(native, nativeArgs, c, cli.capabilities)
      opts.budget?.check()
      const { child, killWindows } = spawnAgentProcess(file, args, { cwd: opts.cwd, env, windowsHide: true, detached: process.platform !== 'win32' })
      child.once('spawn', () => {
        cliLaunched = true
        trace.mark('launchMs')
      })
      const sessionEnd = new AbortController()
      const approvals = interactive && opts.onApproval ? interactive.session(opts.cwd,files?.map(f => f.path) ?? [],
        opts.onApproval,AbortSignal.any([signal,sessionEnd.signal]),child.stdin,webSearch) : undefined
      let stopping: Promise<void> | undefined
      let cancelling = false
      let fastExitSettled = false
      function canFastExit() {
        return receivedResult && receiptHasUsage && (structured ? schemaValue(value,structured.schema) : hasFinalAnswer) &&
          !signal.aborted && !failure && !runnerFailed && !runnerStderr && !limitDiagnostic && !loginDiagnostic &&
          child.exitCode === null && child.signalCode === null
      }
      function cancel() {
        clearTimeout(fastExitTimer)
        const pid = child.pid
        if (!pid || cancelling) return
        cancelling = true
        if (killWindows) {
          stopping = killWindows().catch(error => emit({ kind: 'error', message: String(error) }))
        } else {
          try { process.kill(-pid, 'SIGKILL') } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ESRCH') emit({ kind: 'error', message: String(error) })
          }
        }
      }
      signal.addEventListener('abort', cancel, { once: true })
      if (fastCliExit) child.once('exit', () => clearTimeout(fastExitTimer))
      try {
        createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', line => {
          if (line.trim()) {
            trace.mark('firstOutputMs')
            if (requested) responseLines++
          }
          let events: AgentEvent[] = []
          let completed = false
          try {
            const row = JSON.parse(line)
            if (isRecord(row)) {
              trace.mark('firstEventMs')
              const id = resume?.sessionId(row)
              if (requested && typeof id === 'string' && id !== requested) unconfirmedSession = true
              if (sessionId===undefined && typeof id==='string' && sessionUuid.test(id)) sessionId = id
              const resultId = resume?.resultSessionId ? resume.resultSessionId(row) : (row.type === 'result' ? row.session_id : undefined)
              if (requested && resultId !== undefined && resultId !== requested) unconfirmedSession = true
              if (requested && resume?.missing(requested,row)) missingSession = true
              if (approvals && row.type === 'control_request') { approvals.request(row); return }
              if (approvals && row.type === 'result') approvals.finish()
              const record = parse(row, onAnswer)
              if (resume?.accounting && sessionId && !unconfirmedSession && (!requested || requested===sessionId)) {
                for (const event of record.events) {
                  if (event.kind!=='usage') continue
                  const receipt=resume.accounting.receipt(row,event,sessionUsageTotal ?? opts.resumeUsageBaseline)
                  Object.assign(event,receipt.current)
                  sessionUsageTotal=receipt.total
                }
              }
              events = record.events.map(e => e.kind === 'limit' ? { ...e, agent } : e)
              completed = record.completed === true
              if (record.startsTurn) {
                // A second turn can stall before the next answer. Retain its predecessor's bill only.
                if (finalText) preview?.({type:'replace',text:''})
                invalidateReceipt()
                receiptHasUsage = false
                hasFinalAnswer = false
                value = undefined
                invalidText = undefined
                finalText = undefined
              } else if (!completed && events.some(event => event.kind === 'text')) {
                // Unstructured work has no onAnswer callback to invalidate the previous receipt.
                invalidateReceipt()
              }
              if (completed) {
                receivedResult = true
                trace.mark('resultMs')
              }
              if (record.finalText !== undefined && (!opts.nativeChat || confirmed())) {
                finalText = record.finalText
                trace.text(record.finalText)
              }
              // Only a matching earlier runner failure can be recovered by a successful tool.
              if (record.runnerFailed === true || (record.runnerFailed === false && runnerFailed))
                runnerFailed = record.runnerFailed
            }
          } catch (error) {
            if (!(error instanceof SyntaxError)) { fail({ kind: 'protocol', message: 'CLI 事件格式无效' }); return }
            const reason = classifyFailure(line)
            if (reason.kind === 'quota' || reason.kind === 'rate-limit') limitDiagnostic = reason
          }
          if (events.length) events.forEach(emit)
          else if (!cli.suppressRaw && !preview) emit({ kind: 'raw', line })
          // Completion receipts can contain usage or an error. Settle only after emitting the whole row.
          if (fastCliExit && receivedResult && fastExitTimer === undefined && canFastExit()) {
            fastExitTimer = setTimeout(() => {
              if (!canFastExit()) return
              fastExitSettled = true
              cancel()
            }, FAST_CLI_EXIT_GRACE_MS)
          }
        })
        createInterface({ input: child.stderr, crlfDelay: Infinity }).on('line', line => {
          if (fastExitSettled) return
          if (requested && line.trim()) {
            if (!missingEchoSeen && resume?.missingStderrEcho?.(requested,line)) missingEchoSeen = true
            else {
              responseLines++
              if (resume?.missing(requested,line)) missingSession = true
            }
          }
          const diagnostic = cli.classifyStderr(line)
          cliDiagnostic = diagnostic.diagnostic ?? cliDiagnostic
          limitDiagnostic = diagnostic.limit ?? limitDiagnostic
          if (diagnostic.login) loginDiagnostic = true
          if (diagnostic.runnerError) runnerStderr = true
          if (diagnostic.event) emit(diagnostic.event)
        })
        child.on('error', error => {
          if (!fastExitSettled) fail({kind:'launch', message:error.message})
        })
        child.stdin.on('error', (error: NodeJS.ErrnoException) => {
          if (!fastExitSettled && (!cli.ignoreBrokenPipe || error.code !== 'EPIPE')) emit({ kind: 'error', message: error.message })
        })
        const closed = new Promise<number | null>(resolve => child.once('close', exitCode => {
          clearTimeout(fastExitTimer)
          trace.exit(exitCode)
          resolve(exitCode)
        }))
        const input = caps?.schema !== 'envelope' ? prompt : JSON.stringify({type:'run',model:wireModel,reasoningEffort:effort,prompt,attachments:files,mode:structured?'read-only':'workspace-write',schema:structured?.schema}) + '\n'
        if (approvals && interactive) child.stdin.write(interactive.encode(input),'utf8')
        else child.stdin.end(cli.encodeInput?.(input, schemaArg) ?? input, 'utf8')
        code = await closed
        await stopping
        if (fastExitSettled) code = 0
        approvals?.finish()
        if (approvals && !signal.aborted) {
          const denial = approvals.failure()
          if (denial) throw denial
          if (!receivedResult) throw new ModelError('transport','Claude 审批会话在返回结果前退出')
        }
      } finally {
        clearTimeout(fastExitTimer)
        sessionEnd.abort()
        approvals?.finish()
        signal.removeEventListener('abort', cancel)
      }
    }
  } catch (error) {
    if (error instanceof PermissionDeniedError) permissionFailure = error
    else if (error instanceof LocalRequestDeadline) { requestDeadline = true; fail(classifyFailure(error)) }
    else if (!signal.aborted) fail(classifyFailure(error))
  } finally {
    for (const dir of [attachmentDir, schemaDir, mcpDir]) {
      if (!dir) continue
      try { await rm(dir, { recursive: true, force: true, maxRetries: 3 }) }
      catch (error) { emit({ kind: 'error', message: String(error) }) }
    }
  }
  function recordCliUsage() {
    if (missingTurnUsage || !receiptHasUsage) {
      cliMeter.incompleteCost = true
      cliMeter.incompleteTokens = true
      if (usage) {
        usage.incompleteCost = true
        usage.incompleteTokens = true
      }
    }
    opts.budget?.record({ ...usage, ...cliMeter }, estimatedCost)
  }
  if (permissionFailure) {
    if (cli && opts.budget && (cliLaunched || usage)) recordCliUsage()
    complete(false, {kind:'permission',message:permissionFailure.message}, permissionFailure.message)
    throw permissionFailure
  }
  if (code !== 0 && !signal.aborted && loginDiagnostic && (!failure || failure.kind === 'transport')) emit({ kind: 'error', message: claudeLoginRequired })
  else if (code !== 0 && !signal.aborted && !failure && limitDiagnostic) fail(limitDiagnostic)
  // stderr and JSONL are independent streams. A late diagnostic can describe a tool that already recovered.
  if (cli?.runnerFailureMessage && (runnerFailed || (runnerStderr && (runnerFailed !== false || code !== 0))) && !signal.aborted && !failure) {
    fail({kind:'launch', message:cli.runnerFailureMessage})
  }
  if (cli && (cli.requiresResult || structured || readOnlyChat || preview || fastCliExit) && !receivedResult && !failure && !signal.aborted) {
    if (code !== 0 && cliDiagnostic) fail(classifyFailure(cliDiagnostic))
    else {
      missingResult = code === 0
      fail({kind:missingResult ? 'protocol' : 'transport',message:cliDiagnostic || 'CLI 未返回 result 完成记录'})
    }
  } else if (cli?.exitError && code !== 0 && !failure && !signal.aborted) {
    emit({kind:'error',message:cliDiagnostic || cli.exitError})
  }
  if (structured && code === 0 && !failure && !signal.aborted && !schemaValue(value, structured.schema)) {
    fail({ kind: 'output', message: value === undefined ? missingAnswer : invalidAnswer })
  }
  if (requested && code===0 && !signal.aborted && !failure && (sessionId!==requested || unconfirmedSession)) {
    fail({kind:'protocol',message:'CLI 没有确认恢复指定会话，请核对本次执行记录'})
  }
  if (readOnlyChat && code === 0 && !failure && !signal.aborted && !finalText?.trim()) {
    fail({kind:'output',message:'模型已结束本轮，但没有返回完整的聊天答复。'})
  }
  const stopped = requestDeadline ? {kind:'deadline' as const,message:HTTP_REQUEST_DEADLINE} : stoppedRun(signal)
  const hasCharges = Object.values(usage ?? {}).some(v => typeof v === 'number' && v > 0)
  // Both CLIs report one specific missing-ID record with exit 1. Claude also echoes it on stderr.
  // Any other output might accompany a billed request or tool execution; leave that failure for normal recovery.
  const resumeUnavailable = code===1 && !signal.aborted && missingSession && responseLines===1 &&
    !sessionId && !unconfirmedSession && !loginDiagnostic && !limitDiagnostic && !hasCharges
  // A crash after launch may lose the final receipt. An explicit refusal before any model work
  // must still allow a retry after quota reset, login, or a confirmed zero-cost missing session.
  const refused = [failure, stopped].some(reason => reason && ['launch', 'auth', 'quota', 'rate-limit'].includes(reason.kind))
  if (cli && opts.budget && !resumeUnavailable && (hasCharges || cliActivity || (cliLaunched && !refused))) recordCliUsage()
  const ok = code === 0 && failure === undefined && !signal.aborted
  if (ok && finalText) onEvent({kind:'text',text:finalText})
  const reason = (stopped?.kind === 'cancelled' ? failure ?? stopped : stopped ?? failure) ?? { kind:'transport' as const, message:'CLI 执行失败' + (code == null ? '' : '（退出码 ' + code + '）') }
  const { diagnostic, summary } = complete(ok, ok ? undefined : reason, reason.kind === 'cancelled' ? reason.message : undefined)
  if (ok) return structured ? { ok, usage, diagnostic, value:value as T } : { ok, usage, diagnostic, ...(sessionId && {sessionId,sessionUsageTotal}) }
  const wire = structured && (code===0 || driver?.runApi) && reason.kind==='output' && !signal.aborted
    ? value != null ? JSON.stringify(value) : invalidText : undefined
  return { ok, usage, diagnostic, ...(wire && wire.length<=6000 && {invalidWire:wire}), error:summary ?? reason.message, failure:reason, ...(sessionId && !unconfirmedSession && (!requested || requested===sessionId) && {sessionId,sessionUsageTotal}),
    ...(resumeUnavailable ? {resumeUnavailable:true} : {}) }
}
