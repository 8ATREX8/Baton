import { describe, expect, it } from 'vitest'
import { canMerge, effectivePermission, isPartialDelivery, isReadOnlyChat, partialDeliveryCandidates } from '../src/shared/jobs'
import type { JobInfo } from '../src/shared/types'
import { summarizeStream, toolCountText } from '../src/shared/streamSummary'
import { UI_SEED_STATES, buildUiEvents, buildUiJobs } from './seed-ui'

const now = Date.UTC(2026, 10, 25, 8)
const jobs = buildUiJobs({ repoPath: 'C:/seed/demo-project', baseCommit: 'b'.repeat(40), now })
const byId = (id: string) => jobs.find(j => j.id === id)!
const ACTIVE: JobInfo['status'][] = ['queued', 'planning', 'running']

describe('界面样本数据', () => {
  it('每个声明的状态都有对应对话，作业标识唯一，全部指向示例项目', () => {
    expect(new Set(jobs.map(j => j.id)).size).toBe(jobs.length)
    expect(new Set(jobs.map(j => j.conversationId))).toEqual(new Set(Object.keys(UI_SEED_STATES)))
    for (const j of jobs) {
      expect(j.repoPath).toBe('C:/seed/demo-project')
      expect(j.createdAt).toBeLessThanOrEqual(now)
    }
  })

  it('三种工作方式都有样本', () => {
    const modes = Object.fromEntries(jobs.filter(j => !j.parentId).map(j => [j.id, j.mode]))
    expect(modes).toEqual({ 'ui-review': 'auto', 'ui-final-timeout': 'auto', 'ui-partial': 'auto', 'ui-plan': 'auto',
      'ui-chat': 'manual', 'ui-discussion': 'consensus', 'ui-failed': 'auto', 'ui-merged': 'auto', 'ui-switch': 'manual' })
    expect(jobs.filter(j => j.conversationId === 'ui-chat').every(j => j.mode === 'manual' && j.manualChat)).toBe(true)
  })

  it('一个对话中途切换了工作方式：聊天、讨论、按结论派单依次相连', () => {
    const turns = jobs.filter(j => j.conversationId === 'ui-switch').sort((a, b) => a.createdAt - b.createdAt)
    expect(turns.map(j => [j.id, j.mode, j.parentId, j.permissionMode])).toEqual([
      ['ui-switch', 'manual', undefined, 'plan'], ['ui-switch-2', 'consensus', 'ui-switch', 'plan'], ['ui-switch-3', 'auto', 'ui-switch-2', 'auto']])
    expect(turns[2].prompt).toContain(turns[1].consensus!.synthesis!.decision)
    expect(turns[0]).toMatchObject({ conversationModel: turns[2].leader, conversationParticipants: turns[1].consensus!.opinions.map(o => o.ref) })
  })

  it('只包含重启后保持原样的状态：没有进行中的作业，也没有需要清理的尝试工作树', () => {
    for (const j of jobs) {
      expect(ACTIVE).not.toContain(j.status)
      expect(j.finalCheck?.status).not.toBe('running')
      for (const s of j.subtasks) {
        expect(['running', 'verifying', 'waiting']).not.toContain(s.status)
        for (const a of s.attempts) {
          expect(a.worktreePath).toBeUndefined()
          expect(a.result).toBeDefined()
        }
      }
      // A read-only chat with a snapshot path would be closed on start-up.
      if (isReadOnlyChat(j)) expect(j.worktreePath).toBe('')
    }
  })

  it('待合并的对话整批可合并，且不是部分交付', () => {
    const j = byId('ui-review')
    expect(j.status).toBe('review')
    expect(canMerge(j)).toBe(true)
    expect(isPartialDelivery(j)).toBe(false)
    expect(j.changedFiles?.length).toBeGreaterThan(0)
    expect(j.subtasks.find(s => s.key === 'fix')!.attempts.map(a => a.result)).toEqual(['failed', 'passed'])
  })

  it('全量检查超时的对话仍可合并，并记下原版本以便重新验证', () => {
    const j = byId('ui-final-timeout')
    expect(canMerge(j)).toBe(true)
    expect(j.finalCheck).toMatchObject({ status: 'timed-out', revision: j.subtasks[0].attempts[0].candidateRevision, targetHead: 'b'.repeat(40) })
    expect(j.finalCheck!.detail).toBeTruthy()
  })

  it('部分交付的对话只提供已通过且已评审的子任务', () => {
    const j = byId('ui-partial')
    expect(isPartialDelivery(j)).toBe(true)
    expect(canMerge(j)).toBe(true)
    expect(partialDeliveryCandidates(j).map(t => t.key)).toEqual(['csv'])
  })

  it('计划对话只读，带基线提交，尚未执行', () => {
    const j = byId('ui-plan')
    expect(effectivePermission(j)).toBe('plan')
    expect(canMerge(j)).toBe(false)
    expect(j.planProposal).toMatchObject({ baseCommit: 'b'.repeat(40) })
    expect(j.planProposal!.executionJobId).toBeUndefined()
    expect(j.planProposal!.markdown).toContain('|')
  })

  it('单聊是同一对话里按顺序接续的三轮，最后一轮失败', () => {
    const turns = jobs.filter(j => j.conversationId === 'ui-chat').sort((a, b) => a.createdAt - b.createdAt)
    expect(turns.map(t => t.id)).toEqual(['ui-chat', 'ui-chat-2', 'ui-chat-3'])
    expect(turns.map(t => t.parentId)).toEqual([undefined, 'ui-chat', 'ui-chat-2'])
    expect(turns.map(t => t.status)).toEqual(['answered', 'answered', 'failed'])
    for (const t of turns) expect(isReadOnlyChat(t)).toBe(true)
    expect(turns[0].answer).toContain('```')
    expect(turns[1].answer).toContain('| --- |')
  })

  it('讨论有三位参与者、不同的建议，并保留分歧和下一步', () => {
    const c = byId('ui-discussion').consensus!
    expect(c.opinions).toHaveLength(3)
    expect(new Set(c.opinions.map(o => o.recommendation)).size).toBe(3)
    expect(c.opinions.every(o => o.status === 'done')).toBe(true)
    expect(c.synthesis!.dissent).not.toBe('')
    expect(c.synthesis!.nextSteps.length).toBeGreaterThan(0)
    expect(canMerge(byId('ui-discussion'))).toBe(false)
  })

  it('失败和已合并的对话各自不可再合并', () => {
    expect(canMerge(byId('ui-failed'))).toBe(false)
    expect(byId('ui-failed').subtasks[0].attempts.every(a => a.result === 'failed')).toBe(true)
    expect(canMerge(byId('ui-merged'))).toBe(false)
    expect(byId('ui-merged').changedFiles?.length).toBe(2)
  })

  it('侧栏按时间排列：越晚创建的状态越靠前', () => {
    const roots = jobs.filter(j => !j.parentId).sort((a, b) => b.createdAt - a.createdAt).map(j => j.id)
    expect(roots.slice(0, 3)).toEqual(['ui-review', 'ui-final-timeout', 'ui-partial'])
  })

  it('附带的运行记录都指向真实的流，时间不早于所属作业，折叠后能读出工具计数', () => {
    const events = buildUiEvents(jobs)
    const streams = new Set(jobs.flatMap(j => [j.id, ...j.subtasks.map(t => t.id), ...(j.consensus?.opinions.map(o => o.streamId) ?? [])]))
    for (const [id, rows] of Object.entries(events)) {
      expect(streams.has(id), id).toBe(true)
      expect(rows.length).toBeGreaterThan(0)
      for (const row of rows) expect(row.taskId).toBe(id)
      const owner = jobs.find(j => j.id === id || j.subtasks.some(t => t.id === id) || j.consensus?.opinions.some(o => o.streamId === id))!
      expect(rows[0].ts).toBeGreaterThanOrEqual(owner.createdAt)
    }
    // The review round folds to tool counts across its leader and three tasks.
    const review = ['ui-review', 'ui-review-survey', 'ui-review-tests', 'ui-review-fix'].map(id => summarizeStream(events[id]))
    const totals: Record<string, number> = {}
    for (const s of review) for (const [verb, n] of Object.entries(s.toolCounts!)) totals[verb] = (totals[verb] ?? 0) + n
    expect(toolCountText(totals)).toBe('读取 6 次 · 运行命令 3 次 · 搜索 1 次 · 写入 1 次 等 5 类')
    // The passing task records what it said before review, so the turn can show it as the work summary.
    expect(summarizeStream(events['ui-review-tests']).workSummary).toBe('新增 18 个用例。')
  })
})
