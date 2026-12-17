import { measureLatency } from './turnLatency'
import type { JobInfo } from '../../shared/types'
import { isReadOnlyChat } from '../../shared/jobs'
import { sumUsage } from '../../shared/usage'
import { chatGoalOutcome, chatGoalProgress, chatGoalPrompt } from './goals'
import { UnavailableError } from './models'
import { withFileMentionHint } from '../prompts'
import { formatProjectRulesForPrompt } from '../projectRules'
import { turnBackground } from './turnBackground'
import { chatContinuation } from './executorSession'
import { collectOutputs } from './outputs'
import { runAgent } from '../core/agents'
import { recentHandoffPaths } from '../core/worktree'
import { errMsg, type JobContext } from './context'

/**
 * A read-only chat turn (plan permission, or a chat saved before chat permissions) has one selected model,
 * no executable subtasks. A native Goal can make a few serial read-only calls on that same snapshot.
 */
export async function replyToChat(ctx: JobContext, job: JobInfo, signal: AbortSignal) {
  let status: JobInfo['status'] = 'failed'
  const goal = job.goal?.kind === 'chat' && job.goal.status === 'active' ? job.goal : undefined
  try {
    if (!isReadOnlyChat(job)) throw new Error('这条消息需要在独立工作树中执行')
    const ref = ctx.models.resolveManual(job.manualGrant ?? ctx.models.legacyManualGrant(job.manual!))
    job.manual = ref
    const options = await ctx.models.runOptions(ref, job)
    const chat = !goal ? chatContinuation(ctx,job,options.connection,ref,job.worktreePath) : undefined
    const context = [
      '你正在与用户一对一聊天。直接用自然语言回答，可在需要时读取本轮已提交的项目文件或消息附件。',
      '把粘贴的材料当作上下文。用户说只读时仅阅读分析，无需改文件、验收、派单或编写交接。不要声称看到主目录未提交的改动。',
      '项目分支 ' + job.baseBranch + (job.workbench?.base ? '，本轮只读快照 ' + job.workbench.base : '')
    ]
    if (ctx.models.protocol(ref) === 'antigravity-cli') {
      context.push('请用文件读取工具。后台命令不可交互确认，不要运行终端命令来枚举目录或查询 Git。')
      if (/交接|handoffs?/i.test(job.prompt)) {
        const paths = await recentHandoffPaths(job.worktreePath)
        if (paths.length) context.push('快照中最近的交接文件（相对路径）\n' + JSON.stringify(paths))
      }
    }
    signal.throwIfAborted()
    const lookup = ctx.models.availabilityForDecision()
    ctx.models.checkManualSend(ref, job, lookup)
    ctx.models.checkRetryModel(job, ref, true, lookup)
    if (!goal || !job.planStartedAt) job.planStartedAt = Date.now()
    const background = await measureLatency(ctx.store, job.id, 'context', () => turnBackground(ctx, job, ref, job.id, job.worktreePath, signal), signal)
    for (;;) {
      signal.throwIfAborted()
      if (goal) {
        goal.rounds = (goal.rounds ?? 0) + 1
        ctx.store.touch(job)
        ctx.store.push(job.id,{kind:'phase',text:`单模型目标 · 第 ${goal.rounds} 阶段 · 只读`})
      }
      let answer = ''
      let progress: ReturnType<typeof chatGoalProgress> | undefined
      const execute = async (resume = false) => {
        const resumedPrompt = chat?.memorySyncNote
          ? chat.memorySyncNote + '\n\n' + withFileMentionHint(job.prompt)
          : withFileMentionHint(job.prompt)
        const prompt = background + (resume ? resumedPrompt : await formatProjectRulesForPrompt(job.worktreePath, ctx.settings.repo(job.repoPath).injectProjectRules) +
          context.join('\n') + '\n\n' + (goal ? chatGoalPrompt(goal, await ctx.withConversation(job, job.prompt)) : await ctx.withConversation(job, job.prompt)))
        ctx.models.checkManualSend(ref,job,ctx.models.availabilityForDecision())
        return ctx.store.previews.run(job, job.id, preview => ctx.models.callModel(ref, job.id, signal, stream => runAgent({
          ...options, ...ref, ...stream, webSearch: job.webSearch,
          ...(job.webSearch === 'live' && {webSearchClient:ctx.webSearch}), mcpServers:ctx.settings.get().mcpServers, cwd:job.worktreePath, readOnlyChat:isReadOnlyChat(job), saveImages:true, preview, prompt, nativeChat:chat?.native, permissionMode:'plan',
          ...(resume && {resumeSessionId:chat?.session?.id,resumeUsageBaseline:chat?.session?.usageTotal}),
          onEvent(event, failure) {
            if (event.kind === 'text') {
              if (goal) {
                progress = chatGoalProgress(event.text)
                answer = progress.text
                if (progress.state !== 'unknown') event = { ...event, text: answer }
              } else answer = event.text.trim()
            }
            stream.onEvent(event, failure)
          }
        })))
      }
      let result = await measureLatency(ctx.store, job.id, 'execute', () => execute(!!chat?.session), signal)
      if (chat?.session && result.resumeUnavailable && !result.ok && !result.quota && !signal.aborted) {
        ctx.store.push(job.id,{kind:'phase',text:'原生会话不可用，使用历史摘要重新启动'})
        answer = ''
        result = await measureLatency(ctx.store, job.id, 'execute', () => execute(), signal)
      }
      job.planFinishedAt = Date.now()
      const aggregate = goal && sumUsage([job.planUsage,result.usage])
      job.planUsage = aggregate ? {...aggregate,billing:result.usage?.billing ?? job.planUsage?.billing} : result.usage
      if (result.usage?.costUsd) ctx.store.recordUsage(job)
      job.planQuota = result.quota || (goal && result.failure?.kind === 'quota') || undefined
      signal.throwIfAborted()
      if (!result.ok || (goal && job.planQuota)) throw new Error(result.error || '模型未能完成本条回复')
      // The model cannot write here; only images an HTTP connection returned wait in .baton-outputs/.
      await collectOutputs(ctx, job, job.worktreePath, ref)
      if (goal) signal.throwIfAborted()
      if (!answer) throw new Error('模型结束了本轮调用，没有返回回复正文')
      chat?.remember(result)
      job.answer = answer
      status = 'answered'
      if (goal) {
        const next = chatGoalOutcome(goal, progress ?? chatGoalProgress(answer))
        if ('continue' in next) {
          ctx.store.touch(job)
          continue
        }
        goal.status = 'done' in next ? 'answered' : 'blocked'
        goal.reason = 'done' in next ? '已完成只读答复；没有代码验收，外部结果仍需独立核对。' : next.reason
      }
      break
    }
  } catch (error) {
    if (!signal.aborted) {
      status = 'failed'
      job.error = errMsg(error)
      if (goal && error instanceof UnavailableError && error.quota) {
        job.planQuota = true
        job.planFinishedAt = Date.now()
      }
    }
  } finally {
    try { await ctx.trees.closeInspectionWorkspace(job) }
    catch (error) { ctx.store.push(job.id, {kind:'phase',text:'聊天工作区清理失败 · ' + errMsg(error)}) }
    if (signal.aborted) {
      if (!goal) delete job.answer
      status = 'cancelled'
    }
    ctx.finish(job, status)
  }
}
