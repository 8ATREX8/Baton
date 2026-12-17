import { expect, it } from 'vitest'
import { auditDispatchPlan, DispatchWaitAudit, formatDispatchPlanAudit } from './dispatchAudit'
import type { PlannedSubtask } from '../../shared/types'

const task = (key: string, dependsOn: string[] = [], writePaths?: string[],
  type: PlannedSubtask['type'] = 'feature', sharedPaths?: string[]): PlannedSubtask => ({
  key, dependsOn, writePaths, type, difficulty: 2, title: 'private title', prompt: 'private input',
  acceptance: 'private check',
  outcomes: sharedPaths && [{ key: 'check', title: '', steps: '', rejectWhen: '', protocols: [], sharedPaths }]
})

it('treats missing and empty write scopes as unknown only for writers; dot is explicit broad scope', () => {
  const tasks = [task('inspect', [], ['.'], 'inspect'), task('absent'), task('empty', [], []),
    task('wide', [], ['./']), task('fix', [], ['private-file/a.ts'])]
  expect(auditDispatchPlan(tasks)).toEqual({
    longestChain: 1, missingScope: [2, 3], broadScope: [4], pathConflicts: [[4, 5]], sharedContracts: []
  })
  expect(formatDispatchPlanAudit(tasks).join('\n')).not.toMatch(/private/)
})

it('reports transitive dependencies in any task order and excludes ordered pairs from conflict hints', () => {
  const tasks = [
    task('consumer', ['backend', 'frontend'], ['api']),
    task('frontend', ['spec'], ['src/front.ts'], 'feature', ['api/client.ts']),
    task('spec', [], ['api/client.ts']),
    task('backend', ['spec'], ['src/back.ts'], 'feature', ['api/client.ts']),
    task('other', [], ['api/client.ts']),
    task('adjacent', [], ['api-client/cache.ts'])
  ]
  expect(auditDispatchPlan(tasks)).toMatchObject({
    longestChain: 3, pathConflicts: [[1, 5], [3, 5]], sharedContracts: [[2, 4], [2, 5], [4, 5]]
  })
})

it('shares platform case and path separator semantics with dispatch reservations', () => {
  const tasks = [task('dir', [], ['Src\\main/.']), task('child', [], ['src/main/index.ts'])]
  expect(auditDispatchPlan(tasks)?.pathConflicts).toEqual(process.platform === 'win32' ? [[1, 2]] : [])
})

it('does not break reports for cycles, unknown dependencies or bad legacy paths', () => {
  for (const tasks of [[task('a',['b']), task('b',['a'])], [task('a',['missing'])],
    [task('a'), task('a')], [task('a',[],['../invalid'])]]) {
    expect(formatDispatchPlanAudit(tasks)).toContain('计划数据不完整，无法分析依赖和写入范围。')
  }
  expect(formatDispatchPlanAudit([])).toEqual([])
})

it('separately sums recorded waits, preserves interruptions, and ignores duplicated IDs and unrelated spans', () => {
  const seen = new Set<string>()
  const audit = new DispatchWaitAudit(seen)
  const dep = { id: 'a', startedAt: 1, elapsedMs: 20, phase: 'dependency-wait', outcome: 'settled' } as const
  audit.add(dep)
  audit.add(dep)
  audit.add({ ...dep, id: 'b', phase: 'slot-wait', elapsedMs: 7, outcome: 'cancelled' })
  audit.add({ ...dep, id: 'c', phase: 'reassess', elapsedMs: 0 })
  audit.add({ ...dep, id: 'd', phase: 'execute', elapsedMs: 900 })
  expect(audit.format(1)).toBe('#1 · 前置依赖 20 ms / 1 段；派单槽位 7 ms / 1 段（1 段失败或中止）；调查后重估 0 ms / 1 段')
  const next = new DispatchWaitAudit(seen)
  next.add(dep)
  expect(next.format(2)).toBe('#2 · 未记录已结束的等待或重估')
})
