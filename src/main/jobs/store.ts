import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import type { AgentEvent, JobInfo, TaskEvent } from '../../shared/types'
import { UsageLedger } from './usageLedger'
import { JobChanges } from './jobChanges'
import { directAnswer } from '../core/router'
import { AttachmentStore, type AttachmentContent } from '../attachments'
import { ArtifactStore } from '../artifacts'
import { migrateFailures } from './state'
import { EventCache } from './eventCache'
import { BatonDatabase, DATABASE_FILE } from '../storage/database'
import { beginLatency } from './turnLatency'
import { formatTurnLatency } from '../../shared/turnLatency'
import { formatRunDiagnostic } from '../core/agents/runDiagnostic'
import { EventWriter } from '../storage/eventWriter'
import { ChatPreviews } from './chatPreview'
import { legacyTitle, makeTitle } from '../../shared/titles'
import { actuallyExecuted, attemptSelectionLabel, inferAttemptSelection } from '../../shared/attemptSelection'
import { capabilityLabel } from '../../shared/legacyCapabilityLabels'
import { DispatchWaitAudit, formatDispatchPlanAudit } from './dispatchAudit'

export class JobStateSaveError extends Error {
  constructor(cause: unknown, file = DATABASE_FILE) {
    super('本地作业状态保存失败（' + file + '）：' + (cause instanceof Error ? cause.message : String(cause)), { cause })
    this.name = 'JobStateSaveError'
  }
}

/** Explicit compatibility harness for the pre-SQLite file format. Only tests supply this interface. */
export interface LegacyJobFiles {
  loadJobs(): JobInfo[]
  writeJobs(jobs: JobInfo[]): void
  eventsFile(id: string): string
  appendEvent(row: TaskEvent): void
  deleteEvents(id: string): void
}

export class JobStore {
  readonly jobs = new Map<string, JobInfo>()
  readonly changes = new JobChanges()
  readonly usage = new UsageLedger(this.jobs)
  readonly attachments: AttachmentStore
  readonly artifacts: ArtifactStore
  readonly previews: ChatPreviews
  private events?: EventCache
  private writer?: EventWriter
  private database?: BatonDatabase
  private owned?: BatonDatabase
  private readonly queueTimings = new Map<string, ReturnType<typeof beginLatency>>()
  private files?: LegacyJobFiles

  constructor(private dataDir: string, private emitEvent: (e: TaskEvent) => void, private emitJob: (job: JobInfo) => void,
    storage?: BatonDatabase | LegacyJobFiles, private sync?: { changed(): void; legacySubscribed(): boolean }) {
    this.attachments = new AttachmentStore(dataDir)
    this.previews = new ChatPreviews(emitEvent)
    this.artifacts = new ArtifactStore(dataDir)
    if (storage && 'eventsFile' in storage) {
      this.files = storage
      this.events = new EventCache(id => storage.eventsFile(id))
    } else {
      this.database = storage ?? (this.owned = new BatonDatabase(dataDir))
      this.writer = new EventWriter(this.database, emitEvent)
    }
    const list = (this.database ?? this.files!).loadJobs()
    const normalized: JobInfo[] = []
    for (const job of list) {
      const { answer, title } = job
      this.jobs.set(job.id, job)
      // Saved running jobs are reconciled on startup. Only live notifications claim resident streams.
      // Older planners sometimes returned a genuine answer that was rejected only
      // because its task list was empty. Retain the historical status and Git state.
      if (!job.answer && job.mode === 'auto' && job.status === 'failed' && !job.subtasks.length &&
          job.error === '计划必须包含 1 至 8 个子任务') {
        try {
          const last = this.getEvents(job.id).findLast(e => e.event.kind === 'text')?.event
          if (last?.kind === 'text') {
            const recovered = directAnswer(JSON.parse(last.text))
            if (recovered) job.answer = recovered
          }
        } catch { /* Old logs may be incomplete or contain ordinary prose. */ }
      }
      const changed = migrateFailures(job)
      // Titles older versions made from a message that opened with a path; renamed titles stay as they are.
      if (job.prompt && job.title === legacyTitle(job.prompt)) job.title = makeTitle(job.prompt)
      if (changed || job.answer !== answer || job.title !== title) normalized.push(job)
    }
    if (normalized.length) this.database?.saveJobs(normalized)
  }

  flush() { this.writer?.flush() }
  close() { this.flush(); this.owned?.close(); this.owned = undefined }

  todayAnthropicCost(now: number) { return this.database?.todayAnthropicCost(now) ?? this.usage.today(now) }

  recordUsage(job: JobInfo) {
    if (this.database) this.save(job)
    else this.usage.update(job)
  }

  save(job?: JobInfo, related: JobInfo[] = []) {
    const committed = job ? [...new Set([job, ...related])] : [...this.jobs.values()]
    if (this.database) {
      try {
        this.flush()
        this.database.saveJobs(committed)
      } catch (error) { throw new JobStateSaveError(error) }
    } else {
      try { this.files!.writeJobs(job ? [...this.jobs.values()] : committed) }
      catch (error) { throw new JobStateSaveError(error,'jobs.json') }
      if (job) this.usage.update(job)
      else this.usage.invalidate()
    }
    this.changed(committed)
  }

  private changed(rows: JobInfo[]) {
    for (const job of rows) this.changes.record(job.id)
    try { this.sync?.changed() }
    catch (error) { console.warn('作业更新通知失败',error) }
  }

  touch(job: JobInfo, rollback?: () => void, related?: JobInfo[]) {
    try { this.save(job, related) }
    catch (error) { rollback?.(); throw error }
    this.notify(job,true)
  }

  notify(job: JobInfo, alreadyCheckpointed = false) {
    if (!alreadyCheckpointed) this.changed([job])
    this.events?.updateActive(job)
    // A window closing after the save must not roll back a durable turn or abandon its worktree.
    try { this.emitJob(!this.sync || this.sync.legacySubscribed() ? structuredClone(job) : job) }
    catch (error) { console.warn('作业状态推送失败', error) }
  }

  add(job: JobInfo, contents: AttachmentContent[], related?: JobInfo[]) {
    if (contents.length) job.attachments = this.attachments.save(job, contents)
    this.jobs.set(job.id, job)
    this.touch(job, () => {
      this.jobs.delete(job.id)
      if (job.attachments) this.attachments.remove(job)
    }, related)
    if (job.status === 'queued') this.queueTimings.set(job.id, beginLatency(this, job.id, 'turn-queue'))
  }

  endQueueTiming(id: string, cancelled = false) {
    this.queueTimings.get(id)?.end(cancelled ? 'cancelled' : 'settled')
    this.queueTimings.delete(id)
  }

  push(taskId: string, event: AgentEvent) {
    if (this.writer) return this.writer.push(taskId, event)
    const { rows, summary } = this.events!.get(taskId)
    const index = rows.length
    const te: TaskEvent = { taskId, sequence:index, ts:Date.now(), event }
    this.files!.appendEvent(te)
    rows.push(te)
    summary?.append(te, index)
    this.emitEvent(te)
  }

  must(id: string): JobInfo {
    const j = this.jobs.get(id)
    if (!j) throw new Error(`找不到作业 ${id}`)
    return j
  }

  getEvents(id: string): TaskEvent[] {
    this.flush()
    return this.database?.readEvents(id) ?? this.events!.get(id).rows
  }

  getStreamSummary(id: string) {
    this.flush()
    return this.database?.readStreamSummary(id) ?? this.events!.summary(id)
  }

  runReportPath(id: string) { return join(this.dataDir, 'reports', id + '.txt') }

  writeRunReport(id: string): string {
    this.flush()
    const job = this.must(id)
    if (job.deletedAt !== undefined) throw new Error('这轮对话已删除')
    const lines = ['Baton 运行诊断', '', '作业 ' + job.id, '项目 ' + job.repoPath, '状态 ' + job.status]
    if (job.error) lines.push([job.failureCode, job.error].filter(Boolean).join(' · '))
    const auditTasks = job.mode === 'auto' ? (job.subtasks.length ? job.subtasks : job.planProposal?.subtasks ?? []) : []
    if (auditTasks.length) {
      if (!job.subtasks.length) lines.push('', '子任务尚未派发，以下为计划草案。')
      lines.push('', ...formatDispatchPlanAudit(auditTasks))
    }
    const auditedTimings = new Set<string>()
    const dispatchWaits: string[] = []
    const streams = [{ id:job.id, title:'作业过程' },
      ...job.subtasks.map((s, i) => ({ id:s.id, title:(auditTasks.length ? '#' + (i + 1) + ' ' : '') + s.title + ' · ' + s.status })),
      ...(job.consensus?.opinions ?? []).map(o => ({ id:o.streamId, title:o.ref.model + ' · ' + o.status }))]
    let timings = 0
    for (const stream of streams) {
      const source = this.files?.eventsFile(stream.id)
      lines.push('', stream.title)
      const task = job.subtasks.find(s => s.id === stream.id)
      if (job.mode === 'auto' && task) {
        lines.push('合格阶梯 ' + task.ladder.map(r => r.agent + '/' + r.model).join(' → '),
          '细类 ' + capabilityLabel(task.capability) + ' · 本地样本 ' + (task.routing?.samples ?? task.attempts[0]?.selection?.localSamples ?? '未记录'))
        if (task.stopReason) lines.push('停止原因 ' + task.stopReason)
      }
      for (const a of task?.attempts ?? []) {
        if (job.mode === 'auto' && task) {
          const selection = inferAttemptSelection(job,task,a)
          lines.push('第 ' + a.n + ' 次 · ' + a.ref.agent + '/' + a.ref.model + ' · ' +
            (actuallyExecuted(a) ? attemptSelectionLabel(selection) + ' · 选人依据 ' + selection.reason : '未执行（跳过）'))
        }
        if (a.feedback) lines.push('第 ' + a.n + ' 次尝试 · ' + [a.failureCode, a.feedback].filter(Boolean).join(' · '))
      }
      const opinion = job.consensus?.opinions.find(o => o.streamId === stream.id)
      if (opinion?.error) lines.push(opinion.error)
      const rows = this.database ? this.database.readEventLines(stream.id) :
        source && existsSync(source) ? readFileSync(source, 'utf8').split('\n') : []
      const waits = auditTasks.length && task ? new DispatchWaitAudit(auditedTimings) : undefined
      if (!rows.length) lines.push('此阶段还没有运行日志')
      else lines.push('完整日志 ' + (source ?? DATABASE_FILE + ' · ' + stream.id))
      for (const [index, line] of rows.entries()) {
        if (!line.trim()) continue
        const where = '日志第 ' + (index + 1) + ' 行'
        try {
          const { ts, event:e } = JSON.parse(line) as TaskEvent
          const detail = e.kind === 'tool_result' && e.ok === false ? e.detail || '工具执行失败，未返回输出' :
            e.kind === 'error' ? e.message : e.kind === 'done' && !e.ok ? e.summary || '模型运行失败' : undefined
          const diagnostic = e.kind === 'done' && e.diagnostic ? formatRunDiagnostic(e.diagnostic) : undefined
          const timing = e.kind === 'timing' ? formatTurnLatency(e.timing) : undefined
          if (timing && e.kind === 'timing') {
            timings++
            lines.push('阶段计时 · ' + new Date(e.timing.startedAt).toISOString() + ' · ' + timing)
            waits?.add(e.timing)
          }
          if (detail !== undefined || diagnostic) {
            lines.push(new Date(ts).toLocaleString('zh-CN',{hour12:false}) + ' · ' + where)
            if (detail !== undefined) lines.push(stripVTControlCharacters(detail))
            if (diagnostic) lines.push(diagnostic)
          }
        } catch { lines.push(where + ' 的记录不完整') }
      }
      if (waits && task) dispatchWaits.push(waits.format(job.subtasks.indexOf(task) + 1))
    }
    if (dispatchWaits.length) lines.push('', '派单等待与重估 · 仅汇总已结束记录；阶段可能重叠，不可相加为整单耗时。',
      '阶段计时中的槽位原因是入队时的阻塞，不代表整段等待的唯一原因。', ...dispatchWaits)
    if (!timings) lines.push('', '阶段计时：未记录（不代表耗时为零）。')
    const file = this.runReportPath(id)
    mkdirSync(dirname(file), { recursive:true })
    const text = lines.join('\n') + '\n'
    if (existsSync(file) && readFileSync(file, 'utf8') === text) return file
    const temp = file + '.' + randomUUID() + '.tmp'
    try {
      writeFileSync(temp, text, { flag:'wx', encoding:'utf8' })
      renameSync(temp, file)
    } finally { rmSync(temp, { force:true }) }
    return file
  }

  deleteEvents(id: string) {
    this.flush()
    if (this.database) this.database.deleteEvents(id)
    else {
      this.events!.delete(id)
      this.files!.deleteEvents(id)
    }
    if (this.jobs.has(id)) rmSync(this.runReportPath(id), { force:true })
  }
}
