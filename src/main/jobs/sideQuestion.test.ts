import { describe, expect, it } from 'vitest'
import type { JobInfo } from '../../shared/types'
import { buildConversationDigest, buildSideQuestionPrompt, sanitizeSideHistory } from './sideQuestion'

function makeJob(overrides: Partial<JobInfo> = {}): JobInfo {
  return {
    id: 'job-1',
    conversationId: 'job-1',
    title: '默认标题',
    prompt: '请帮我分析架构',
    repoPath: 'C:/repo',
    mode: 'auto',
    status: 'answered',
    createdAt: 1000,
    finishedAt: 2000,
    worktreePath: '',
    branch: 'baton/job-1',
    baseBranch: 'main',
    subtasks: [],
    ...overrides
  }
}

describe('sideQuestion helpers', () => {
  it('sanitizes side-question history, caps turn count, and rejects invalid shapes', () => {
    expect(sanitizeSideHistory(undefined)).toEqual([])
    expect(() => sanitizeSideHistory('bad')).toThrow('格式无效')
    expect(() => sanitizeSideHistory([{ question: 123, answer: 'ok' }])).toThrow('格式无效')

    const many = Array.from({ length: 8 }, (_, i) => ({
      question: `问题 ${i + 1}`,
      answer: `回答 ${i + 1}`
    }))
    const cleaned = sanitizeSideHistory([...many, { question: '  ', answer: '' }])
    expect(cleaned).toHaveLength(6)
    expect(cleaned[0].question).toBe('问题 3')
    expect(cleaned[5].answer).toBe('回答 8')
  })

  it('builds a read-only side-question prompt with active task notice, history, and @file mention hint', () => {
    const t1 = makeJob({ id: 't1', prompt: '先看下路由', answer: '路由在 router.ts 里', status: 'answered', createdAt: 1000 })
    const t2 = makeJob({ id: 't2', parentId: 't1', prompt: '重构整个派单模块', status: 'running', createdAt: 2000 })
    const prompt = buildSideQuestionPrompt(
      [t1, t2],
      '顺便看下 @src/main/jobManager.ts 是做什么的？',
      [{ question: '之前问过啥', answer: '之前问过路由' }]
    )
    expect(prompt).toContain('严格只读')
    expect(prompt).toContain('当前主对话正在后台执行')
    expect(prompt).toContain('重构整个派单模块')
    expect(prompt).toContain('路由在 router.ts 里')
    expect(prompt).toContain('Q1: 之前问过啥')
    expect(prompt).toContain('用户用 @相对路径 标记本次请求涉及的项目文件')
    expect(prompt).toContain('@src/main/jobManager.ts')
  })

  it('builds conversation digest prioritizing consensus synthesis and deduplicated changedFiles', () => {
    const t1 = makeJob({
      id: 'c1',
      title: '缓存方案评审',
      mode: 'consensus',
      prompt: '选 Redis 还是 SQLite？',
      createdAt: 1000,
      finishedAt: 1500,
      consensus: {
        opinions: [],
        synthesis: {
          decision: '桌面端优先使用本地 SQLite WAL',
          agreement: '无需额外常驻服务，部署零成本',
          dissent: '高并发场景写锁需注意批量化',
          nextSteps: ['封装事务批量写入', '补充并发基准测试']
        }
      },
      changedFiles: [{ path: 'src/db.ts', status: 'M', additions: 10, deletions: 2 }]
    })
    const t2 = makeJob({
      id: 'c2',
      parentId: 'c1',
      mode: 'auto',
      prompt: '按结论落地',
      createdAt: 2000,
      finishedAt: 3500,
      planSummary: '实现 SQLite WAL 写入层',
      finalReview: {
        ref: { agent: 'alpha', model: 'alpha' },
        verdict: 'pass',
        summary: 'WAL 写入和事务回滚均已通过验证',
        issues: []
      },
      changedFiles: [
        { path: 'src/db.ts', status: 'M', additions: 4, deletions: 1 },
        { path: 'src/db.test.ts', status: 'A', additions: 50, deletions: 0 }
      ]
    })

    const digest = buildConversationDigest(t1, [t1, t2])
    expect(digest.conversationId).toBe('c1')
    expect(digest.title).toBe('缓存方案评审')
    expect(digest.mode).toBe('auto')
    expect(digest.turnCount).toBe(2)
    expect(digest.updatedAt).toBe(3500)
    expect(digest.summary).toContain('桌面端优先使用本地 SQLite WAL')
    expect(digest.summary).toContain('WAL 写入和事务回滚均已通过验证')
    expect(digest.changedFiles).toEqual(['src/db.ts', 'src/db.test.ts'])
  })

  it('clips oversized conversation digests cleanly within budget', () => {
    const huge = makeJob({
      id: 'h1',
      title: '长回复对话',
      prompt: '详细输出',
      answer: 'A'.repeat(6000)
    })
    const digest = buildConversationDigest(huge, [huge])
    expect(Array.from(digest.summary).length).toBeLessThanOrEqual(2400)
    expect(digest.summary).toContain('已截断')
    expect(digest.changedFiles).toBeUndefined()
  })
})
