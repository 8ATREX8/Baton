import { expect, it } from 'vitest'
import type { Band, ConnectionLevel, Difficulty, ModelOption, TaskType } from '../../shared/types'
import { MODEL_OPTIONS } from './agents'
import { strictResponseSchemaJson } from './agents/protocol'
import { DEFAULT_STRATEGY_ID, dispatchPresets, enabledProviders } from '../../shared/dispatchPresets'
import { bandFor, connectionStrategies, FINAL_REVIEW_SCHEMA, OPINION_SCHEMA, PLAN_SCHEMA, REVIEW_SCHEMA, reviewersFor, routeLadder, SYNTHESIS_SCHEMA, validatePlan } from './router'

const presets = dispatchPresets(MODEL_OPTIONS)

it.each<[TaskType, Difficulty, Band]>([
  ['docs', 1, 'easy'], ['debug', 2, 'easy'], ['feature', 3, 'medium'], ['test', 4, 'hard'],
  ['refactor', 5, 'hard'], ['design', 2, 'easy'], ['design', 3, 'design'], ['design', 5, 'design']
])('routes %s at difficulty %i to %s', (type, difficulty, band) => {
  expect(bandFor(type, difficulty)).toBe(band)
})

it('offers balanced, quality, supplier and economy policies with selectable models', () => {
  expect(presets.map(s => s.id)).toEqual([DEFAULT_STRATEGY_ID, 'quality', 'provider-first','economy'])
  for (const strategy of presets) {
    for (const ref of [strategy.planner, strategy.reviewer, ...strategy.reviewers!, ...Object.values(strategy.ladders).flat()]) {
      expect(MODEL_OPTIONS[ref.agent].map(option => option.id)).toContain(ref.model)
    }
  }
})

it.each(['claude', 'codex'] as const)('selects reviewers for every strategy, band and mode with %s executing', agent => {
  for (const strategy of presets) {
    for (const band of ['easy', 'medium', 'hard', 'design'] as const) {
      expect(reviewersFor({ agent, model: MODEL_OPTIONS[agent][0].id }, band, strategy, 'off')).toEqual([])
      for (const mode of ['single', 'cross', 'dual'] as const) {
        const refs = reviewersFor({ agent, model: MODEL_OPTIONS[agent][0].id }, band, strategy, mode)
        if (band === 'easy' || band === 'medium' || mode === 'single') expect(refs).toEqual([strategy.reviewer])
        else if (mode === 'cross') expect(refs).toEqual([strategy.reviewers!.find(r => r.agent !== agent)])
        else expect(new Set(refs.map(r => r.agent))).toEqual(new Set(['claude', 'codex']))
      }
    }
  }
})

it.each([OPINION_SCHEMA, SYNTHESIS_SCHEMA, FINAL_REVIEW_SCHEMA])('uses strict required fields for stage 3 structured output', schema => {
  expect(schema.additionalProperties).toBe(false)
  expect(schema.required).toEqual(Object.keys(schema.properties))
})

it('distinguishes the provider from the connection when choosing a second opinion', () => {
  const executor = {agent:'acme-local',model:'x'}
  const related = {agent:'acme-api',model:'y'}
  const independent = {agent:'cloud-b',model:'z'}
  const strategy = {...presets[0], reviewer:related, reviewers:[related, independent]}
  const provider = (id:string) => id.startsWith('acme') ? 'acme' : 'other'
  expect(reviewersFor(executor,'hard',strategy,'cross',provider)).toEqual([independent])
  expect(reviewersFor(executor,'hard',strategy,'dual',provider,r=>r!==independent)).toEqual([related])
  expect(reviewersFor(executor,'hard',{...strategy,reviewers:[]},'dual',provider)).toEqual([related])
})

it('uses the chosen level scale for automatic routing, including sparse levels and a single mid-tier model', () => {
  function options(...levels:ConnectionLevel[]): ModelOption[] {
    return levels.map((level,i) => ({id:level+i,label:level,tier:'mid',level,provider:'a',connectionName:'示例'}))
  }
  const [full, three, sparse, single] = connectionStrategies({
    five:options('low','lowerMid','mid','upperMid','high','mid'), three:options('low','mid','high'),
    sparse:options('low','upperMid'), single:options('single'), empty:[]
  })
  const ids=(rs:typeof full.ladders.easy) => rs.map(r=>r.model)
  expect(ids(full.ladders.easy)).toEqual(['low0','lowerMid1','mid2','high4'])
  expect(ids(full.ladders.medium)).toEqual(['mid2','upperMid3','high4'])
  expect(ids(full.ladders.hard)).toEqual(['upperMid3','high4'])
  expect(ids(full.ladders.design)).toEqual(['high4'])
  expect([full.planner.model,full.reviewer.model]).toEqual(['high4','mid2'])
  expect(ids(three.ladders.easy)).toEqual(['low0','mid1','high2'])
  expect(ids(three.ladders.hard)).toEqual(['high2'])
  expect(ids(sparse.ladders.easy)).toEqual(['low0','upperMid1'])
  expect(ids(sparse.ladders.design)).toEqual(['upperMid1'])
  expect(Object.values(single.ladders).every(l => l.length === 1 && l[0].model === 'single0')).toBe(true)
  expect(connectionStrategies({empty:[]})).toEqual([])
})

it('returns independent copies of the selected ladder and its model references', () => {
  const strategy = presets[0]
  const ladder = routeLadder('simple_edit', 2, strategy)
  expect(ladder).toEqual(strategy.ladders.easy)
  expect(ladder).not.toBe(strategy.ladders.easy)
  expect(ladder[0]).not.toBe(strategy.ladders.easy[0])
})

it('selects from a fixed availability snapshot and returns independent reviewer references', () => {
  const first = { agent: 'alpha-cli', model: 'a' }, same = { agent: 'alpha-api', model: 'b' }
  const other = { agent: 'beta', model: 'c' }
  const strategy = { ...presets[0], reviewer: first, reviewers: [first, same, other] }
  const provider = (id: string) => id.startsWith('alpha') ? 'alpha' : 'beta'
  for (const mode of ['single', 'cross', 'dual'] as const) {
    const select = () => reviewersFor(first, 'design', strategy, mode, provider)
    const expected = mode === 'single' ? [first] : mode === 'cross' ? [other] : [first, other]
    const result = select()
    expect(result).toEqual(expected)
    result[0].model = 'edited'
    expect(select()).toEqual(expected)
    expect([first.model, other.model]).toEqual(['a', 'c'])
  }
  expect(reviewersFor(first, 'hard', strategy, 'dual', provider, r => r.agent !== 'beta')).toEqual([first])
  expect(reviewersFor(first, 'hard', strategy, 'dual', provider, () => false)).toEqual([])
})

it('normalizes 1/3/5 tiers across unknown providers and applies the preference only after matching capability', () => {
  const options = (provider:string, levels:ConnectionLevel[], tier:ModelOption['tier']='mid'):ModelOption[] =>
    levels.map(level => ({id:provider + '/' + level, label:'同一显示名', tier, level, provider}))
  const catalog = { north:options('vendor-n',['low','lowerMid','mid','upperMid','high']), west:options('vendor-w',['mid','high']),
    westCli:options('vendor-w',['single']), empty:[] }
  const [balanced,quality,priority] = dispatchPresets(catalog,'vendor-w')
  expect(enabledProviders(catalog)).toEqual(['vendor-n','vendor-w'])
  expect(priority.planner).toEqual({agent:'west',model:'vendor-w/high'})
  expect(priority.reviewer.model).toBe('vendor-w/mid')
  expect(priority.ladders.easy[0].model).toBe('vendor-n/low')
  expect(priority.ladders.medium[0].model).toBe('vendor-w/mid')
  expect(priority.ladders.hard[0].model).toBe('vendor-n/upperMid')
  expect(priority.ladders.design.map(r=>r.model)).toEqual(['vendor-w/high','vendor-n/high'])
  expect(balanced.ladders.easy[0].model).toBe('vendor-n/low')
  expect(quality.ladders.easy[0].model).toBe('vendor-n/mid')
  expect(quality.reviewer.model).toBe('vendor-n/high')
  const missing = dispatchPresets(catalog,'unknown')[2]
  expect(missing.ladders).toEqual(balanced.ladders)
  expect(dispatchPresets({empty:[]})).toEqual([])
  const [single] = dispatchPresets({local:options('local',['single'])})
  expect(Object.values(single.ladders).every(l => l.length === 1 && l[0].model === 'local/single')).toBe(true)
  const normal=options('a',['single']), fallback=options('b',['single'],'strong')
  expect(dispatchPresets({normal,fallback})[0].planner.model).toBe('b/single')
})

it('matches cross-reviewers by tier across connections and can retry another high model from a single provider', () => {
  const model=(id:string, provider:string, level:ConnectionLevel):ModelOption=>({id,label:id,provider,level,tier:'mid'})
  const catalog={a:[model('one','alpha','high'),model('two','alpha','high')],cheapB:[model('cheap','beta','low')],highB:[model('strong','beta','high')]}
  const [,quality]=dispatchPresets(catalog)
  const provider=(id:string) => id==='a'?'alpha':'beta'
  expect(reviewersFor(quality.planner,'hard',quality,'cross',provider)).toEqual([{agent:'highB',model:'strong'}])
  expect(dispatchPresets({a:catalog.a})[0].ladders.design.map(r=>r.model)).toEqual(['one','two'])
})

it('keeps writePaths optional in ordinary plans and supplies it to strict output protocols', () => {
  expect(REVIEW_SCHEMA).toEqual({ type: 'object', additionalProperties: false, required: ['pass', 'feedback','blockedByEnvironment'],
    properties: { pass: { type: 'boolean' }, feedback: { type: 'string' }, blockedByEnvironment:{type:'boolean'},
      followUps:{type:'array',items:{type:'string'}} } })
  expect(PLAN_SCHEMA).toMatchObject({
    type: 'object', additionalProperties: false, required: ['summary', 'subtasks'],
    properties: { summary: { type: 'string' }, subtasks: { type: 'array', items: {
      type: 'object', additionalProperties: false, required: ['key', 'title', 'prompt', 'type', 'difficulty', 'acceptance', 'dependsOn', 'capability', 'outcomes'],
      properties: { type: { enum: ['simple_edit', 'docs', 'feature', 'test', 'refactor', 'debug', 'design', 'inspect'] },
        difficulty: { type: 'integer', enum: [1, 2, 3, 4, 5] }, dependsOn: { type: 'array', items: { type: 'string' } } }
    } } }
  })
  expect(PLAN_SCHEMA.properties.subtasks.items.properties.writePaths).toEqual({type:'array',items:{type:'string'}})
  expect(JSON.parse(strictResponseSchemaJson(PLAN_SCHEMA)).properties.subtasks.items.required).toContain('writePaths')
  expect(PLAN_SCHEMA.properties.subtasks.items.required).not.toContain('writePaths')
})

const task = (key: string, dependsOn: string[] = []) => ({
  key, title: '标题', prompt: '指令', type: 'feature', difficulty: 3, acceptance: '验收', dependsOn
})
const plan = (subtasks: unknown[]) => ({ summary: '摘要', subtasks })

it('preserves a mixed inspection contract and keeps old local investigations compatible', () => {
  const inspect = {...task('research'),type:'inspect'}
  const parse = (fields:object) => validatePlan(plan([{...inspect,...fields}])).subtasks[0]
  expect(parse({})).toEqual(inspect)
  expect(parse({mustDo:[],mustNotDo:[],contextPaths:[],requiredTools:[]})).toEqual(inspect)
  expect(parse({mustDo:[' 核对文档 ', '核对文档'],mustNotDo:['修改配置'],contextPaths:['./docs\\指南.md','docs/指南.md'],
    requiredTools:['external-read','workspace-read','external-read']})).toEqual({...inspect,
    mustDo:['核对文档'],mustNotDo:['修改配置'],contextPaths:['docs/指南.md'],requiredTools:['external-read','workspace-read']})
  for (const fields of [{requiredTools:['shell']}, {requiredTools:'external-read'}, {mustDo:[1]}, {mustNotDo:[' ']},
    {mustDo:'核对文档'}, {contextPaths:['docs','../outside']}, {contextPaths:['C:\\private']}, {contextPaths:['https://example.org']},
    {type:'docs',requiredTools:['external-read']}]) {
    expect(() => parse(fields)).toThrow()
  }
  expect(parse({type:'docs',requiredTools:[]})).not.toHaveProperty('requiredTools')
  const items = PLAN_SCHEMA.properties.subtasks.items
  const strictItems = JSON.parse(strictResponseSchemaJson(PLAN_SCHEMA)).properties.subtasks.items
  for (const field of ['mustDo','mustNotDo','contextPaths','requiredTools']) {
    expect(items.required).not.toContain(field)
    expect(strictItems.required).toContain(field)
  }
  expect(items.properties.requiredTools.items.enum).toEqual(['workspace-read','external-read'])
})

it('advertises verifyBy on outcome specs in strict schemas while keeping omitted verifyBy valid', () => {
  const outcomeSchema = PLAN_SCHEMA.properties.subtasks.items.properties.outcomes.items
  const strictOutcome = JSON.parse(strictResponseSchemaJson(PLAN_SCHEMA)).properties.subtasks.items.properties.outcomes.items
  expect(outcomeSchema.properties.verifyBy).toEqual({ type: 'string', enum: ['auto', 'manual'] })
  expect(outcomeSchema.required).not.toContain('verifyBy')
  expect(strictOutcome.required).toContain('verifyBy')
  const parsed = validatePlan(plan([{
    ...task('ui'),
    outcomes: [
      { key: 'unit', title: '单测', steps: '跑单测', rejectWhen: '单测失败', protocols: [] },
      { key: 'real_window', title: '窗口目检', steps: '真机打开窗口', rejectWhen: '样式错乱', protocols: [], verifyBy: 'manual' }
    ]
  }]))
  expect(parsed.subtasks[0].outcomes).toMatchObject([{ key: 'unit' }, { key: 'real_window', verifyBy: 'manual' }])
  expect(parsed.subtasks[0].outcomes![0]).not.toHaveProperty('verifyBy')
})

it('preserves empty and unknown write declarations and normalizes project-relative file and directory names', () => {
  const parse = (paths:unknown) => validatePlan(plan([{...task('edit'),writePaths:paths}])).subtasks[0].writePaths
  expect(parse(undefined)).toBeUndefined()
  expect(parse([])).toEqual([])
  expect(parse(['./src\\设置/','src/设置','README.md','.'])).toEqual(['src/设置','README.md','.'])
  for (const invalid of [null, 'src', '/absolute', 'C:\\repo', '//server/share', '../src', 'src/../out', '.git/config',
    'NUL', 'hidden.', 'src/**', 'src\na', '', ' ', 2]) {
    const value = invalid === null || invalid === 'src' ? invalid : ['valid/file',invalid]
    expect(() => parse(value)).toThrow('writePaths')
  }
})

it('normalizes strings and forward references, deduplicates dependencies and drops unknown fields', () => {
  const raw = { summary: '  摘要\n', extra: true, subtasks: [
    { ...task(' ui ', [' api', 'api ']), title: ' 标题', prompt: '指令 ', acceptance: ' 验收 ', type: ' feature ', extra: 1 },
    task('api'), task('tests', ['api', 'ui'])
  ] }
  expect(validatePlan(raw)).toEqual(plan([task('ui', ['api']), task('api'), task('tests', ['api', 'ui'])]))
})

it('advertises the ten Octathlon capabilities and normalizes general, old and unknown keys', () => {
  const keys = ['reason','algo','battle','spatial','drawing','interact','game','physics','visual','system']
  expect([...PLAN_SCHEMA.properties.subtasks.items.properties.capability.enum].sort()).toEqual([...keys,'general'].sort())
  for (const key of keys) expect(validatePlan(plan([{...task('code'),capability:key}])).subtasks[0].capability).toBe(key)
  for (const key of ['general','backend_engineering','unknown','toString'])
    expect(validatePlan(plan([{...task('code'),capability:key}])).subtasks[0].capability).toBeUndefined()
})

it('accepts both subtask count limits, a 32-character key and integer difficulty limits', () => {
  const one = plan([{ ...task('a_0-'.repeat(8)), difficulty: 1 }])
  const eight = plan(Array.from({ length: 8 }, (_, i) => ({ ...task(String(i)), difficulty: 5 })))
  expect(validatePlan(one)).toEqual(one)
  expect(validatePlan(eight)).toEqual(eight)
})

it.each<[string, unknown]>([
  ['plan', null], ['summary', { summary: 1, subtasks: [task('a')] }], ['missing subtasks', { summary: '' }],
  ['no subtasks', plan([])], ['too many subtasks', plan(Array.from({ length: 9 }, (_, i) => task(String(i))))],
  ['malformed subtask', plan([null])], ['empty key', plan([task(' ')])], ['invalid key', plan([task('A/b')])],
  ['long key', plan([task('a'.repeat(33))])], ['duplicate key', plan([task('a'), task(' a ')])],
  ['blank title', plan([{ ...task('a'), title: '  ' }])], ['blank prompt', plan([{ ...task('a'), prompt: '\n' }])],
  ['blank acceptance', plan([{ ...task('a'), acceptance: '' }])], ['non-string prompt', plan([{ ...task('a'), prompt: 1 }])],
  ['unknown type', plan([{ ...task('a'), type: 'coding' }])],
  ...[0, 6, 2.5, '3'].map((value): [string, unknown] => ['bad difficulty ' + value, plan([{ ...task('a'), difficulty: value }])]),
  ['missing dependency list', plan([{ ...task('a'), dependsOn: undefined }])],
  ['non-string dependency', plan([{ ...task('a'), dependsOn: [1] }])], ['unknown dependency', plan([task('a', ['b'])])],
  ['self dependency', plan([task('a', ['a'])])],
  ['indirect cycle', plan([task('free'), task('a', ['b']), task('b', ['c']), task('c', ['a'])])]
])('rejects %s with a Chinese error', (_case, raw) => {
  expect(() => validatePlan(raw)).toThrow(/[\u4e00-\u9fff]/)
})
