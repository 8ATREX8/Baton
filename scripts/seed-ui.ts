// Development fixture for checking the interface in a real window.
// It writes a fresh Baton data directory holding one conversation per screen state that survives a restart,
// plus a small Git project those conversations point at. Nothing here calls a model or touches personal data.
//
//   npx tsx scripts/seed-ui.ts <新的数据目录>
//   set BATON_DATA_DIR=<该目录> && npx electron-vite dev
//
// States that only exist while Baton runs (a turn in progress, a live approval request) cannot be stored:
// on start-up recovery marks an unfinished turn as interrupted, and approval requests live in memory.
// The renderer tests cover those; screenshots of them stay 待验证.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { AgentEvent, Attempt, ChangedFile, JobInfo, ModelRef, ReviewRecord, SubtaskInfo, TaskEvent } from '../src/shared/types'
import { LEGACY_STRATEGIES } from '../src/main/core/legacyStrategies'

const balanced = LEGACY_STRATEGIES[1]
const codexFirst = LEGACY_STRATEGIES[0]
const astra = balanced.planner
const sonnet = balanced.altReviewers!.codex
const haiku = balanced.reviewer
const sol = codexFirst.reviewer
const opus = codexFirst.ladders.design[0]

const MIN = 60_000
const sha = (seed: string) => (seed.repeat(40) + '0'.repeat(40)).slice(0, 40)

export interface UiSeedOptions {
  /** The Git project every conversation works in. */
  repoPath: string
  /** Its current commit, used as the base of plans, drafts and checks. */
  baseCommit: string
  /** Time of the newest record. Older states are spread back from here so the sidebar sorts them. */
  now: number
}

/** Name → what a person should see when opening that conversation. Used by the test and printed by the CLI. */
export const UI_SEED_STATES = {
  'ui-review': '待合并：三个子任务全部通过，终审通过，标题栏和侧栏显示待合并，回合底部有「合并到 main」',
  'ui-final-timeout': '合并前全量检查超时：合并按钮变成「重新验证此版本」，下方显示检查输出末尾',
  'ui-partial': '部分交付：一个子任务通过、一个失败，可「合并已通过部分」或「重新规划」',
  'ui-plan': '计划模式：回合里是实施计划卡，可选执行权限后「按计划执行」',
  'ui-chat': '单聊多轮：三轮问答，含代码块、表格和列表；最后一轮连接超时失败，可重试',
  'ui-discussion': '讨论投票：三位参与者意见不同，结论里有分歧和下一步，可「按结论执行」',
  'ui-failed': '派单失败：子任务两次未通过，显示评审意见和错误摘要，可「重新规划」',
  'ui-merged': '已合并：显示改动文件清单和合并成功提示',
  'ui-switch': '中途切换工作方式：先聊天，再讨论，最后按结论派单并已合并；侧栏图标显示最近一轮的派单'
} as const

type Seed = keyof typeof UI_SEED_STATES

function job(id: Seed, opts: UiSeedOptions, minutesAgo: number, fields: Partial<JobInfo> & Pick<JobInfo, 'title' | 'prompt' | 'mode' | 'status'>): JobInfo {
  const createdAt = opts.now - minutesAgo * MIN
  return { id, conversationId: id, repoPath: opts.repoPath, createdAt, startedAt: createdAt, finishedAt: createdAt + 4 * MIN,
    worktreePath: '', baseBranch: 'main', branch: 'baton/' + id, subtasks: [], ...fields }
}

function task(jobId: string, key: string, title: string, fields: Partial<SubtaskInfo> = {}): SubtaskInfo {
  return { id: jobId + '-' + key, key, title, prompt: title, acceptance: '相关测试全部通过', dependsOn: [], type: 'test', difficulty: 2,
    ladder: [sol, astra], attempts: [], status: 'passed', ...fields }
}

const review = (ref: ModelRef, pass: boolean, feedback = ''): ReviewRecord => ({ ref, pass, feedback })

/** An attempt that went through checks and review and was integrated into the job branch. */
function passedAttempt(n: number, ref: ModelRef, start: number, revision: string, opts: UiSeedOptions): Attempt {
  return { n, ref, startedAt: start, execFinishedAt: start + 2 * MIN, finishedAt: start + 3 * MIN, result: 'passed', phase: 'integrated',
    baseRevision: opts.baseCommit, candidateRevision: revision, checkedRevision: revision, checkCommand: 'npm.cmd run typecheck && npm.cmd run test:unit',
    reviewers: [haiku], reviews: [review(haiku, true)], usage: { inputTokens: 1840, outputTokens: 412 } }
}

const files: ChangedFile[] = [
  { path: 'src/parser.ts', status: 'M', additions: 40, deletions: 12 },
  { path: 'test/parser.test.ts', status: 'A', additions: 46, deletions: 0 },
  { path: 'package.json', status: 'M', additions: 1, deletions: 0 }
]

export function buildUiJobs(opts: UiSeedOptions): JobInfo[] {
  const jobs: JobInfo[] = []
  const auto = { mode: 'auto' as const, strategyId: balanced.id, strategy: balanced, leader: astra, planRef: astra, permissionMode: 'auto' as const }

  // 待合并 — every subtask passed and the final review agreed.
  {
    const j = job('ui-review', opts, 8, { ...auto, title: '补 parser 单元测试', status: 'review', changedFiles: files,
      prompt: '给 parser 补单元测试，覆盖主要函数，并修复测试中发现的问题',
      planSummary: '先梳理现有测试，再补 parser 用例，最后修复测试暴露的问题。' })
    const t0 = j.createdAt + MIN
    j.subtasks = [
      task(j.id, 'survey', '梳理现有测试', { type: 'inspect', attempts: [{ ...passedAttempt(1, sol, t0, sha('a1'), opts), phase: undefined, candidateRevision: undefined, checkedRevision: undefined, checkCommand: undefined }],
        findings: '现有 12 个用例只覆盖了 tokenize。' }),
      task(j.id, 'tests', '补 parser 测试', { dependsOn: ['survey'], attempts: [passedAttempt(1, sonnet, t0 + 3 * MIN, sha('b2'), opts)] }),
      task(j.id, 'fix', '修复测试发现的问题', { type: 'debug', dependsOn: ['tests'], attempts: [
        { n: 1, ref: sol, startedAt: t0 + 6 * MIN, finishedAt: t0 + 8 * MIN, result: 'failed', feedback: '空输入时仍抛出 TypeError，需要返回空列表。',
          reviews: [review(haiku, false, '空输入时仍抛出 TypeError，需要返回空列表。')] },
        passedAttempt(2, astra, t0 + 8 * MIN, sha('c3'), opts)] })
    ]
    j.finalReview = { ref: astra, verdict: 'pass', summary: '三项改动都有测试覆盖，空输入的边界已处理。', issues: [] }
    j.answer = '已补齐 parser 的单元测试（新增 18 个用例），并修复了空输入时抛出 TypeError 的问题。'
    jobs.push(j)
  }

  // 合并前全量检查超时 — the merge waits for the same version to be checked again.
  {
    const j = job('ui-final-timeout', opts, 40, { ...auto, title: '整理日志模块', status: 'review', changedFiles: files.slice(0, 1),
      prompt: '把散落在各处的日志调用统一到 logger 模块' })
    j.subtasks = [task(j.id, 'logger', '统一日志调用', { type: 'refactor', attempts: [passedAttempt(1, sonnet, j.createdAt + MIN, sha('d4'), opts)] })]
    j.finalCheck = { revision: sha('d4'), targetHead: opts.baseCommit, command: 'npm.cmd test', linkDeps: true, status: 'timed-out',
      detail: '合并前全量检查超过 10 分钟未结束，目标分支保持原状。\n…\n ✓ test/logger.test.ts (14 tests) 2.1s\n ⏱ test/integration/export.integration.test.ts' }
    j.answer = '已把 23 处 console 调用改为 logger，并保留原有输出格式。'
    jobs.push(j)
  }

  // 部分交付 — one subtask passed on its own, the other failed.
  {
    const j = job('ui-partial', opts, 95, { ...auto, title: '新增导出功能', status: 'failed', failureCode: 'subtasks-incomplete',
      prompt: '新增导出为 CSV 和 JSON 的功能', error: '「导出为 JSON」两次未通过评审，其余部分已通过。' })
    j.subtasks = [
      task(j.id, 'csv', '导出为 CSV', { type: 'feature', attempts: [passedAttempt(1, sonnet, j.createdAt + MIN, sha('e5'), opts)] }),
      task(j.id, 'json', '导出为 JSON', { type: 'feature', status: 'failed', ladder: [sol, astra], attempts: [1, 2].map(n => ({
        n, ref: n === 1 ? sol : astra, startedAt: j.createdAt + (2 + 3 * n) * MIN, finishedAt: j.createdAt + (4 + 3 * n) * MIN, result: 'failed' as const,
        phase: 'rejected' as const, feedback: '日期字段没有按 ISO 8601 输出，缺少对应测试。', reviews: [review(haiku, false, '日期字段没有按 ISO 8601 输出，缺少对应测试。')] })) })
    ]
    jobs.push(j)
  }

  // 计划 — read-only plan waiting for「按计划执行」.
  {
    const j = job('ui-plan', opts, 180, { ...auto, permissionMode: 'plan', title: '迁移配置读取', status: 'answered',
      prompt: '把配置读取从 JSON 文件迁移到环境变量，先出计划',
      planSummary: '分三步迁移，保持旧配置文件可读一个版本。',
      planProposal: { summary: '分三步迁移，保持旧配置文件可读一个版本。', baseCommit: opts.baseCommit, markdown: [
        '## 实施计划', '', '1. **新增 `readEnvConfig`**：读取 `BATON_*` 环境变量，缺失时返回 `undefined`。',
        '2. **兼容旧文件**：环境变量优先，其次读取 `config.json`，并在日志里提示迁移。',
        '3. **补测试**：覆盖三种来源的优先级和非法值。', '', '| 文件 | 改动 |', '| --- | --- |',
        '| `src/config.ts` | 新增读取顺序 |', '| `test/config.test.ts` | 新增 9 个用例 |'].join('\n') } })
    jobs.push(j)
  }

  // 单聊多轮 — three turns in one conversation; the last one failed.
  {
    const chat = { mode: 'manual' as const, manual: sonnet, manualChat: true, chatPermissionApplied: true as const, permissionMode: 'plan' as const }
    const root = job('ui-chat', opts, 300, { ...chat, title: '解释启动流程', status: 'answered', prompt: '用大白话讲讲这个项目是怎么启动的，入口在哪？',
      answer: '入口是 `src/index.ts`。启动时依次做三件事：\n\n1. 读取配置\n2. 打开数据库\n3. 启动 HTTP 服务\n\n```ts\nexport async function main() {\n  const config = await loadConfig()\n  const db = await openDatabase(config.dbPath)\n  await serve(config.port, db)\n}\n```' })
    const second = { ...job('ui-chat', opts, 290, { ...chat, title: '启动耗时', status: 'answered', prompt: '哪一步最慢？',
      answer: '| 步骤 | 平均耗时 |\n| --- | --- |\n| 读取配置 | 3 ms |\n| 打开数据库 | 180 ms |\n| 启动服务 | 12 ms |\n\n最慢的是打开数据库，主要花在建索引上。' }), id: 'ui-chat-2', parentId: 'ui-chat' }
    const third = { ...job('ui-chat', opts, 280, { ...chat, title: '加快启动', status: 'failed', prompt: '有办法让它快一点吗？',
      error: '连接超时：模型在 120 秒内没有返回。\n请求 ID req_seed_0001' }), id: 'ui-chat-3', parentId: 'ui-chat-2' }
    jobs.push(root, second, third)
  }

  // 讨论投票 — participants disagree; the summary keeps the dissent.
  {
    const j = job('ui-discussion', opts, 24 * 60 + 30, { mode: 'consensus', title: '测试框架选型', status: 'answered', leader: astra,
      prompt: '这个项目的测试应该继续用 vitest，还是换成 node:test？请结合现有代码说明理由' })
    const t0 = j.createdAt
    j.consensus = { snapshotCommit: opts.baseCommit,
      opinions: [
        { ref: astra, streamId: j.id + '-p1', status: 'done', startedAt: t0, finishedAt: t0 + 40_000, confidence: 4,
          recommendation: '继续使用 vitest', reasoning: '现有用例和快照都基于 vitest，迁移成本高，收益只是少一个依赖。' },
        { ref: sonnet, streamId: j.id + '-p2', status: 'done', startedAt: t0, finishedAt: t0 + 52_000, confidence: 4,
          recommendation: '继续使用 vitest，集成测试单独配置', reasoning: '集成测试和单测混在一起拖慢了反馈，应拆成两套配置。' },
        { ref: opus, streamId: j.id + '-p3', status: 'done', startedAt: t0, finishedAt: t0 + 61_000, confidence: 3,
          recommendation: '新代码改用 node:test', reasoning: '核心库没有前端依赖，用 node:test 可以去掉构建步骤。' }
      ],
      synthesis: { decision: '继续使用 vitest，并把集成测试拆成单独的配置。', agreement: '现有用例迁移成本高；集成测试应和单测分开跑。',
        dissent: 'Claude Opus 认为新写的核心库可以改用 node:test，以去掉构建步骤。', nextSteps: ['新增 vitest.integration.config', '在 README 写明两套命令'] },
      synthStartedAt: t0 + 61_000, synthFinishedAt: t0 + 75_000 }
    j.finishedAt = t0 + 75_000
    jobs.push(j)
  }

  // 派单失败 — the subtask ran out of models to try.
  {
    const j = job('ui-failed', opts, 2 * 24 * 60, { ...auto, title: '升级依赖', status: 'failed', failureCode: 'subtasks-incomplete',
      prompt: '把 React 升到最新版本，修好所有类型错误',
      error: '「升级 React 并修复类型」两次未通过：类型检查仍有 4 处错误。\n\nsrc/App.tsx(42,7): error TS2322: Type \'string | undefined\' is not assignable to type \'string\'.\nsrc/hooks/useJobs.ts(18,3): error TS2345: …' })
    j.subtasks = [task(j.id, 'upgrade', '升级 React 并修复类型', { type: 'refactor', status: 'failed', stopReason: '合格阶梯已用完', attempts: [1, 2].map(n => ({
      n, ref: n === 1 ? sol : astra, startedAt: j.createdAt + n * 3 * MIN, finishedAt: j.createdAt + (n * 3 + 2) * MIN, result: 'failed' as const,
      failureCode: 'check-failed' as const, checkFailureSummary: '类型检查仍有 4 处错误', feedback: '类型检查仍有 4 处错误。' })) })]
    jobs.push(j)
  }

  // 中途切换工作方式 — a chat, then a discussion about it, then 派单 on the conclusion, all in one conversation.
  {
    const root = job('ui-switch', opts, 150, { mode: 'manual', manual: sonnet, manualChat: true, chatPermissionApplied: true, permissionMode: 'plan',
      title: '统一日志写法', status: 'answered', prompt: '这个项目现在的日志是怎么写的？',
      answer: '大部分模块直接调用 `console.log`，只有 `src/server.ts` 用了自己写的 `log()`，两种写法输出的格式不一样。' })
    // What the switches saved: the leader of the last 派单, the discussion's participants and the permission picked.
    Object.assign(root, { conversationModel: astra, conversationParticipants: [astra, sonnet], conversationStrategyId: balanced.id,
      conversationPermissionMode: 'auto' })
    const talk: JobInfo = { ...job('ui-switch', opts, 140, { mode: 'consensus', title: '统一日志', status: 'answered', leader: astra,
      permissionMode: 'plan', strategyId: balanced.id, strategy: balanced, prompt: '要统一成一个 logger 模块，还是保留 console？' }),
      id: 'ui-switch-2', parentId: 'ui-switch' }
    const t0 = talk.createdAt
    const synthesis = { decision: '新增 src/logger.ts，统一替换各处的 console.log。', agreement: '两种写法并存时日志难以检索。',
      dissent: '', nextSteps: ['新增 logger 模块', '替换现有调用'] }
    talk.consensus = { snapshotCommit: opts.baseCommit, synthesis, synthStartedAt: t0 + 50_000, synthFinishedAt: t0 + 60_000,
      opinions: [
        { ref: astra, streamId: talk.id + '-p1', status: 'done', startedAt: t0, finishedAt: t0 + 40_000, confidence: 4,
          recommendation: '统一成 logger 模块', reasoning: '格式一致后才能按级别过滤和检索。' },
        { ref: sonnet, streamId: talk.id + '-p2', status: 'done', startedAt: t0, finishedAt: t0 + 45_000, confidence: 4,
          recommendation: '统一成 logger 模块，先不引入第三方库', reasoning: '需求简单，自己封装几行就够。' }
      ] }
    talk.finishedAt = t0 + 60_000
    const work: JobInfo = { ...job('ui-switch', opts, 120, { ...auto, title: '按结论统一日志', status: 'merged', changedFiles: files.slice(0, 1),
      prompt: [talk.prompt, '讨论结论\n' + synthesis.decision, '下一步\n' + synthesis.nextSteps.join('\n')].join('\n\n'),
      answer: '已新增 logger 模块，并替换了 12 处 console.log。' }), id: 'ui-switch-3', parentId: 'ui-switch-2' }
    work.subtasks = [task(work.id, 'logger', '新增 logger 并替换调用', { type: 'refactor',
      attempts: [passedAttempt(1, sonnet, work.createdAt + MIN, sha('e5'), opts)] })]
    jobs.push(root, talk, work)
  }

  // 已合并 — the record left after a successful merge.
  {
    const j = job('ui-merged', opts, 3 * 24 * 60, { ...auto, title: '修复登录超时', status: 'merged', changedFiles: files.slice(0, 2),
      prompt: '登录接口偶尔超时，找出原因并修复', answer: '超时来自没有复用数据库连接，已改为连接池并加了回归测试。' })
    j.subtasks = [task(j.id, 'fix', '改用连接池', { type: 'debug', attempts: [passedAttempt(1, sonnet, j.createdAt + MIN, sha('f6'), opts)] })]
    j.finalReview = { ref: astra, verdict: 'pass', summary: '改动集中，回归测试覆盖了超时场景。', issues: [] }
    jobs.push(j)
  }
  return jobs
}

/**
 * Run records for a few streams, so a finished turn has activity to fold: what the leader planned, what each task
 * read, ran and changed. Keyed by stream id (the job, a subtask or a discussion participant).
 */
export function buildUiEvents(jobs: JobInfo[]): Record<string, TaskEvent[]> {
  const read =(file: string): AgentEvent => ({ kind: 'tool', name: 'Read', detail: JSON.stringify({ file_path: file }) })
  const run = (command: string): AgentEvent => ({ kind: 'tool', name: 'Bash', detail: JSON.stringify({ command }) })
  const edit = (file: string): AgentEvent => ({ kind: 'tool', name: 'Edit', detail: JSON.stringify({ file_path: file }) })
  const write = (file: string): AgentEvent => ({ kind: 'tool', name: 'Write', detail: JSON.stringify({ file_path: file }) })
  const grep = (pattern: string): AgentEvent => ({ kind: 'tool', name: 'Grep', detail: JSON.stringify({ pattern }) })
  const say = (text: string): AgentEvent => ({ kind: 'text', text })
  const phase = (text: string): AgentEvent => ({ kind: 'phase', text })
  const streams: Record<string, AgentEvent[]> = {
    'ui-review': [phase('规划'), read('README.md'), read('src/parser.ts'), say('拆成三步：梳理测试、补用例、修复问题。')],
    'ui-review-survey': [read('test/parser.test.ts'), grep('describe\\('), read('package.json'), say('现有 12 个用例只覆盖了 tokenize。')],
    'ui-review-tests': [phase('第 1 次尝试'), read('src/parser.ts'), write('test/parser.test.ts'), run('npm test'), say('新增 18 个用例。'),
      phase('验收'), run('npm test'), phase('✓ 通过')],
    'ui-review-fix': [phase('第 2 次尝试'), read('src/parser.ts'), edit('src/parser.ts'), run('npm test'), say('空输入返回空列表。'), phase('✓ 通过')],
    'ui-chat': [read('src/index.ts'), read('src/config.ts'), grep('serve('), say('入口是 src/index.ts。')],
    'ui-chat-2': [read('src/db.ts'), grep('createIndex')],
    'ui-discussion-p1': [read('package.json'), read('vitest.config.ts'), grep('from \'vitest\'')],
    'ui-discussion-p2': [read('package.json'), grep('integration')],
    'ui-discussion-p3': [read('src/core/index.ts'), run('node --test --help')],
    'ui-failed-upgrade': [run('npm install react@latest'), run('npx tsc --noEmit'), edit('src/App.tsx'), run('npx tsc --noEmit')]
  }
  const start = (id: string) => {
    const job = jobs.find(j => j.id === id || j.subtasks.some(t => t.id === id) || j.consensus?.opinions.some(o => o.streamId === id))
    if (!job) throw new Error('样本事件指向不存在的流：' + id)
    return job.startedAt ?? job.createdAt
  }
  return Object.fromEntries(Object.entries(streams).map(([id, events]) =>
    [id, events.map((event, i) => ({ taskId: id, ts: start(id) + i * 1000, event }))]))
}

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8',
  env: { ...process.env, GIT_AUTHOR_NAME: 'Baton UI Seed', GIT_AUTHOR_EMAIL: 'seed@baton.invalid',
    GIT_COMMITTER_NAME: 'Baton UI Seed', GIT_COMMITTER_EMAIL: 'seed@baton.invalid' } }).trim()

/** A tiny committed project so the files panel and project checks have something real to read. */
function createDemoProject(path: string) {
  mkdirSync(join(path, 'src'), { recursive: true })
  mkdirSync(join(path, 'test'), { recursive: true })
  writeFileSync(join(path, 'README.md'), '# demo-project\n\nBaton 界面检查用的示例项目。\n')
  writeFileSync(join(path, 'package.json'), JSON.stringify({ name: 'demo-project', private: true, scripts: { test: 'node --test' } }, null, 2) + '\n')
  writeFileSync(join(path, 'src', 'parser.ts'), 'export function parse(input: string): string[] {\n  return input.split(/\\s+/).filter(Boolean)\n}\n')
  writeFileSync(join(path, 'test', 'parser.test.ts'), "import { parse } from '../src/parser'\n// 用例待补\n")
  git(path, 'init', '-q', '-b', 'main')
  git(path, 'add', '-A')
  git(path, 'commit', '-q', '-m', 'Initial demo project')
  return git(path, 'rev-parse', 'HEAD')
}

function main() {
  const dir = process.argv[2]
  if (!dir) throw new Error('用法：npx tsx scripts/seed-ui.ts <新的数据目录>')
  const data = resolve(dir)
  if (existsSync(join(data, 'jobs.json')) || existsSync(join(data, 'baton.sqlite'))) throw new Error('目录中已有 Baton 数据，请选择新的种子数据目录。')
  mkdirSync(data, { recursive: true })
  const repoPath = join(data, 'demo-project')
  if (existsSync(repoPath)) throw new Error('目录中已有 demo-project，请选择新的种子数据目录。')
  const baseCommit = createDemoProject(repoPath)
  const jobs = buildUiJobs({ repoPath, baseCommit, now: Date.now() })
  writeFileSync(join(data, 'jobs.json'), JSON.stringify(jobs), 'utf8')
  mkdirSync(join(data, 'events'), { recursive: true })
  for (const [id, rows] of Object.entries(buildUiEvents(jobs)))
    writeFileSync(join(data, 'events', id + '.jsonl'), rows.map(row => JSON.stringify(row)).join('\n') + '\n', 'utf8')
  console.log(join(data, 'jobs.json'))
  for (const [id, text] of Object.entries(UI_SEED_STATES)) console.log(id.padEnd(18) + text)
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main()
