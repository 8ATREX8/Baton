// @vitest-environment happy-dom
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { JobInfo, Settings, SubtaskInfo } from '../../shared/types'
import AcceptancePanel from './AcceptancePanel'
import JobView from './JobView'
import ManualChatReply from './ManualChatReply'
import SettingsDialog from './SettingsDialog'
import { AvailabilityContext } from './AvailabilityBar'

const astra = { agent: 'codex', model: 'astra' }
const sonnet = { agent: 'claude', model: 'sonnet' }
const sha = 'a'.repeat(40)

let host: HTMLDivElement, root: Root, api: Record<string, ReturnType<typeof vi.fn>>
beforeEach(() => {
  api = {
    getStreamSummary: vi.fn(async () => ({ stepCount: 0, toolCounts: {} })),
    getEvents: vi.fn(async () => []),
    onTaskEvent: vi.fn(() => () => {}),
    run: vi.fn(async () => ({})),
    approveSubtask: vi.fn(async () => ({})),
    getDiff: vi.fn(async () => [{ path: 'src/a.ts', status: 'M', additions: 4, deletions: 1 }]),
    openRunReport: vi.fn(async () => {}),
    getSubtaskFallbacks: vi.fn(async () => ({ choices: [] })),
    merge: vi.fn(async () => ({ ok: true, mergedFiles: [], preservedFiles: [], job: {} }))
  }
  vi.stubGlobal('baton', api)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})

const availability = { rows: [], checked: true, connections: [], error: '', update: async () => {} } as never
const render = (node: ReactNode) => act(async () => {
  root.render(<AvailabilityContext.Provider value={availability}>{node}</AvailabilityContext.Provider>)
})
const click = (el: Element | null) => act(async () => { (el as HTMLElement).click() })
const $ = <T extends HTMLElement = HTMLElement>(selector: string) => host.querySelector<T>(selector)
const $$ = (selector: string) => [...host.querySelectorAll<HTMLElement>(selector)]

const baseJob = (subtasks: SubtaskInfo[], over: Partial<JobInfo> = {}): JobInfo => ({
  id: 'j1', title: '验收改造', prompt: '验收改造', mode: 'auto', leader: astra,
  status: 'review', repoPath: 'C:/work/baton', createdAt: 1, branch: 'baton/j1',
  baseBranch: 'main', worktreePath: 'C:/wt/j1', subtasks, ...over
})

it('shows pending manual verification items in JobView and AcceptancePanel without blocking merge', async () => {
  const autoSpec = { key: 'unit', title: '逻辑单测通过', steps: '运行单测', rejectWhen: '断言失败', protocols: [] }
  const manualSpec = { key: 'desktop_ui', title: '真实桌面弹窗目检', steps: '启动桌面版并点击触发弹窗', rejectWhen: '弹窗缺失', protocols: [], verifyBy: 'manual' as const }
  const task: SubtaskInfo = {
    id: 'j1-ui', key: 'ui', title: '弹窗改造', prompt: '', type: 'feature', difficulty: 2, acceptance: '弹窗正常',
    dependsOn: [], status: 'passed', ladder: [astra], outcomes: [autoSpec, manualSpec],
    attempts: [{
      n: 1, ref: astra, startedAt: 1, finishedAt: 2, result: 'passed', phase: 'integrated',
      baseRevision: 'b'.repeat(40), candidateRevision: sha, checkedRevision: sha,
      reviewers: [sonnet],
      reviews: [{
        ref: sonnet, pass: true, feedback: '',
        outcomes: [
          { ...autoSpec, revision: sha, delivery: 'ui', status: 'passed', evidence: '单测通过' },
          { ...manualSpec, revision: sha, delivery: 'ui', status: 'unverified', evidence: '断网无界面沙盒待真机核对' }
        ]
      }]
    }]
  }
  const job = baseJob([task])
  await render(<><JobView job={job} models={null} strategies={[]} onInspectTask={vi.fn()}/><AcceptancePanel job={job}/></>)

  const jobManual = $('.manual-check-summary')!
  expect(jobManual.textContent).toContain('待你合入后实机核对（1 项）')
  expect(jobManual.textContent).toContain('真实桌面弹窗目检')
  expect(jobManual.textContent).toContain('不影响合并')
  expect(jobManual.textContent).toContain('合并前检查按「设置 → 当前项目」执行')
  expect(jobManual.textContent).not.toContain('仍会在隔离版本运行全量测试')
  const mergeBtn = $<HTMLButtonElement>('[data-merge-action]')!
  expect(mergeBtn.disabled).toBe(false)
  expect(mergeBtn.textContent).toContain('合并到 main')

  const panel = $('[aria-label="分项验收"]')!
  expect(panel.querySelector('.wb-verdict')!.getAttribute('data-verdict')).toBe('passed')
  expect(panel.querySelector('.wb-verdict')!.textContent).toBe('分项验收通过')
  const panelManual = panel.querySelector('.wb-manual-checks')!
  expect(panelManual.textContent).toContain('待你合入后实机核对（1 项）')
  expect(panelManual.textContent).toContain('真实桌面弹窗目检')
  expect(panel.textContent).toContain('实机核对')
})

it('requires explicit secondary confirmation before calling approveSubtask for unverified zero-defect drafts', async () => {
  const spec = { key: 'live_api', title: '外网接口联调', steps: '连接真实账号请求', rejectWhen: '请求失败', protocols: [] }
  const task: SubtaskInfo = {
    id: 'j1-api', key: 'api', title: '联调逻辑', prompt: '', type: 'feature', difficulty: 2, acceptance: '接口正常',
    dependsOn: [], status: 'failed', ladder: [astra], outcomes: [spec],
    attempts: [{
      n: 1, ref: astra, startedAt: 1, finishedAt: 2, result: 'failed', phase: 'reviewing',
      baseRevision: 'b'.repeat(40), candidateRevision: sha, pinned: true, failureCode: 'review-evidence-pending',
      feedback: '外网接口联调 · 沙盒断网无法实测',
      reviewers: [sonnet],
      reviews: [{
        ref: sonnet, pass: false, feedback: '', error: '外网接口联调 · 沙盒断网无法实测',
        outcomes: [{ ...spec, revision: sha, delivery: 'api', status: 'unverified', evidence: '沙盒断网无法实测' }]
      }]
    }]
  }
  const job = baseJob([task], { status: 'failed', failureCode: 'subtasks-incomplete' })
  await render(<JobView job={job} models={null} strategies={[]} onInspectTask={vi.fn()}/>)

  const buttons = $$('.checklist-row-actions button').map(b => b.textContent)
  expect(buttons).toContain('重新验证此版本')
  expect(buttons).toContain('认可代码并放行集成')
  expect($('.manual-approve-confirm')).toBeNull()

  const approveBtn = $$('.checklist-row-actions button').find(b => b.textContent === '认可代码并放行集成')!
  await click(approveBtn)
  const dialog = $('.manual-approve-confirm')!
  expect(dialog).not.toBeNull()
  expect(dialog.textContent).toContain(sha.slice(0, 8))
  expect(dialog.textContent).toContain('外网接口联调')
  expect(dialog.textContent).toContain('沙盒断网无法实测')
  expect(dialog.textContent).toContain('合并前检查按「设置 → 当前项目」执行')
  expect(dialog.textContent).toContain('如需在隔离版本运行全量测试，请选「⋯ → 全量检查后合并」')
  expect(dialog.textContent).not.toContain('点击合并前仍会在隔离版本运行全量测试')
  expect(api.approveSubtask).not.toHaveBeenCalled()

  await click($$('.manual-approve-confirm button').find(b => b.textContent === '取消')!)
  expect($('.manual-approve-confirm')).toBeNull()
  expect(api.approveSubtask).not.toHaveBeenCalled()

  await click(approveBtn)
  await click($$('.manual-approve-confirm button').find(b => b.textContent === '确认放行并集成')!)
  expect(api.approveSubtask).toHaveBeenCalledExactlyOnceWith('j1', 'j1-api', sha)
})

it('does not offer manual approval for review-rejected candidates or pure transport errors', async () => {
  const spec = { key: 'logic', title: '校验逻辑', steps: '运行单测', rejectWhen: '逻辑错误', protocols: [] }
  const rejectedTask: SubtaskInfo = {
    id: 'j1-bad', key: 'bad', title: '有缺陷的改动', prompt: '', type: 'feature', difficulty: 2, acceptance: '逻辑正确',
    dependsOn: [], status: 'failed', ladder: [astra], outcomes: [spec],
    attempts: [{
      n: 1, ref: astra, startedAt: 1, finishedAt: 2, result: 'failed', phase: 'reviewing',
      candidateRevision: sha, pinned: true, failureCode: 'review-rejected', feedback: '空指针异常',
      reviewers: [sonnet],
      reviews: [{
        ref: sonnet, pass: false, feedback: '空指针异常',
        outcomes: [{ ...spec, revision: sha, delivery: 'bad', status: 'rejected', evidence: '存在空指针异常' }]
      }]
    }]
  }
  const crashTask: SubtaskInfo = {
    id: 'j1-net', key: 'net', title: '网络报错', prompt: '', type: 'feature', difficulty: 2, acceptance: 'ok',
    dependsOn: [], status: 'failed', ladder: [astra],
    attempts: [{
      n: 1, ref: astra, startedAt: 1, finishedAt: 2, result: 'failed', phase: 'reviewing',
      candidateRevision: sha, pinned: true, failureCode: 'review-call-failed', feedback: '502 Bad Gateway',
      reviewers: [sonnet],
      reviews: [{ ref: sonnet, pass: false, feedback: '', error: '502 Bad Gateway' }]
    }]
  }
  await render(<JobView job={baseJob([rejectedTask, crashTask], { status: 'failed' })} models={null} strategies={[]} onInspectTask={vi.fn()}/>)
  expect($$('button').some(b => b.textContent?.includes('认可代码并放行集成'))).toBe(false)
})

it('keeps original review evidence and manual-check reminders visible in AcceptancePanel after manual approval', async () => {
  const spec = { key: 'live_api', title: '外网接口联调', steps: '真机连接测试', rejectWhen: '接口异常', protocols: [] }
  const taskWithOutcomes: SubtaskInfo = {
    id: 'j1-api', key: 'api', title: '联调', prompt: '', type: 'feature', difficulty: 2, acceptance: 'ok',
    dependsOn: [], status: 'passed', ladder: [astra], outcomes: [spec],
    attempts: [{
      n: 1, ref: astra, startedAt: 1, finishedAt: 2, result: 'passed', phase: 'integrated',
      baseRevision: 'b'.repeat(40), candidateRevision: sha, checkedRevision: sha,
      reviewers: [sonnet],
      reviews: [{
        ref: sonnet, pass: false, feedback: '', error: '沙盒断网无法实测',
        outcomes: [{ ...spec, revision: sha, delivery: 'api', status: 'unverified', evidence: '沙盒断网无法实测' }]
      }],
      manualApproval: {
        approvedAt: 3, revision: sha,
        pendingItems: [{ key: 'live_api', title: '外网接口联调', status: 'unverified', evidence: '沙盒断网无法实测' }]
      }
    }]
  }
  await render(<AcceptancePanel job={baseJob([taskWithOutcomes])}/>)
  const panel = $('[aria-label="分项验收"]')!
  expect(panel.querySelector('.wb-verdict')!.getAttribute('data-verdict')).toBe('passed')
  expect(panel.querySelector('.wb-verdict')!.textContent).toBe('已人工放行 · 待合入后实机核对')
  expect(panel.querySelector('.wb-manual-checks')!.textContent).toContain('待你合入后实机核对（1 项）')
  expect(panel.querySelector('.wb-manual-checks')!.textContent).toContain('人工放行')
  expect(panel.querySelector('.wb-outcomes')!.textContent).toContain('待验证')
  expect(panel.querySelector('.wb-outcomes')!.textContent).toContain('沙盒断网无法实测')

  // Also works when a task had no outcomes specs and was blocked by blockedByEnvironment.
  const envOnlyTask: SubtaskInfo = {
    id: 'j1-env', key: 'env', title: '环境受限任务', prompt: '', type: 'feature', difficulty: 2, acceptance: '真机弹窗验证',
    dependsOn: [], status: 'passed', ladder: [astra],
    attempts: [{
      n: 1, ref: astra, startedAt: 1, finishedAt: 2, result: 'passed', phase: 'integrated',
      baseRevision: 'b'.repeat(40), candidateRevision: sha, checkedRevision: sha,
      reviewers: [sonnet],
      reviews: [{ ref: sonnet, pass: false, blockedByEnvironment: true, feedback: '', error: '无图形桌面环境' }],
      manualApproval: {
        approvedAt: 3, revision: sha,
        pendingItems: [{ key: 'env-1', title: '真机弹窗验证', status: 'unverified', evidence: '无图形桌面环境' }]
      }
    }]
  }
  await render(<AcceptancePanel job={baseJob([envOnlyTask])}/>)
  const envPanel = $('[aria-label="分项验收"]')!
  expect(envPanel.querySelector('.wb-verdict')!.textContent).toBe('已人工放行 · 待合入后实机核对')
  expect(envPanel.querySelector('.wb-manual-checks')!.textContent).toContain('待你合入后实机核对（1 项）')
  expect(envPanel.querySelector('.wb-manual-checks')!.textContent).toContain('真机弹窗验证')
  expect(envPanel.querySelector('.wb-manual-checks')!.textContent).toContain('无图形桌面环境')
})

it('renders host-only pass verdict and no-checkCommand reminder cleanly when reviewMode is off', async () => {
  const autoSpec = { key: 'unit', title: '逻辑单测通过', steps: '运行单测', rejectWhen: '断言失败', protocols: [] }
  const manualSpec = { key: 'ui_eye', title: '桌面视觉核对', steps: '打开窗口检查', rejectWhen: '样式错位', protocols: [], verifyBy: 'manual' as const }
  const checkedTask: SubtaskInfo = {
    id: 'j1-c', key: 'c', title: '宿主检查通过项', prompt: '', type: 'feature', difficulty: 4, acceptance: '通过',
    dependsOn: [], status: 'passed', ladder: [astra], outcomes: [autoSpec, manualSpec],
    attempts: [{
      n: 1, ref: astra, startedAt: 1, finishedAt: 2, result: 'passed', phase: 'integrated',
      baseRevision: 'b'.repeat(40), candidateRevision: sha, checkCommand: 'npm.cmd run test:unit', checkedRevision: sha
    }]
  }
  const checkedJob = baseJob([checkedTask], { reviewMode: 'off' })
  await render(<><JobView job={checkedJob} models={null} strategies={[]} onInspectTask={vi.fn()}/><AcceptancePanel job={checkedJob}/></>)

  expect($('.review-off-notice')).toBeNull()
  expect($<HTMLButtonElement>('[data-merge-action]')!.disabled).toBe(false)
  expect($('.manual-check-summary')!.textContent).toContain('桌面视觉核对')
  const panel = $('[aria-label="分项验收"]')!
  expect(panel.querySelector('.wb-verdict')!.getAttribute('data-verdict')).toBe('passed')
  expect(panel.querySelector('.wb-verdict')!.textContent).toBe('仅宿主检查通过 · 未启用子任务 AI 验收')
  expect(panel.textContent).not.toContain('整批暂不可合并')

  const noCheckTask: SubtaskInfo = {
    ...checkedTask, id: 'j1-nc', key: 'nc', title: '无检查命令项',
    attempts: [{
      n: 1, ref: astra, startedAt: 1, finishedAt: 2, result: 'passed', phase: 'integrated',
      baseRevision: 'b'.repeat(40), candidateRevision: sha, checkCommand: ''
    }]
  }
  const noCheckJob = baseJob([noCheckTask], { reviewMode: 'off' })
  await render(<><JobView job={noCheckJob} models={null} strategies={[]} onInspectTask={vi.fn()}/><AcceptancePanel job={noCheckJob}/></>)

  const notice = $('.review-off-notice')!
  expect(notice).not.toBeNull()
  expect(notice.textContent).toContain('当前未启用子任务 AI 验收，且本项目未配置快速检查命令')
  expect($<HTMLButtonElement>('[data-merge-action]')!.disabled).toBe(false)
  const noCheckPanel = $('[aria-label="分项验收"]')!
  expect(noCheckPanel.querySelector('.wb-verdict')!.getAttribute('data-verdict')).toBe('passed')
  expect(noCheckPanel.querySelector('.wb-verdict')!.textContent).toBe('未启用子任务 AI 验收 · 待合并前核对')
})

it('shows all four reviewMode options in SettingsDialog with off selected by default and saves changes', async () => {
  const onSave = vi.fn(async () => {})
  const baseSettings: Settings = {
    activeStrategyId: 'balanced', maxParallel: 3, reviewMode: 'off', finalReview: true, repos: {}
  }
  await render(<SettingsDialog
    settings={baseSettings} strategies={[]} models={null} connections={[]} jobs={[]}
    onConnections={vi.fn(async () => {})} repo="" onSave={onSave} onStrategies={vi.fn()}
    initialSection="review" onClose={vi.fn()}
  />)

  const radios = $$('input[name="reviewMode"]') as HTMLInputElement[]
  expect(radios.map(r => r.value)).toEqual(['off', 'single', 'cross', 'dual'])
  expect(radios.find(r => r.value === 'off')!.checked).toBe(true)

  await click(radios.find(r => r.value === 'cross')!)
  expect(radios.find(r => r.value === 'cross')!.checked).toBe(true)
  const saveBtn = $$('button').find(b => b.textContent?.includes('保存'))!
  await click(saveBtn)
  expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ reviewMode: 'cross' }))
})

it('adds, edits and deletes a prompt template using the existing settings save workflow', async () => {
  const save = vi.fn().mockResolvedValue(undefined)
  const settings = { activeStrategyId: 'balanced', maxParallel: 2, repos: {} } as Settings
  const page = (s: Settings) => <SettingsDialog settings={s} strategies={[]} models={null} connections={[]} jobs={[]}
    repo="" onConnections={vi.fn()} onSave={save} onStrategies={vi.fn()} initialSection="templates" onClose={vi.fn()}/>
  await render(page(settings))
  const named = (s: string) => $$('button').find(el => el.textContent?.trim() === s)!
  await click(named('新增模板'))
  const fields = [...host.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('.template-settings input,.template-settings textarea')]
  const change = (el: HTMLInputElement | HTMLTextAreaElement, value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')!.set!.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await change(fields[0], 'review')
  await change(fields[1], '审查')
  await change(fields[2], '先读改动\n再总结')
  await click(named('保存'))
  expect(save.mock.calls[0][0].promptTemplates).toEqual([{ id: expect.any(String), trigger: 'review', title: '审查', content: '先读改动\n再总结' }])
  await render(page(save.mock.calls[0][0]))
  await click(named('删除模板'))
  await click(named('保存'))
  expect(save.mock.calls[1][0].promptTemplates).toEqual([])
})

it('strips ANSI codes and keeps manual verification cards free of raw test stdout when reviewMode is off', async () => {
  const manualSpec = { key: 'desktop_eye', title: '桌面视觉核对', steps: '打开设置核对图表', rejectWhen: '显示错位', protocols: [], verifyBy: 'manual' as const }
  const autoSpec = { key: 'unit', title: '单测通过', steps: '运行单测', rejectWhen: '断言失败', protocols: [] }
  const noisyCheckNote = '候选 ' + sha + ' 的宿主检查 `npm.cmd run test:unit` 已通过。\n\x1b[33m4000\x1b[2mms\x1b[22m\x1b[39m verbose vitest tail'
  const task: SubtaskInfo = {
    id: 'j1-ansi', key: 'ansi', title: '图表改造', prompt: '', type: 'feature', difficulty: 2, acceptance: '正常',
    dependsOn: [], status: 'passed', ladder: [astra], outcomes: [autoSpec, manualSpec],
    attempts: [{
      n: 1, ref: astra, startedAt: 1, finishedAt: 2, result: 'passed', phase: 'integrated',
      baseRevision: 'b'.repeat(40), candidateRevision: sha, checkCommand: 'npm.cmd run test:unit',
      checkedRevision: sha, checkNote: noisyCheckNote
    }]
  }
  await render(<AcceptancePanel job={baseJob([task], { reviewMode: 'off' })}/>)
  const panel = $('[aria-label="分项验收"]')!
  expect(panel.textContent).not.toContain('\x1b[')
  const manualBox = panel.querySelector('.wb-manual-checks')!
  expect(manualBox.textContent).toContain('桌面视觉核对')
  expect(manualBox.textContent).toContain('宿主检查已通过，本项需合入后实机核对')
  expect(manualBox.textContent).not.toContain('verbose vitest tail')
})

it('renders structured merge-check failure diagnostics and invokes onFixMergeCheck', async () => {
  const onFixMergeCheck = vi.fn()
  const task: SubtaskInfo = {
    id: 'j1-done', key: 'done', title: '改造', prompt: '', type: 'feature', difficulty: 2, acceptance: '通过',
    dependsOn: [], status: 'passed', ladder: [astra],
    attempts: [{ n: 1, ref: astra, startedAt: 1, finishedAt: 2, result: 'passed', phase: 'integrated', candidateRevision: sha, checkedRevision: sha }]
  }
  const failedJob = baseJob([task], {
    reviewMode: 'off',
    finalCheck: {
      revision: sha,
      targetHead: 'b'.repeat(40),
      command: 'npm.cmd test',
      linkDeps: true,
      status: 'failed',
      durationMs: 276_630,
      failedFiles: ['src/main/reasoningWorkflow.integration.test.tsx'],
      firstError: 'TypeError: window.baton.getArcAgi2 is not a function',
      testCounts: 'Test Files 1 failed | 146 passed (147) · Tests 8 failed | 1331 passed (1339)',
      detail: '合并前全量检查未通过（耗时 4 分 37 秒），已保留候选。\n\x1b[31mFAIL\x1b[39m src/main/reasoningWorkflow.integration.test.tsx'
    }
  })
  await render(<JobView job={failedJob} models={null} strategies={[]} onInspectTask={vi.fn()} onFixMergeCheck={onFixMergeCheck}/>)

  const blocked = $('[aria-label="合并受阻"]')!
  expect(blocked).not.toBeNull()
  expect(blocked.textContent).toContain('合并前检查未通过')
  expect(blocked.textContent).toContain('src/main/reasoningWorkflow.integration.test.tsx')
  expect(blocked.textContent).toContain('首个报错：TypeError: window.baton.getArcAgi2 is not a function')
  expect(blocked.textContent).not.toContain('\x1b[')

  const fixBtn = $$('.merge-actions button').find(b => b.textContent?.includes('让 AI 修复'))!
  expect(fixBtn).toBeTruthy()
  await click(fixBtn)
  expect(onFixMergeCheck).toHaveBeenCalledTimes(1)
  expect(onFixMergeCheck.mock.calls[0][0].id).toBe('j1')
})

it('lets the user pick finalCheckMode in SettingsDialog and trigger on-demand full-check merge from JobView menu', async () => {
  const onSave = vi.fn(async () => {})
  const baseSettings: Settings = {
    activeStrategyId: 'balanced', maxParallel: 3, reviewMode: 'off', finalReview: true,
    repos: { 'C:/work/baton': { checkCommand: 'npm.cmd run typecheck', finalCheckCommand: 'npm.cmd test', linkNodeModules: true } }
  }
  await render(<SettingsDialog
    settings={baseSettings} strategies={[]} models={null} connections={[]} jobs={[]}
    onConnections={vi.fn(async () => {})} repo="C:/work/baton" onSave={onSave} onStrategies={vi.fn()}
    initialSection="project" onClose={vi.fn()}
  />)

  const radios = $$('input[name="finalCheckMode"]') as HTMLInputElement[]
  expect(radios.map(r => r.value)).toEqual(['related', 'full', 'off'])
  expect(radios.find(r => r.value === 'related')!.checked).toBe(true)

  await click(radios.find(r => r.value === 'full')!)
  await click($$('button').find(b => b.textContent?.includes('保存'))!)
  expect(onSave).toHaveBeenCalledWith(expect.objectContaining({
    repos: expect.objectContaining({
      'C:/work/baton': expect.objectContaining({ finalCheckMode: 'full' })
    })
  }))

  const task: SubtaskInfo = {
    id: 'j2-done', key: 'done', title: '完成', prompt: '', type: 'feature', difficulty: 2, acceptance: '通过',
    dependsOn: [], status: 'passed', ladder: [astra],
    attempts: [{ n: 1, ref: astra, startedAt: 1, finishedAt: 2, result: 'passed', phase: 'integrated', candidateRevision: sha, checkedRevision: sha }]
  }
  const job = baseJob([task], { id: 'j2', reviewMode: 'off' })
  await render(<JobView job={job} models={null} strategies={[]} onInspectTask={vi.fn()}/>)
  const menuBtn = $<HTMLButtonElement>('.turn-more')!
  await click(menuBtn)
  const fullMergeItem = $$('[role="menuitem"]').find(el => el.textContent?.includes('全量检查后合并'))!
  expect(fullMergeItem).toBeTruthy()
  await click(fullMergeItem)
  expect(api.merge).toHaveBeenCalledWith('j2', { forceFullCheck: true })
})

it('shows persisted merge-check failure, AI fix button, and full-check merge menu in ManualChatReply', async () => {
  const onFixMergeCheck = vi.fn()
  const chatJob: JobInfo = {
    id: 'j3', title: '聊天修复', prompt: '修一下', mode: 'manual', manual: astra, manualChat: true,
    status: 'review', repoPath: 'C:/work/baton', createdAt: 1, branch: 'baton/j3',
    baseBranch: 'main', worktreePath: 'C:/wt/j3',
    changedFiles: [{ path: 'src/a.ts', status: 'M', additions: 5, deletions: 1 }],
    chatWorkspace: { id: 'ws1', base: 'b'.repeat(40), start: sha, turnFiles: [{ path: 'src/a.ts', status: 'M', additions: 5, deletions: 1 }] },
    finalCheck: {
      revision: sha, targetHead: 'b'.repeat(40), command: 'npm.cmd test', linkDeps: true,
      status: 'failed', failedFiles: ['src/a.test.ts'], firstError: 'AssertionError: expected 1 to be 2',
      detail: '合并前相关检查未通过，已保留候选。\nFAIL src/a.test.ts'
    },
    subtasks: [{
      id: 'j3-chat', key: 'chat', title: '聊天', prompt: '', type: 'feature', difficulty: 1, acceptance: '',
      dependsOn: [], status: 'passed', ladder: [astra],
      attempts: [{ n: 1, ref: astra, startedAt: 1, finishedAt: 2, result: 'passed', phase: 'integrated', candidateRevision: sha }]
    }]
  }
  await render(<ManualChatReply job={chatJob} onFixMergeCheck={onFixMergeCheck} onChanges={vi.fn()}/>)
  const blocked = $('[aria-label="合并受阻"]')!
  expect(blocked).not.toBeNull()
  expect(blocked.textContent).toContain('src/a.test.ts')
  expect(blocked.textContent).toContain('首个报错：AssertionError: expected 1 to be 2')

  const fixBtn = $$('button').find(b => b.textContent?.includes('让 AI 修复'))!
  expect(fixBtn).toBeTruthy()
  await click(fixBtn)
  expect(onFixMergeCheck).toHaveBeenCalledTimes(1)

  await click($<HTMLButtonElement>('.turn-more')!)
  const fullMerge = $$('[role="menuitem"]').find(el => el.textContent?.includes('全量检查后合并'))!
  expect(fullMerge).toBeTruthy()
  await click(fullMerge)
  expect(api.merge).toHaveBeenCalledWith('j3', { forceFullCheck: true })
})


it('shows the candidate and review progress without exposing merge controls until review completes', async () => {
  const task: SubtaskInfo = { id: 'j1-preview', key: 'preview', title: '候选', prompt: '', type: 'feature',
    difficulty: 2, acceptance: '通过', dependsOn: [], status: 'passed', ladder: [astra],
    attempts: [{ n: 1, ref: astra, startedAt: 1, candidateRevision: sha, checkedRevision: sha, phase: 'integrated', result: 'passed' }] }
  const onShowChanges = vi.fn()
  const page = (job: JobInfo) => <JobView job={job} models={null} strategies={[]} onInspectTask={vi.fn()} onShowChanges={onShowChanges}/>
  await render(page(baseJob([task], { status: 'running', finalReviewRunning: true })))
  expect(host.textContent).toContain('终审进行中')
  expect(host.textContent).toContain('宿主检查已通过 1/1 项')
  expect(host.textContent).toContain('src/a.ts')
  expect($('[data-merge-action]')).toBeNull()
  expect(api.getDiff).toHaveBeenCalledExactlyOnceWith('j1')
  await click($('.changed-files-open'))
  expect(onShowChanges).toHaveBeenCalledOnce()
  await render(page(baseJob([task], { status: 'review', finalReview: { ref: astra, verdict: 'pass', summary: '完成', issues: [] } })))
  expect(host.textContent).not.toContain('终审进行中')
  expect($('[data-merge-action]')).not.toBeNull()
  expect(api.getDiff).toHaveBeenCalledOnce()
})

it('lets the user turn a strict SOUL provider filter off and back on', async () => {
  const onSave=vi.fn(async()=>{})
  await render(<SettingsDialog settings={{activeStrategyId:'provider-first', providerOnly:true,preferredProvider:'alpha',maxParallel:2,repos:{}}}
    strategies={[]} models={null} connections={[]} jobs={[]} onConnections={vi.fn()} repo=""
    onSave={onSave} onStrategies={vi.fn()} initialSection="strategy" onClose={vi.fn()}/>)
  const toggle=$<HTMLInputElement>('.soul-panel input[aria-label="仅使用指定供应商"]')!
  const provider=()=>$<HTMLSelectElement>('[aria-label="指定供应商"]')
  expect(toggle.checked).toBe(true)
  expect(provider()?.value).toBe('alpha')
  await click(toggle)
  expect(provider()).toBeNull()
  expect(toggle.disabled).toBe(false)
  await click(toggle)
  expect(provider()?.value).toBe('alpha')
  await click(toggle)
  await click($$('button').find(b=>b.textContent?.includes('保存'))!)
  expect(onSave).toHaveBeenCalledWith(expect.objectContaining({providerOnly:false}))
})
