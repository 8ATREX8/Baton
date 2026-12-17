import type { PlannedSubtask } from '../../shared/types'
import type { TurnLatency } from '../../shared/turnLatency'
import { projectLockKey } from '../core/projectMerge'
import { projectPathsOverlap, readWritePaths } from '../core/writePaths'

type Task = Pick<PlannedSubtask, 'key' | 'type' | 'dependsOn' | 'writePaths' | 'outcomes'>
type Pair = [number, number]

function intersects(a: string[], b: string[]) {
  return a.some(left => b.some(right => projectPathsOverlap(left, right)))
}

/** Reports on the saved plan, never authorizes a path or alters dependencies. */
export function auditDispatchPlan(tasks: readonly Task[]) {
  const byKey = new Map(tasks.map((task, index) => [task.key, index]))
  if (byKey.size !== tasks.length) return
  const ancestors = new Map<number, Set<number>>()
  const depths = new Map<number, number>()
  const visiting = new Set<number>()
  function visit(index: number): boolean {
    if (ancestors.has(index)) return true
    if (visiting.has(index)) return false
    visiting.add(index)
    const upstream = new Set<number>()
    let depth = 1
    for (const key of tasks[index].dependsOn) {
      const parent = byKey.get(key)
      if (parent === undefined || !visit(parent)) return false
      upstream.add(parent)
      for (const ancestor of ancestors.get(parent) ?? []) upstream.add(ancestor)
      depth = Math.max(depth, 1 + (depths.get(parent) ?? 0))
    }
    visiting.delete(index)
    ancestors.set(index, upstream)
    depths.set(index, depth)
    return true
  }
  if (!tasks.every((_, index) => visit(index))) return

  const scopes = tasks.map(task => task.type === 'inspect' ? [] : (readWritePaths(task.writePaths) ?? []).map(projectLockKey))
  const shared = tasks.map(task => [...new Set(task.outcomes?.flatMap(outcome => outcome.sharedPaths ?? []) ?? [])].map(projectLockKey))
  const missingScope: number[] = [], broadScope: number[] = []
  const pathConflicts: Pair[] = [], sharedContracts: Pair[] = []
  for (const [i, task] of tasks.entries()) {
    if (task.type !== 'inspect' && !scopes[i].length) missingScope.push(i + 1)
    if (scopes[i].includes('.')) broadScope.push(i + 1)
    for (let j = i + 1; j < tasks.length; j++) {
      if (ancestors.get(i)?.has(j) || ancestors.get(j)?.has(i)) continue
      if (intersects(scopes[i], scopes[j])) pathConflicts.push([i + 1, j + 1])
      if (intersects(shared[i], shared[j]) || intersects(scopes[i], shared[j]) ||
          intersects(scopes[j], shared[i])) sharedContracts.push([i + 1, j + 1])
    }
  }
  return { longestChain: Math.max(0, ...depths.values()), missingScope, broadScope, pathConflicts, sharedContracts }
}

export function formatDispatchPlanAudit(tasks: readonly Task[]): string[] {
  if (!tasks.length) return []
  const heading = '派单体检 · 当前保存的计划（只读，不改变调度）'
  try {
    const audit = auditDispatchPlan(tasks)
    if (audit) {
      const taskNumbers = (numbers: number[]) => numbers.map(n => '#' + n).join('、') || '无'
      const pairs = (rows: Pair[]) => rows.map(([a, b]) => '#' + a + ' / #' + b).join('、') || '无'
      return [heading,
        '子任务 ' + tasks.length + ' 项 · 最长声明依赖链 ' + audit.longestChain + ' 项（不是耗时）',
        '写入范围未声明或为空：' + taskNumbers(audit.missingScope),
        '声明写入范围覆盖全项目：' + taskNumbers(audit.broadScope),
        '无前后依赖但声明写入范围重叠：' + pairs(audit.pathConflicts),
        '无前后依赖但涉及共同验收路径（仅提示，非冲突结论）：' + pairs(audit.sharedContracts),
        '未发现重叠不代表可以并行；未声明的路径和契约无法由本报告确认。']
    }
  } catch { /* Old snapshots may predate validation; keep the rest of their report available. */ }
  return [heading, '计划数据不完整，无法分析依赖和写入范围。']
}

const waitLabels = {
  'dependency-wait': '前置依赖',
  'slot-wait': '派单槽位',
  reassess: '调查后重估'
} as const
type WaitPhase = keyof typeof waitLabels

export class DispatchWaitAudit {
  private totals = new Map<WaitPhase, { ms: number; count: number; interrupted: number }>()
  constructor(private seen: Set<string>) {}

  /** Only called with spans already validated by the report formatter. */
  add(timing: TurnLatency) {
    const { phase, id } = timing
    if (phase !== 'dependency-wait' && phase !== 'slot-wait' && phase !== 'reassess') return
    if (this.seen.has(id)) return
    this.seen.add(id)
    const row = this.totals.get(phase) ?? { ms: 0, count: 0, interrupted: 0 }
    row.ms += timing.elapsedMs
    row.count++
    if (timing.outcome !== 'settled') row.interrupted++
    this.totals.set(phase, row)
  }

  format(index: number): string {
    const parts = Object.entries(waitLabels).flatMap(([key, label]) => {
      const row = this.totals.get(key as WaitPhase)
      return row ? [label + ' ' + row.ms + ' ms / ' + row.count + ' 段' +
        (row.interrupted ? '（' + row.interrupted + ' 段失败或中止）' : '')] : []
    })
    return '#' + index + ' · ' + (parts.join('；') || '未记录已结束的等待或重估')
  }
}
