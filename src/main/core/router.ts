import { modelRef } from '../../shared/dispatchSoul'
// Routing: strategies, band selection, plan validation, JSON schemas.
import { defaultModels } from '../../shared/modelReasoning'
import { readOutcomeSpecs } from '../../shared/acceptance'
import { readProjectPaths, readWritePaths } from './writePaths'
import { INSPECT_TOOLS } from '../../shared/types'
import { bandFor } from '../../shared/dispatchPresets'
export { bandFor }
export { BANDS, BAND_NAMES, validateStrategy } from '../../shared/strategyRules'
import { capabilities, type Capability } from '../../shared/capabilities'
import type { AgentId, Band, ConnectionLevel, Difficulty, ModelOption, ModelRef, Plan, PlannedSubtask, ReviewMode, Strategy, TaskType } from '../../shared/types'

export function connectionStrategies(options: Record<AgentId, ModelOption[]>): Strategy[] {
  const levels: ConnectionLevel[] = ['low', 'lowerMid', 'mid', 'upperMid', 'high']
  const entries = Object.entries(options).flatMap(([agent, models]) => {
    if (!models.length) return []
    const byLevel = new Map<ConnectionLevel, ModelRef>()
    for (const m of defaultModels(models)) {
      const level = m.level ?? (m.tier === 'cheap' ? 'low' : m.tier === 'strong' ? 'high' : 'mid')
      if (!byLevel.has(level)) byLevel.set(level, { agent, model: m.id })
    }
    const ranked = levels.map(level => byLevel.get(level))
    const highest = byLevel.get('single') ?? ranked.findLast(ref => !!ref)!
    const pick = (level: ConnectionLevel) => ranked.slice(levels.indexOf(level)).find(ref => !!ref) ?? highest
    const ladder = (...sequence: ConnectionLevel[]) => [...new Set(sequence.map(pick))]
    return [{
      agent, name: models[0].connectionName ?? agent, provider: models[0].provider ?? agent,
      planner: highest, reviewer: pick('mid'),
      ladders: {
        easy: ladder('low', 'lowerMid', 'mid', 'high'), medium: ladder('mid', 'upperMid', 'high'),
        hard: ladder('upperMid', 'high'), design: ladder('high')
      }
    }]
  })
  return entries.map(({ agent, name, provider, planner, reviewer, ladders }) => ({
    id: 'connection-' + agent, name: '按档派单 · ' + name, description: '按此连接已启用的模型档位规划和执行。',
    familyEfforts:true, planner, reviewer, ladders, reviewers: [reviewer, ...entries.filter(e => e.provider !== provider).map(e => e.reviewer)]
  }))
}

export function routeLadder(type: TaskType, difficulty: Difficulty, strategy: Strategy): ModelRef[] {
  return strategy.ladders[bandFor(type, difficulty)].map(ref => ({ ...ref }))
}

export function reviewersFor(executor: ModelRef, band: Band, strategy: Strategy, mode: ReviewMode,
  provider: (id: AgentId) => string = id => id, usable: (ref: ModelRef) => boolean = () => true): ModelRef[] {
  if (mode === 'off') return []
  const alternate = strategy.altReviewers ?? {}
  const pool = strategy.reviewers ?? Object.values(alternate)
  const first = alternate[executor.agent]
  const candidates = (mode === 'cross' && first && !strategy.reviewers ? [first, ...pool] : pool).concat(strategy.reviewer).filter(usable)
  if (mode === 'single' || band === 'easy' || band === 'medium') {
    const match = usable(strategy.reviewer) ? strategy.reviewer : candidates[0]
    return match ? [{ ...match }] : []
  }
  if (mode === 'cross') {
    const match = candidates.find(r => provider(r.agent) !== provider(executor.agent)) ?? candidates[0]
    return match ? [{ ...match }] : []
  }
  const selected: ModelRef[] = []
  for (const r of candidates) {
    if (selected.every(other => provider(other.agent) !== provider(r.agent))) selected.push({ ...r })
    if (selected.length === 2) break
  }
  return selected
}

const taskTypes: TaskType[] = ['simple_edit', 'docs', 'feature', 'test', 'refactor', 'debug', 'design', 'inspect']
const difficulties: Difficulty[] = [1, 2, 3, 4, 5]

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requiredText(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(field + '必须是非空字符串')
  return value.trim()
}

function optionalTextList(value: unknown, field: string) {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw new Error(field + ' 必须是字符串数组')
  return [...new Set(Array.from(value, text => requiredText(text, field)))]
}

export function directAnswer(raw: unknown): string | undefined {
  if (isRecord(raw) && Array.isArray(raw.subtasks) && raw.subtasks.length === 0 && typeof raw.summary === 'string') {
    return raw.summary.trim() || undefined
  }
}

/** Validate an actionable plan after ruling out a direct conversational answer. */
export function validatePlan(raw: unknown): Plan {
  if (!isRecord(raw) || typeof raw.summary !== 'string') throw new Error('计划必须包含字符串摘要')
  if (!Array.isArray(raw.subtasks) || raw.subtasks.length < 1 || raw.subtasks.length > 8) {
    throw new Error('计划必须包含 1 至 8 个子任务')
  }

  const tasks = new Map<string, PlannedSubtask>()
  for (const item of raw.subtasks) {
    if (!isRecord(item)) throw new Error('子任务必须是对象')
    const key = requiredText(item.key, '子任务标识')
    if (!/^[a-z0-9_-]{1,32}$/.test(key)) throw new Error('子任务标识无效：' + key)
    if (tasks.has(key)) throw new Error('子任务标识重复：' + key)
    const typeName = requiredText(item.type, '子任务类型')
    const type = taskTypes.find(name => name === typeName)
    if (!type) throw new Error('未知的子任务类型：' + typeName)
    const difficulty = difficulties.find(level => level === item.difficulty)
    if (!difficulty) throw new Error('子任务 ' + key + ' 的难度必须是 1 至 5 的整数')
    if (!Array.isArray(item.dependsOn)) throw new Error('子任务 ' + key + ' 的依赖必须是数组')
    const dependsOn = new Set(item.dependsOn.map(dep => requiredText(dep, '依赖标识')))
    const outcomes = item.outcomes === undefined ? undefined : readOutcomeSpecs(item.outcomes)
    const writePaths = readWritePaths(item.writePaths)
    const mustDo = optionalTextList(item.mustDo, 'mustDo')
    const mustNotDo = optionalTextList(item.mustNotDo, 'mustNotDo')
    const contextPaths = readProjectPaths(item.contextPaths, 'contextPaths')
    const requiredTools = optionalTextList(item.requiredTools, 'requiredTools')?.map(tool => {
      if (type !== 'inspect') throw new Error('仅只读调查可声明 requiredTools')
      const match = INSPECT_TOOLS.find(known => known === tool)
      if (!match) throw new Error('未知的调查工具：' + tool)
      return match
    })
    if (outcomes && !outcomes.length && type !== 'inspect') throw new Error('代码交付至少需要一项用户可观察的验收结果')
    const picks = (value: unknown) => Array.isArray(value)
      ? value.flatMap(ref => modelRef(ref) ?? []).slice(0,2) : undefined
    const assignedModel = modelRef(item.assignedModel)
    tasks.set(key, {
      ...(assignedModel && {assignedModel}),
      ...(Array.isArray(item.fallbackModels) && {fallbackModels:picks(item.fallbackModels)}),
      ...(Array.isArray(item.reviewers) && {reviewers:picks(item.reviewers)}),
      ...(item.skipReview === true && {skipReview:true}),
      ...(typeof item.assignReason === 'string' && {assignReason:Array.from(item.assignReason.trim()).slice(0,30).join('')}),
      key, title: requiredText(item.title, '子任务标题'), prompt: requiredText(item.prompt, '子任务指令'),
      ...(outcomes && {outcomes}),
      ...(writePaths !== undefined && {writePaths}),
      ...(mustDo?.length && {mustDo}), ...(mustNotDo?.length && {mustNotDo}),
      ...(contextPaths?.length && {contextPaths}), ...(requiredTools?.length && {requiredTools}),
      ...(capabilities.includes(item.capability as Capability) ? { capability:item.capability as Capability } : {}),
      type, difficulty, acceptance: requiredText(item.acceptance, '验收条件'), dependsOn: [...dependsOn]
    })
  }

  const visiting = new Set<string>()
  const visited = new Set<string>()
  function visit(task: PlannedSubtask) {
    if (visited.has(task.key)) return
    if (visiting.has(task.key)) throw new Error('子任务存在循环依赖：' + task.key)
    visiting.add(task.key)
    for (const key of task.dependsOn) {
      if (key === task.key) throw new Error('子任务不能依赖自己：' + key)
      const dependency = tasks.get(key)
      if (!dependency) throw new Error('子任务 ' + task.key + ' 引用了不存在的依赖：' + key)
      visit(dependency)
    }
    visiting.delete(task.key)
    visited.add(task.key)
  }
  for (const task of tasks.values()) visit(task)
  return { summary: raw.summary.trim(), subtasks: [...tasks.values()] }
}

const assignmentSchema = {
  type:'object', additionalProperties:false, required:['agent','model'],
  properties:{agent:{type:'string'}, model:{type:'string'}}
}

export const PLAN_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['summary', 'subtasks'],
  properties: {
    summary: { type: 'string' },
    subtasks: {
      type: 'array', items: {
        type: 'object', additionalProperties: false,
        required: ['key', 'title', 'prompt', 'type', 'difficulty', 'acceptance', 'dependsOn', 'capability', 'outcomes'],
        properties: {
          key: { type: 'string' }, title: { type: 'string' }, prompt: { type: 'string' },
          type: { type: 'string', enum: taskTypes }, difficulty: { type: 'integer', enum: difficulties },
          capability: { type:'string', enum:[...capabilities, 'general'] },
          acceptance: { type: 'string' }, dependsOn: { type: 'array', items: { type: 'string' } },
          writePaths: { type:'array', items:{ type:'string' } },
          assignedModel: assignmentSchema,
          fallbackModels: {type:'array', items:assignmentSchema, maxItems:2},
          reviewers: {type:'array', items:assignmentSchema, maxItems:2},
          skipReview: {type:'boolean'}, assignReason: {type:'string', maxLength:30},
          mustDo: { type:'array', items:{ type:'string' } }, mustNotDo: { type:'array', items:{ type:'string' } },
          contextPaths: { type:'array', items:{ type:'string' } },
          requiredTools: { type:'array', items:{ type:'string', enum:[...INSPECT_TOOLS] } },
          outcomes: {type:'array',items:{
            type:'object', additionalProperties:false,
            required:['key','title','steps','rejectWhen','protocols','requiresHostCheck','sharedPaths'],
            properties:{
              key:{type:'string'}, title:{type:'string'}, steps:{type:'string'}, rejectWhen:{type:'string'}, protocols:{type:'array',items:{type:'string'}},
              requiresHostCheck:{type:'boolean'}, verifyBy:{type:'string',enum:['auto','manual']}, sharedPaths:{type:'array',items:{type:'string'}}
            }
          }}
        }
      }
    }
  }
}

/** Only an empty snapshot needs the planner to distinguish a new project from an edit to existing code. */
export const EMPTY_PROJECT_PLAN_SCHEMA = {
  ...PLAN_SCHEMA, required: [...PLAN_SCHEMA.required, 'requiresExistingFiles'],
  properties: { ...PLAN_SCHEMA.properties, requiresExistingFiles: { type: 'boolean' } }
}

// Keep the historical schema for persisted strategy runs and manual plans.
export const CAPTAIN_PLAN_SCHEMA = (() => {
  const schema = structuredClone(PLAN_SCHEMA)
  const step = schema.properties.subtasks.items
  step.required = step.required.filter(k => k !== 'capability')
  Reflect.deleteProperty(step.properties,'capability')
  return schema
})()

export const REVIEW_SCHEMA: object = {
  type: 'object', additionalProperties: false, required: ['pass', 'feedback', 'blockedByEnvironment'],
  properties: { pass: { type: 'boolean' }, feedback: { type: 'string' }, blockedByEnvironment:{type:'boolean'},
    followUps:{type:'array',items:{type:'string'}} }
}

const textField = { type: 'string' }
const textList = { type: 'array', items: textField }

function strictObject(properties: Record<string, object>) {
  return { type: 'object', additionalProperties: false, required: Object.keys(properties), properties }
}

export const OUTCOME_REVIEW_SCHEMA = strictObject({
  pass:{type:'boolean'},feedback:textField,blockedByEnvironment:{type:'boolean'},followUps:textList,
  outcomes:{type:'array',items:strictObject({key:textField, status:{type:'string',enum:['passed','rejected','unverified','host-pending']},
    evidence:textField, protocols:textList})}
})

export const OPINION_SCHEMA = strictObject({
  recommendation: textField, reasoning: textField, confidence: { type: 'integer', enum: difficulties }
})
export const SYNTHESIS_SCHEMA = strictObject({
  decision: textField, agreement: textField, dissent: textField, nextSteps: textList
})
export const FINAL_REVIEW_SCHEMA = strictObject({
  verdict: { type: 'string', enum: ['pass', 'concerns'] }, summary: textField, issues: textList
})
export const FINDINGS_SCHEMA = strictObject({ findings:textField, limitations:textField,
  evidence:{type:'array',items:strictObject({source:textField,observation:textField})} })
export const SCOPED_FINDINGS_SCHEMA = strictObject({...FINDINGS_SCHEMA.properties, outcomes:OUTCOME_REVIEW_SCHEMA.properties.outcomes})
export const REPORT_SCHEMA = strictObject({ answer: textField })
export const MEMORY_BRIEF_SCHEMA = strictObject({
  goal: textField,
  decisions: textList,
  constraints: textList,
  openQuestions: textList,
  keyFiles: textList
})
