// Development fixture. The RNG and model outcomes are independent of the run date.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { Attempt, Band, JobInfo, ModelRef, SubtaskInfo, TaskType } from '../src/shared/types'
import { LEGACY_STRATEGIES } from '../src/main/core/legacyStrategies'

const dir = process.argv[2]
if (!dir) throw new Error('用法：npx tsx scripts/seed-stats.ts <新的数据目录>')
const output = resolve(dir, 'jobs.json')
if (existsSync(output) || existsSync(resolve(dir,'baton.sqlite'))) throw new Error('目录中已有 Baton 数据，请选择新的种子数据目录。')
mkdirSync(resolve(dir), { recursive: true })

let state = 0x4ba701
function random() {
  state = (Math.imul(state, 1664525) + 1013904223) >>> 0
  return state / 2 ** 32
}
const codex = LEGACY_STRATEGIES[0], balanced = LEGACY_STRATEGIES[1]
const [luna, sol, astra] = codex.ladders.easy
const haiku = balanced.reviewer, sonnet = balanced.altReviewers!.codex, opus = codex.ladders.design[0]
const bands: Band[] = ['easy', 'easy', 'easy', 'easy', 'medium', 'medium', 'hard', 'design']
const types: TaskType[] = ['simple_edit', 'docs', 'feature', 'test', 'refactor', 'debug']
const jobs: JobInfo[] = []
const expected = { jobs: 0, easyLunaFirst: { n: 0, pass: 0 }, claudeCostUsd: 0 }
const midnight = new Date()
midnight.setHours(0, 0, 0, 0)

function usage(ref: ModelRef, cost: number) {
  const tokens = { inputTokens: Math.round(100 + 800 * random()), outputTokens: Math.round(40 + 200 * random()) }
  if (ref.agent !== 'claude') return tokens
  expected.claudeCostUsd += cost
  return { ...tokens, costUsd: cost }
}
for (let i = 0; i < 300; i++) {
  const strategy = LEGACY_STRATEGIES[i % 3]
  const band = bands[i % bands.length]
  const mode = i % 17 === 16 ? 'consensus' : i % 13 === 12 ? 'manual' : 'auto'
  const day = i % 85
  const date = new Date(midnight)
  date.setDate(date.getDate() - day)
  const start = +date + i * 311
  const id = 'seed-' + String(i + 1).padStart(3, '0')
  const repoPath = resolve(dir, i % 3 === 0 ? 'project-b' : 'project-a')
  const j: JobInfo = { id, title: '样本 ' + (i + 1), prompt: '统计演示', repoPath, mode, status: 'merged', createdAt: start,
    worktreePath: join(repoPath, id), baseBranch: 'main', branch: 'baton/' + id, subtasks: [] }
  jobs.push(j)
  expected.jobs++
  if (mode === 'consensus') {
    j.status = 'answered'
    j.leader = codex.planner
    j.consensus = { opinions: [astra, sonnet].map((ref, index) => ({ ref, streamId: id + '-p' + (index + 1), status: 'done',
      startedAt: start, finishedAt: start + 10_000, usage: usage(ref, .016), recommendation: '保持现状', reasoning: '演示', confidence: 4 })),
      synthesis: { decision: '保持现状', agreement: '测试充分', dissent: '无', nextSteps: [] },
      synthUsage: usage(codex.planner, 0), synthStartedAt: start + 10_000, synthFinishedAt: start + 15_000 }
    j.finishedAt = start + 15_000
    continue
  }
  const first = band === 'easy' ? [luna, sol, astra][Math.floor(i / 8) % 3] : band === 'medium' ? [sol, sonnet][i % 2] : band === 'hard' ? astra : opus
  if (mode === 'auto') {
    j.strategyId = strategy.id
    j.strategy = strategy
    j.leader = strategy.planner
    j.planStartedAt = start
    j.planFinishedAt = start + 6000
    j.planUsage = usage(strategy.planner, .012)
  } else j.manual = first
  const ladder = mode === 'manual' ? [first] : [first, ...(first === luna ? [sol, astra] : first === astra ? [opus] : [astra])]
  const s: SubtaskInfo = { id: id + '-code', key: 'code', title: '修改并验证', prompt: '按要求实现', acceptance: '测试通过',
    dependsOn: [], type: band === 'design' ? 'design' : types[Math.floor(i / 8) % types.length],
    difficulty: band === 'easy' ? 2 : band === 'medium' ? 3 : 4, ladder: [...ladder], attempts: [], status: 'failed' }
  j.subtasks.push(s)
  let time = start + 6100
  // Skipped/quota/cancelled samples do not affect the expected first-valid sample below.
  if (mode === 'auto' && i % 11 === 0) {
    const kind = ['skipped', 'error', 'cancelled'][Math.floor(i / 11) % 3] as 'skipped' | 'error' | 'cancelled'
    s.ladder.unshift(haiku)
    s.attempts.push({ n: 1, ref: haiku, startedAt: time, finishedAt: time, result: kind, quota: kind !== 'cancelled',
      usage: kind === 'skipped' ? undefined : usage(haiku, .001), feedback: kind === 'cancelled' ? '取消' : '额度不可用' })
  }
  for (const ref of ladder) {
    const probability = ref === luna ? .45 : ref === sol ? .9 : ref === sonnet ? .8 : ref === opus ? .9 : .85
    const passed = random() < probability
    if (mode === 'auto' && band === 'easy' && ref === luna && first === luna) {
      expected.easyLunaFirst.n++
      if (passed) expected.easyLunaFirst.pass++
    }
    const execMs = ref === astra || ref === opus ? 260_000 : ref === luna ? 150_000 : 60_000
    const a: Attempt = { n: s.attempts.length + 1, ref, result: passed ? 'passed' : 'failed', startedAt: time,
      execFinishedAt: time + execMs, finishedAt: time + execMs + 12_000, usage: usage(ref, .04) }
    if (mode === 'auto') {
      // Historical samples include different review policies: Luna and Astra had paid reviews,
      // Sol used the subscription reviewer. This makes the cost target observable in the demo.
      const dual = band === 'hard' || band === 'design'
      const reviewers = dual ? [sonnet, codex.planner] : [ref === sol ? codex.reviewer : haiku]
      a.reviews = reviewers.map((reviewer, n) => ({ ref: reviewer, pass: passed || dual && n === i % 2, feedback: passed ? '' : '需要补测',
        startedAt: a.execFinishedAt, finishedAt: a.finishedAt, usage: usage(reviewer, ref === luna ? .09 : .015) }))
    }
    s.attempts.push(a)
    time = a.finishedAt! + 100
    if (passed) { s.status = 'passed'; break }
  }
  if (s.status === 'failed') j.status = 'failed'
  else if (mode === 'auto') {
    j.finalReview = { ref: strategy.planner, startedAt: time, finishedAt: time + 5000, usage: usage(strategy.planner, .011),
      verdict: i % 9 === 0 ? 'concerns' : 'pass', summary: '终审完成', issues: i % 9 === 0 ? ['检查边界输入'] : [] }
  }
  j.finishedAt = time + 5000
  if (i % 19 === 0) {
    delete j.planStartedAt
    delete j.planFinishedAt
    delete j.strategy
    for (const a of s.attempts) {
      delete a.execFinishedAt
      for (const r of a.reviews ?? []) { delete r.startedAt; delete r.finishedAt }
    }
    if (j.finalReview) { delete j.finalReview.startedAt; delete j.finalReview.finishedAt }
  }
}
writeFileSync(output, JSON.stringify(jobs), 'utf8')
console.log(output)
console.log(JSON.stringify({ ...expected, claudeCostUsd: Number(expected.claudeCostUsd.toFixed(6)) }))
