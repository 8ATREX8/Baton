import { describe, expect, it } from 'vitest'
import type { JobInfo, Synthesis } from '../../shared/types'
import { clipText, conversationTurns, DEFAULT_TOTAL_BUDGET, HISTORY_TURNS } from './conversationContext'
import { buildSideQuestionPrompt } from './sideQuestion'
import { shortStepHistory } from '../__fixtures__/shortStepHistory'

const job: JobInfo = { id: 'turn', prompt: '问', title: '讨论', repoPath: '.', mode: 'consensus',
  status: 'answered', createdAt: 0, baseBranch: 'main', branch: '', worktreePath: '', subtasks: [] }
const base: Synthesis = { decision: '结'.repeat(500), agreement: '同'.repeat(3200), dissent: '异'.repeat(1000),
  nextSteps: ['甲'.repeat(200), '引号 " 与反斜线 \\ 和换行\n' + '乙'.repeat(200)] }
function discussion(value: Synthesis) { return { job: { ...job, consensus: { opinions: [], synthesis: value } } } }
function size(s: Synthesis) {
  return [s.decision, s.agreement, s.dissent, ...s.nextSteps].reduce((sum, text) => sum + Array.from(text).length, 0)
}

describe('follow-up context', () => {
  it('round-trips a 5000+ character synthesis as fields in priority order', () => {
    expect(size(base)).toBeGreaterThan(5000)
    const input = discussion(base)
    const [turn] = JSON.parse(JSON.stringify(conversationTurns([{job: {...input.job, answer: '历史摘要'}}])))
    expect(turn.reply).toBeUndefined()
    expect(Object.keys(turn.synthesis)).toEqual(['decision', 'nextSteps', 'dissent', 'agreement'])
    expect(turn.synthesis).toEqual(base)
  })

  it('keeps the whole pool elastic up to exactly 20000 Unicode characters', () => {
    const exact = { ...base, agreement: '😀'.repeat(20000 - size({...base, agreement: ''})) }
    expect(conversationTurns([discussion(exact)])[0].synthesis).toEqual(exact)
    const overflow = {...exact, agreement: exact.agreement + '😀'}
    const saved = conversationTurns([discussion(overflow)])[0].synthesis!
    expect(size(saved)).toBe(20000)
    expect(saved).toMatchObject({decision:exact.decision, nextSteps:exact.nextSteps, dissent:exact.dissent})
    expect(saved.agreement).toContain('已截断')
  })

  it('cuts agreement before dissent, keeps decision and steps intact, and includes markers in the pool', () => {
    const long = {...base, agreement:'a'.repeat(15000), dissent:'b'.repeat(22000)}
    const [turn] = JSON.parse(JSON.stringify(conversationTurns([discussion(long)])))
    expect(turn.synthesis.agreement).toBe('…（已截断，原文 15000 字）')
    expect(turn.synthesis.dissent).toMatch(/^b+…（已截断，原文 22000 字）$/)
    expect(turn.synthesis.decision).toBe(long.decision)
    expect(turn.synthesis.nextSteps).toEqual(long.nextSteps)
    expect(size(turn.synthesis)).toBe(20000)
  })

  it('protects some decision text and clips one huge step while preserving subsequent short steps', () => {
    const limits = {question:80, reply:100, synthesis:300}
    const long = {decision:'决'.repeat(600), agreement:'', dissent:'', nextSteps:['😀'.repeat(700),'最后验收']}
    const saved = conversationTurns([discussion(long)], {latest:limits, recent:limits, older:limits})[0].synthesis!
    expect(saved.decision).toMatch(/^决+…（已截断，原文 600 字）$/)
    expect(saved.nextSteps[0]).toMatch(/^😀+…（已截断，原文 700 字）$/u)
    expect(saved.nextSteps[1]).toBe('最后验收')
    expect(size(saved)).toBe(300)
  })

  it('keeps whole steps in order and reports the omitted count and original size', () => {
    const steps = Array.from({length:100}, (_,i) => String(i).padStart(2,'0')+'做'.repeat(28))
    const limits = {question:100,reply:100,synthesis:160}
    const saved = conversationTurns([discussion({decision:'已定',agreement:'同意',dissent:'',nextSteps:steps})],
      {latest:limits,recent:limits,older:limits})[0].synthesis!
    const kept = saved.nextSteps.slice(0,-1)
    expect(kept.length).toBeGreaterThan(0)
    expect(kept).toEqual(steps.slice(0,kept.length))
    expect(saved.nextSteps.at(-1)).toBe(`…（其余 ${100-kept.length} 条已省略，原共 100 条 / 3000 字）`)
    expect(size(saved)).toBeLessThanOrEqual(160)
  })

  it('preserves rich early turns without truncation when the combined history fits the elastic pool', () => {
    const prdPrompt = '核心需求说明书：' + '需'.repeat(4200)
    const prdReply = '架构拆解方案：' + '架'.repeat(5500)
    // Newest first: 6 short follow-ups after a rich founding turn (7 turns total, previously Turn 1 was dropped!).
    const history = [
      ...Array.from({ length: 6 }, (_, i) => ({
        job: { ...job, id: `short-${i}`, mode: 'manual' as const, prompt: `好的继续第 ${i + 2} 步`, answer: `已完成第 ${i + 2} 步` }
      })),
      { job: { ...job, id: 'founding', mode: 'manual' as const, prompt: prdPrompt, answer: prdReply } }
    ]
    const turns = conversationTurns(history)
    expect(turns).toHaveLength(7)
    expect(turns[0].question).toBe(prdPrompt)
    expect(turns[0].reply).toBe(prdReply)
    expect(turns[0].mode).toBe('manual')
  })

  it('elastically caps up to HISTORY_TURNS within DEFAULT_TOTAL_BUDGET while giving surplus from short turns to rich earlier turns', () => {
    const history = Array.from({ length: HISTORY_TURNS + 4 }, (_, i) => ({
      job: { ...job, id: `t-${i}`, mode: i % 2 === 0 ? 'auto' as const : 'manual' as const,
        prompt: String(i).padStart(2, '0') + '问'.repeat(7000), answer: '答'.repeat(18000) }
    }))
    const turns = conversationTurns(history)
    expect(turns).toHaveLength(HISTORY_TURNS)
    // Chronological: oldest kept is index HISTORY_TURNS - 1, newest is index 0.
    expect(turns[0].question.startsWith(String(HISTORY_TURNS - 1).padStart(2, '0'))).toBe(true)
    expect(turns.at(-1)!.question.startsWith('00')).toBe(true)
    const totalUsed = turns.reduce((sum, t) => sum + Array.from(t.question).length + Array.from(t.reply ?? '').length, 0)
    expect(totalUsed).toBeLessThanOrEqual(DEFAULT_TOTAL_BUDGET)
    expect(turns.at(-1)!.question.length).toBe(6000)
    expect(turns.at(-1)!.reply!.length).toBe(16000)

    // Explicit static limits remain honored for compact callers like /btw side questions.
    const staticLimits = {
      latest: { question: 6000, reply: 16000, synthesis: 20000 },
      recent: { question: 800, reply: 2000, synthesis: 3000 },
      older: { question: 400, reply: 800, synthesis: 1000 }
    }
    const staticTurns = conversationTurns(history.slice(0, 7), staticLimits)
    expect(staticTurns).toHaveLength(6)
    expect(staticTurns.map(t => t.question.length)).toEqual([400, 400, 400, 800, 800, 6000])
    expect(staticTurns.map(t => t.reply!.length)).toEqual([800, 800, 800, 2000, 2000, 16000])
  })

  it('includes mode, deduplicated changedFiles, and unsynthesized consensus opinions when synthesis is absent', () => {
    const failedSynthTurn: JobInfo = {
      ...job,
      id: 'd1',
      mode: 'consensus',
      prompt: '选型讨论',
      consensus: {
        opinions: [
          {
            ref: { agent: 'a', model: 'gemini-pro' },
            streamId: 'd1-p1',
            status: 'done',
            recommendation: '优先 SQLite',
            reasoning: '零运维',
            confidence: 5,
            followUps: [{ id: 'd1-p1-f1', prompt: '并发怎么解？', status: 'done', reply: 'WAL 模式' }]
          }
        ]
      },
      changedFiles: [{ path: 'src/a.ts', status: 'M', additions: 5, deletions: 1 }],
      chatWorkspace: { id: 'w1', base: 'abc', start: 'abc', turnFiles: [{ path: 'src/a.ts', status: 'M', additions: 1, deletions: 0 }, { path: 'src/b.ts', status: 'A', additions: 10, deletions: 0 }] }
    }
    const [turn] = conversationTurns([{ job: failedSynthTurn }])
    expect(turn.mode).toBe('consensus')
    expect(turn.changedFiles).toEqual(['src/a.ts', 'src/b.ts'])
    expect(turn.reply).toContain('优先 SQLite')
    expect(turn.reply).toContain('WAL 模式')
  })

  it('clips Unicode text at a code point boundary and reports its original character count', () => {
    expect(clipText('甲😀乙',3)).toBe('甲😀乙')
    const original = '😀'.repeat(42)
    const marker = '…（已截断，原文 42 字）'
    expect(clipText(original,marker.length+1)).toBe('😀'+marker)
  })
})

it('does not pass an obsolete verification verdict to the next turn after workbench edits',()=>{
  const finalReview={ref:{agent:'review',model:'r'},verdict:'pass' as const,summary:'stale-sentinel',issues:[],stale:true}
  const [turn]=conversationTurns([{job:{...job,mode:'auto',planSummary:'初始计划',finalReview}}])
  expect(turn.reply).toBe('初始计划')
})

describe('serialized history budget', () => {
  it.each(['consensus', 'manual'] as const)('keeps short steps and all six recent %s fields in the default window', mode => {
    const history = shortStepHistory(mode, '.')
    const turns = conversationTurns(history.map(job => ({ job })).reverse())
    expect(turns).toHaveLength(20)
    expect(JSON.stringify(turns).length).toBeLessThanOrEqual(48_000)
    for (const [index, turn] of turns.entries()) {
      const source = history[index]
      if (index >= 17) {
        expect(turn.question).toBe(source.prompt)
        expect(turn.reply ?? turn.synthesis?.decision).toBe(source.answer ?? source.consensus!.synthesis!.decision)
      }
      if (source.consensus) expect(turn.synthesis?.nextSteps).toEqual(source.consensus.synthesis!.nextSteps)
      if (mode === 'consensus' && index < 17) {
        expect(turn.question).toBe(source.prompt)
        expect(turn.synthesis).toEqual(source.consensus!.synthesis)
      }
    }
  })

  it('keeps a short step suffix when the preceding step alone fits the excerpt', () => {
    const nextSteps = ['甲'.repeat(60), '验收']
    const turns = conversationTurns([
      { job: { ...job, mode: 'manual', answer: '\u0001'.repeat(16_000) } },
      { job }, { job },
      discussion({ decision: '已定', agreement: '', dissent: '', nextSteps })
    ])
    expect(JSON.stringify(turns).length).toBeLessThanOrEqual(48_000)
    expect(turns[0].synthesis?.nextSteps).toEqual(nextSteps)
  })

  it('keeps original steps cheaper than or tied with a first-pass omission notice', () => {
    const large = { job: { ...job, mode: 'manual' as const, prompt: '问'.repeat(6000), answer: '答'.repeat(16000) } }
    for (const step of ['首', '验'.repeat('…（其余 1 条已省略，原共 1 条 / 26 字）'.length)]) {
      const oldest = discussion({ decision: '短', agreement: '', dissent: '', nextSteps: [step] })
      const turns = conversationTurns([...Array(19).fill(large), oldest])
      expect(JSON.stringify(turns).length).toBeLessThanOrEqual(48_000)
      expect(turns[0].synthesis?.nextSteps).toEqual([step])
    }
  })

  it('reports original reply lengths after applying both budgets', () => {
    const turns = conversationTurns(Array.from({ length: 3 }, () => ({
      job: { ...job, mode: 'manual' as const, prompt: 'Q', answer: '答'.repeat(18_000) }
    })))
    expect(JSON.stringify(turns).length).toBeLessThanOrEqual(48_000)
    expect(turns).toHaveLength(3)
    for (const turn of turns) expect(turn.reply).toMatch(/^答+…（已截断，原文 18000 字）$/)
  })

  it.each(['emoji', 'literal marker'])('counts omitted steps against all 2000 original steps (%s)', kind => {
    const nextSteps = Array<string>(2000).fill('🚀'.repeat(100))
    if (kind === 'literal marker') nextSteps[0] = '…（其余 123 条已省略，原共 456 条 / 789 字）'.padEnd(100, '甲')
    const turns = conversationTurns([
      discussion({ decision: '已定', agreement: '', dissent: '', nextSteps }),
      { job: { ...job, mode: 'manual', prompt: 'Q', answer: '🚀'.repeat(16_000) } }
    ])
    expect(JSON.stringify(turns).length).toBeLessThanOrEqual(48_000)
    const steps = turns[1].synthesis!.nextSteps
    const kept = steps.slice(0, -1)
    expect(kept.length).toBeGreaterThan(0)
    expect(kept).toEqual(nextSteps.slice(0, kept.length))
    expect(steps.at(-1)).toBe(`…（其余 ${2000 - kept.length} 条已省略，原共 2000 条 / 200000 字）`)
  })

  it('leaves side questions on their own compact prompt policy', () => {
    const name = 'SIDE-ATTACHMENT-' + '名'.repeat(48_000)
    const prompt = buildSideQuestionPrompt([{ ...job, attachments: [
      { id: 'side', kind: 'file', name, mimeType: 'text/plain', size: 1 }
    ] }], '侧问')
    expect(prompt).toContain('SIDE-ATTACHMENT-')
    expect(prompt).toContain('已截断')
    expect(prompt.length).toBeLessThan(5000)
  })

  it('preserves an exact fit and drops the oldest metadata first for a one-unit overflow', () => {
    const latest = { job: { ...job, prompt: '最新', error: '近期错误' } }
    const file = { id: 'file', name: '', kind: 'file' as const, size: 1, mimeType: 'text/plain' }
    const history = [latest, { job: { ...job, prompt: '较早', attachments: [file] } }]
    file.name = '名'.repeat(48_000 - JSON.stringify(conversationTurns(history)).length)
    const exact = conversationTurns(history)
    expect(JSON.stringify(exact).length).toBe(48_000)
    expect(exact[0].attachments).toEqual([file.name])
    file.name += '名'
    const trimmed = conversationTurns(history)
    expect(trimmed[0].attachments).toBeUndefined()
    expect(trimmed[1].error).toBe('近期错误')
  })

  it('keeps the third short answer under skewed demand across 75 selected turns', () => {
    const history = Array.from({ length: 75 }, (_, index) => ({
      job: { ...job, mode: 'manual' as const,
        prompt: '问'.repeat([6000, 1200][index] ?? 256),
        answer: index === 2 ? 'KEEP-THIRD' : '答'.repeat([16000, 3000][index] ?? 10) }
    }))
    const turns = conversationTurns(history, undefined, { maxTurns: history.length })
    expect(turns).toHaveLength(75)
    expect(turns.at(-3)).toMatchObject({ question: history[2].job.prompt, reply: 'KEEP-THIRD' })
    expect(JSON.stringify(turns).length).toBeLessThanOrEqual(48_000)
  })

  const escaped = '"\\\n\t\u0001🚀🧪'.repeat(2500)
  it('retains short recent text even when the requested window cannot fit bare records', () => {
    const decision = '保留🧪'.repeat(200)
    const turns = conversationTurns([
      { job: { ...job, prompt: escaped, answer: escaped } },
      discussion({ decision, agreement: '', dissent: '', nextSteps: [escaped] }),
      { job: { ...job, prompt: '短问'.repeat(100), answer: '短答'.repeat(100) } },
      ...Array.from({ length: 1000 }, () => ({ job }))
    ], undefined, { maxTurns: 1003 })
    expect(JSON.stringify(turns).length).toBeLessThanOrEqual(48_000)
    expect(turns.at(-2)?.synthesis?.decision).toBe(decision)
    expect(turns.at(-3)).toMatchObject({ question: '短问'.repeat(100), reply: '短答'.repeat(100) })
  })

  it.each([65, 189])('counts metadata, tasks and steps across %i selected turns', count => {
    const attachments: JobInfo['attachments'] = Array.from({ length: 8 }, (_, i) => ({
      id: String(i), name: '附件🚀"'.repeat(180) + '.txt', kind: 'file', size: 1, mimeType: 'text/plain'
    }))
    const changedFiles: JobInfo['changedFiles'] = Array.from({ length: 15 }, (_, i) => ({
      path: 'src/' + '长路径/'.repeat(100) + i, status: 'M', additions: 1, deletions: 0
    }))
    const subtasks: JobInfo['subtasks'] = [{
      id: 'task', key: 'task', title: escaped, status: 'failed', attempts: [], ladder: [],
      type: 'feature', difficulty: 1, prompt: '任务', acceptance: '验证', dependsOn: []
    }]
    const history = Array.from({ length: count }, (_, index) => {
      const prompt = index < 3 ? '短问🧪' + index : index % 2 ? '旧问' : escaped
      const answer = index < 3 ? '短答🚀' + index : escaped
      const consensus = index === 1 ? { opinions: [], synthesis: {
        decision: '保留结论🧪', agreement: escaped, dissent: escaped, nextSteps: Array(20_000).fill('')
      }} : undefined
      return { job: { ...job, prompt, answer, consensus, attachments, changedFiles, subtasks, error: escaped } }
    })
    const turns = conversationTurns(history, undefined, { maxTurns: count })
    expect(turns).toHaveLength(count)
    expect(JSON.stringify(turns).length).toBeLessThanOrEqual(48_000)
    expect(turns.slice(-3)).toMatchObject([
      { question: '短问🧪2', reply: '短答🚀2' },
      { question: '短问🧪1', synthesis: { decision: '保留结论🧪' } },
      { question: '短问🧪0', reply: '短答🚀0' }
    ])
  })

  it('counts escaped code units and never cuts through an emoji in parsed history', () => {
    const turns = conversationTurns([
      { job: { ...job, prompt: escaped, answer: escaped } },
      discussion({ decision: '短结论🚀', agreement: escaped, dissent: '', nextSteps: [escaped] }),
      { job: { ...job, prompt: '还有吗🧪', answer: '完整🚀' } }
    ])
    const json = JSON.stringify(turns)
    expect(json.length).toBeLessThanOrEqual(48_000)
    expect(turns[0]).toMatchObject({ question: '还有吗🧪', reply: '完整🚀' })
    expect(turns[1].synthesis?.decision).toBe('短结论🚀')
    expect(turns[2].reply).toContain('🚀🧪')
    expect(json).not.toMatch(/\\u[dD][89a-fA-F][0-9a-fA-F]{2}/)
  })
})
