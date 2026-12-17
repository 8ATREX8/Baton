import { expect, it } from 'vitest'
import type { JobInfo, Opinion } from '../../shared/types'
import { countLabel, defaultOpinion, discussionStage, opinionCounts, plainPreview, splitModelLabel, synthesisMarkdown } from './consensusParts'

const ref = { agent: 'codex', model: 'm' }
const op = (streamId: string, status: Opinion['status'], error?: string): Opinion => ({ streamId, ref, status, error })

it('reduces Markdown to a two-line preview', () => {
  expect(plainPreview('## 标题\n\n- **加粗** 和 `代码`\n- [链接](https://x.test)\n第三行')).toBe('标题 加粗 和 代码')
  expect(plainPreview('```ts\nconst a = 1\n```\n正文', 1)).toBe('正文')
  expect(plainPreview(undefined)).toBe('')
})

it('splits the effort off a model label', () => {
  expect(splitModelLabel('Codex GPT-6.2 Astra · 极高推理')).toEqual({ name: 'Codex GPT-6.2 Astra', effort: '极高推理' })
  expect(splitModelLabel('Claude Sonnet')).toEqual({ name: 'Claude Sonnet' })
})

it('counts stopped participants apart from failures, in the button’s wording', () => {
  const c = opinionCounts([op('a', 'done'), op('b', 'error', '已取消'), op('c', 'error', '超时'), op('d', 'running')])
  expect(c).toMatchObject({ answered: 1, stopped: 1, failed: 1, running: 1 })
  expect(countLabel(c)).toBe('1 个已答、1 个失败、1 个已停止、1 个作答中')
})

it('opens on a participant that can answer again, else the first answer', () => {
  const list = [op('a', 'done'), op('b', 'error', '已取消'), op('c', 'error', '超时')]
  expect(defaultOpinion(list, true)).toBe('c')
  expect(defaultOpinion(list.slice(0, 2), true)).toBe('b')
  expect(defaultOpinion(list, false)).toBe('a')
  expect(defaultOpinion([op('x', 'running')], false)).toBe('x')
})

it('names the leader’s stage', () => {
  const job = (status: JobInfo['status'], opinions: Opinion[], extra: object = {}) =>
    ({ status, consensus: { opinions, ...extra } }) as JobInfo
  expect(discussionStage(job('queued', [])).label).toBe('排队中')
  expect(discussionStage(job('planning', [])).label).toBe('准备快照中')
  expect(discussionStage(job('running', [op('a', 'done'), op('b', 'running')])).label).toBe('等待各方作答（已答 1/2）')
  expect(discussionStage(job('running', [op('a', 'done'), op('b', 'done')]))).toMatchObject({ label: '正在汇总 2 份意见', live: true })
  const synthesis = { decision: 'd', agreement: '', dissent: '', nextSteps: [] }
  expect(discussionStage(job('answered', [op('a', 'done')], { synthesis })).label).toBe('已汇总')
  expect(discussionStage(job('failed', [op('a', 'done')], { synthesis, needsSynthesis: true })).label).toBe('尚待重新汇总')
  expect(discussionStage(job('cancelled', [])).label).toBe('已停止')
  expect(discussionStage(job('failed', [op('a', 'error', 'x')])).label).toBe('失败')
})

it('writes the final plan as Markdown, leaving out empty parts', () => {
  expect(synthesisMarkdown({ decision: '保留 JSON', agreement: '', dissent: '有分歧', nextSteps: ['一', '二'] }))
    .toBe('保留 JSON\n\n## 分歧\n\n有分歧\n\n## 下一步\n\n1. 一\n2. 二\n')
})
