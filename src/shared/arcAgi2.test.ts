import { expect, it } from 'vitest'
import sample from '../main/__fixtures__/arc-agi-2-v2.json'
import { parseArcAgi2 } from '../main/arcAgi2'
import { arcAgi2Identity, connectionArcAgi2Choices, matchArcAgi2Model, selectArcAgi2Points, type ArcAgi2Selection,
  type ArcAgi2Row, type ArcAgi2Snapshot, ARC_AGI_2_SOURCE } from './arcAgi2'
import type { ModelConnection } from './types'

const rows = parseArcAgi2(sample).rows
const selection = (effort?: string): ArcAgi2Selection => ({ id: effort ? 'gpt-6.2-sol@' + effort : 'gpt-6.2-sol', provider: 'openai',
  protocol: 'codex-cli', ...(effort && { reasoning: { model: 'gpt-6.2-sol', effort } }) })
const row = (id: string, modelType: ArcAgi2Row['modelType'] = 'CoT', provider = 'OpenAI'): ArcAgi2Row =>
  ({ ...rows[0], id, ...arcAgi2Identity(id, modelType), modelType, provider })

it.each(['low', 'medium', 'high', 'xhigh', 'max', 'minimal', 'ultra', 'default'])('matches the exact %s effort, removing thinking markers and preserving all family points', effort => {
  const family = [row('openai-gpt-6-2-sol-thinking-' + effort), row('openai-gpt-6-2-sol-none')]
  const match = matchArcAgi2Model(family, selection(effort))
  expect(match.status).toBe('exact')
  expect(match.exact.map(r => r.effort)).toEqual([effort])
  expect(match.rows).toHaveLength(2)
})

it('matches dated official model IDs to undated configured IDs, without changing the requested version', () => {
  const configured = { id: 'o3-mini@low', provider: 'OpenAI', reasoning: { model: 'o3-mini', effort: 'low' } }
  expect(matchArcAgi2Model(rows, configured)).toMatchObject({ status: 'exact', exact: [rows[2]] })
  expect(matchArcAgi2Model(rows, { ...configured, reasoning: { model: 'o3-mini-2025-02-01', effort: 'low' } }).status).toBe('unmatched')
  const ambiguous = [...rows, row('o3-mini-2025-02-01-low')]
  expect(matchArcAgi2Model(ambiguous, configured)).toMatchObject({ status: 'ambiguous', exact: [] })
  expect(matchArcAgi2Model(ambiguous, { ...configured, reasoning: { model: 'o3-mini-2025-01-31', effort: 'low' } }).status).toBe('exact')
})

it('retains unknown/default and budget settings without pretending they mean medium/high/max', () => {
  expect(arcAgi2Identity('Claude 3.7 Thinking 16K', 'CoT')).toEqual({ model: 'Claude-3.7', effort: 'thinking-16k' })
  const family = [row('gpt-6-2-sol'), row('gpt-6-2-sol-thinking-16k')]
  expect(matchArcAgi2Model(family, selection())).toMatchObject({ status: 'family', exact: [], rows: family })
  expect(matchArcAgi2Model(family, selection('high'))).toMatchObject({ status: 'family', exact: [] })
  expect(matchArcAgi2Model(family, selection('thinking-16k')).status).toBe('exact')
  expect(matchArcAgi2Model(rows, selection('ultra'))).toMatchObject({ status: 'family', exact: [] })
})

it('matches base/non-reasoning and explicit default points without using a reasoning result as default', () => {
  expect(matchArcAgi2Model(rows, { id: 'gpt-4o', provider: 'OpenAI' })).toMatchObject({ status: 'exact', exact: [rows[3]] })
  expect(matchArcAgi2Model(rows, { id: 'gpt-4o', provider: 'OpenAI', noReasoningEfforts: true }).status).toBe('exact')
  expect(matchArcAgi2Model(rows, selection()).status).toBe('family')
  expect(matchArcAgi2Model([row('gpt-6-2-sol-default')], selection()).status).toBe('exact')
  expect(matchArcAgi2Model([row('gpt-6-2-sol-none')], { ...selection(), noReasoningEfforts: true }).status).toBe('exact')
})

it('keeps vendor scopes and model identities distinct, with explicit OpenRouter namespaces supported', () => {
  expect(matchArcAgi2Model(rows, { ...selection('max'), provider: 'Anthropic' }).status).toBe('unmatched')
  expect(matchArcAgi2Model(rows, { id: 'openai/gpt-6.2-sol', provider: 'openrouter', reasoning: { model: 'openai/gpt-6.2-sol', effort: 'max' } }).status).toBe('exact')
  expect(matchArcAgi2Model(rows, { id: 'anthropic/gpt-6.2-sol', provider: 'openai' }).status).toBe('unmatched')
  expect(matchArcAgi2Model(rows, { id: 'a/b/c', provider: 'openai' }).status).toBe('unmatched')
  expect(matchArcAgi2Model(rows, { id: '/gpt-6.2-sol', provider: 'openai' }).status).toBe('unmatched')
  expect(matchArcAgi2Model(rows, { id: 'gpt-6.2-astra', provider: 'openai' }).status).toBe('unmatched')
  expect(matchArcAgi2Model(rows, { id: 'sol', provider: 'openai' }).status).toBe('unmatched')
})

it('requires a resolved native CLI alias and does not infer a version from its rolling name', () => {
  const family = [row('anthropic-claude-fable-5-2-high', 'CoT', 'Anthropic')]
  const configured: ArcAgi2Selection = { id: 'fable', provider: 'anthropic', protocol: 'claude-cli', connection: 'native',
    reasoning: { model: 'fable', effort: 'high' } }
  expect(matchArcAgi2Model(family, configured).status).toBe('unmatched')
  expect(matchArcAgi2Model(family, configured, { native: { fable: 'claude-fable-5-2' } }).status).toBe('exact')
  expect(matchArcAgi2Model(family, { ...configured, benchmarkModel: 'claude-fable-5-2' }).status).toBe('exact')
  expect(matchArcAgi2Model(family, { ...configured, connection: 'other' }, { native: { fable: 'claude-fable-5-2' } }).status).toBe('unmatched')
})

it('marks colliding same-model/same-effort evaluations ambiguous and never chooses the best score silently', () => {
  const family = [row('gpt-6-2-sol-max'), row('openai-gpt-6-2-sol-max')]
  expect(matchArcAgi2Model(family, selection('max'))).toMatchObject({ status: 'ambiguous', exact: [], rows: family })
})

it('aggregates points across connections and efforts, retaining per-selection exact/fallback/unmatched results', () => {
  const snapshot: ArcAgi2Snapshot = { source: ARC_AGI_2_SOURCE, ...parseArcAgi2(sample), fetchedAt: null, fromCache: false, status: 'ready' }
  const selections = [selection('max'), { ...selection('xhigh'), connection: 'second' }, selection('medium'), { id: 'missing', provider: 'openai' }]
  const result = selectArcAgi2Points(snapshot, selections)
  expect(result.points.map(r => r.effort)).toEqual(['xhigh', 'max'])
  expect(result.matches.map(m => m.status)).toEqual(['exact', 'exact', 'family', 'unmatched'])
  expect(selectArcAgi2Points(null, selections).points).toEqual([])
  expect(selectArcAgi2Points(null, selections).matches.every(m => m.status === 'unmatched')).toBe(true)
})

it('uses Baton configured/builtin option metadata, supports native effort IDs and retains disabled availability', () => {
  const connection: ModelConnection = { id: 'codex', name: 'Codex', provider: 'openai', protocol: 'codex-cli', tierCount: 3,
    models: [
      { id: 'gpt-6.2-sol@max', label: 'Sol', enabled: true, level: 'high' },
      { id: 'gpt-6.2-sol@xhigh', label: 'Sol', enabled: false, level: 'mid' }
    ] }
  const choices = connectionArcAgi2Choices(connection)
  expect(choices[0]).toMatchObject({ selected: true, reasoning: { model: 'gpt-6.2-sol', effort: 'max' } })
  expect(choices[1].selected).toBe(false)
  expect(matchArcAgi2Model(rows, choices[0]).status).toBe('exact')
  const native = connectionArcAgi2Choices({ ...connection, protocol: 'antigravity-cli', provider: 'google',
    models: [{ id: 'gemini-3.8-flash-high', label: 'Gemini 3.8 Flash (High)', enabled: true, level: 'high' }] })
  expect(native[0].reasoning).toEqual({ model: 'gemini-3.8-flash', effort: 'high', effortInId: true })
  expect(matchArcAgi2Model([row('gemini-3-8-flash-high', 'CoT', 'Google')], native[0]).status).toBe('exact')
})
