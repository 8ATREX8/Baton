import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import sample from './__fixtures__/arc-agi-2-v2.json'
import { ARC_AGI_2_MAX_AGE, ARC_AGI_2_TIMEOUT, ArcAgi2Store, parseArcAgi2 } from './arcAgi2'
import { ARC_AGI_2_SOURCE } from '../shared/arcAgi2Data'

const payload = () => structuredClone(sample)
const source = () => vi.fn(async (url: string, init: RequestInit) => {
  expect(url).toBe(ARC_AGI_2_SOURCE.dataUrl)
  expect(init).toMatchObject({ credentials: 'omit', cache: 'no-store', signal: expect.any(AbortSignal) })
  return Response.json(payload())
})
let directory: string
beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), 'baton-arc2-')) })
afterEach(async () => { vi.useRealTimers(); await rm(directory, { recursive: true, force: true }) })
const file = () => join(directory, 'arc-agi-2-v1.json')

it('reads the observed official v2 structure, percentages and USD/task, including official zero scores', () => {
  const parsed = parseArcAgi2(sample)
  expect(parsed.updatedAt).toBe(sample.generatedAt)
  expect(parsed.rows).toHaveLength(4)
  expect(parsed.rows[0]).toMatchObject({ id: 'openai-gpt-6-2-sol-max', model: 'openai-gpt-6-2-sol', effort: 'max',
    costPerTaskUsd: 0.2610862833333335, resultsUrl: 'https://arcprize.org/results/openai-gpt-6-2-sol' })
  expect(parsed.rows[0].score).toBeCloseTo(85.83333333333333)
  expect(parsed.rows[2]).toMatchObject({ score: 0, effort: 'low', model: 'o3-mini-2025-01-31', resultsUrl: null })
  expect(parsed.rows[3]).toMatchObject({ score: 0, effort: 'none', modelGroup: null })
})

it('requires the exact dataset, visible rows and direct model types, never using display alone as verification', () => {
  const data = payload(), row = data.evaluations[0]
  for (const datasetId of ['other-dataset', 'v2_Public', 'v2_Private']) data.evaluations.push({ ...row, datasetId })
  for (const modelType of ['Custom', 'CoT + Synthesis', 'Refinement', 'Ensemble', 'unknown']) data.evaluations.push({ ...row, modelType })
  for (const modelGroup of ['Human', 'Kaggle', 'Synthesis', 'Ensemble', 'scaffold']) data.evaluations.push({ ...row, modelGroup })
  data.evaluations.push({ ...row, display: false })
  expect(parseArcAgi2(data)).toEqual(parseArcAgi2(sample))
})

it.each([null, undefined, '0.5', -1, Infinity, NaN, 1.01])('retains missing/invalid score %s as null rather than guessing a unit', value => {
  const data = payload()
  Object.assign(data.evaluations[0], { score: value })
  expect(parseArcAgi2(data).rows[0].score).toBeNull()
})

it.each([null, undefined, '1', -1, Infinity, NaN])('retains missing/invalid USD cost %s as null', value => {
  const data = payload()
  Object.assign(data.evaluations[0], { costPerTask: value })
  expect(parseArcAgi2(data).rows[0].costPerTaskUsd).toBeNull()
})

it('preserves zero cost and full scale scores, rejects unsafe result URLs and retains budget effort labels', () => {
  const data = payload()
  Object.assign(data.evaluations[0], { score: 1, costPerTask: 0, modelId: 'claude-opus-4-5-20251101-thinking-16k', resultsUrl: 'javascript:alert(1)' })
  expect(parseArcAgi2(data).rows[0]).toMatchObject({ score: 100, costPerTaskUsd: 0, resultsUrl: null,
    model: 'claude-opus-4-5-20251101', effort: 'thinking-16k' })
})

it.each([
  { version: 'unknown' }, { generatedAt: 'yesterday' }, { datasets: [] }, { evaluations: {} }
])('rejects invalid envelopes %j', patch => {
  expect(() => parseArcAgi2({ ...payload(), ...patch })).toThrow('ARC-AGI-2')
})

it('rejects broken identities and duplicate direct evaluations instead of overwriting a point', () => {
  const data = payload()
  data.evaluations.push(data.evaluations[0])
  expect(() => parseArcAgi2(data)).toThrow('duplicate modelId')
  data.evaluations.pop()
  data.evaluations[0].providerId = ''
  expect(() => parseArcAgi2(data)).toThrow('providerId')
})

it('writes raw validated data atomically, reads it on restart and distinguishes cached from downloaded data', async () => {
  const fetcher = source(), store = new ArcAgi2Store(directory, fetcher)
  expect(store.cached()).toBeUndefined()
  const fresh = await store.get()
  expect(fresh).toMatchObject({ source: ARC_AGI_2_SOURCE, status: 'ready', fromCache: false, updatedAt: sample.generatedAt })
  expect(fresh.error).toBeUndefined()
  expect(fresh.fetchedAt).toMatch(/^\d{4}-/)
  expect(JSON.parse(await readFile(file(), 'utf8'))).toMatchObject({ version: 1, data: sample })
  expect(await readdir(directory)).toEqual(['arc-agi-2-v1.json'])
  expect(await store.get()).toEqual({ ...fresh, fromCache: true })
  expect(await new ArcAgi2Store(directory, fetcher).get()).toEqual({ ...fresh, fromCache: true })
  expect(fetcher).toHaveBeenCalledTimes(1)
  expect(await store.get(true)).toMatchObject({ fromCache: false })
  expect(fetcher).toHaveBeenCalledTimes(2)
})

it('creates the cache directory under the supplied userData location and shares in-flight refreshes', async () => {
  let release!: (value: Response) => void
  const fetcher = vi.fn(() => new Promise<Response>(resolve => { release = resolve }))
  const store = new ArcAgi2Store(join(directory, 'cache'), fetcher)
  const first = store.get()
  expect(store.get(true)).toBe(first)
  release(Response.json(sample))
  expect(await first).toMatchObject({ status: 'ready' })
  expect(fetcher).toHaveBeenCalledTimes(1)
  expect(await readdir(join(directory, 'cache'))).toEqual(['arc-agi-2-v1.json'])
})

it('refreshes expired caches, retries after cooldown and lets manual refresh bypass that cooldown', async () => {
  await new ArcAgi2Store(directory, source()).get()
  const cached = JSON.parse(await readFile(file(), 'utf8'))
  await writeFile(file(), JSON.stringify({ ...cached, checkedAt: Date.now() - ARC_AGI_2_MAX_AGE }))
  const fetcher = source().mockRejectedValueOnce(new Error('offline'))
  const store = new ArcAgi2Store(directory, fetcher)
  expect(store.cached()?.status).toBe('stale')
  expect(await store.get()).toMatchObject({ status: 'stale', fromCache: true, error: { code: 'network', message: 'offline' } })
  expect(await store.get()).toMatchObject({ status: 'stale' })
  expect(fetcher).toHaveBeenCalledTimes(1)
  const recovered = await store.get(true)
  expect(recovered).toMatchObject({ status: 'ready', fromCache: false })
  expect(recovered.error).toBeUndefined()
  vi.useFakeTimers()
  vi.setSystemTime(Date.now() + ARC_AGI_2_MAX_AGE)
  fetcher.mockRejectedValueOnce(new Error('offline'))
  expect(await store.get()).toMatchObject({ status: 'stale' })
  vi.setSystemTime(Date.now() + 5 * 60 * 1000)
  expect(await store.get()).toMatchObject({ status: 'ready', fromCache: false })
})

it.each(['network', 'http', 'parse', 'schema'] as const)('falls back to the last validated cache on %s failure without changing disk', async kind => {
  const fresh = await new ArcAgi2Store(directory, source()).get(), saved = await readFile(file(), 'utf8')
  const fetcher = vi.fn(async () => {
    if (kind === 'network') throw new Error('offline')
    if (kind === 'http') return new Response(null, { status: 503 })
    if (kind === 'parse') return new Response('{broken')
    return Response.json({ ...sample, version: 'unknown' })
  })
  const store = new ArcAgi2Store(directory, fetcher)
  const fallback = await store.get(true)
  expect(fallback).toMatchObject({ rows: fresh.rows, updatedAt: fresh.updatedAt, fetchedAt: fresh.fetchedAt, fromCache: true, status: 'stale',
    error: { code: kind === 'schema' ? 'parse' : kind, message: expect.any(String) } })
  expect(store.cached()).toEqual(fallback)
  expect(await readFile(file(), 'utf8')).toBe(saved)
})

it('returns a structured first-run error, throttles failures and recovers on manual refresh', async () => {
  const fetcher = source().mockRejectedValueOnce(new Error('offline'))
  const store = new ArcAgi2Store(directory, fetcher)
  expect(await store.get()).toMatchObject({ status: 'error', rows: [], updatedAt: null, fetchedAt: null, fromCache: false,
    error: { code: 'network', message: 'offline' } })
  expect(await store.get()).toMatchObject({ status: 'error' })
  expect(fetcher).toHaveBeenCalledTimes(1)
  expect(await store.get(true)).toMatchObject({ status: 'ready', fromCache: false })
})

it.each(['{broken', '{"version":1,"checkedAt":1,"data":{}}', '{"version":999,"checkedAt":1}'])('ignores an invalid disk cache %s and reports an offline error', async content => {
  await writeFile(file(), content)
  const store = new ArcAgi2Store(directory, async () => { throw new Error('offline') })
  expect(store.cached()).toBeUndefined()
  expect(await store.get()).toMatchObject({ status: 'error', fromCache: false, rows: [] })
  expect(await readFile(file(), 'utf8')).toBe(content)
})

it.each([false, true])('times out the full request including response body (cached: %s)', async cached => {
  if (cached) await new ArcAgi2Store(directory, source()).get()
  vi.useFakeTimers()
  let signal: AbortSignal | undefined
  const store = new ArcAgi2Store(directory, async (_url, init) => {
    signal = init.signal as AbortSignal
    return { ok: true, json: () => new Promise(() => {}) } as unknown as Response
  })
  const pending = store.get(true)
  await vi.advanceTimersByTimeAsync(ARC_AGI_2_TIMEOUT)
  expect(await pending).toMatchObject({ status: cached ? 'stale' : 'error', fromCache: cached, error: { code: 'timeout' } })
  expect(signal?.aborted).toBe(true)
})

it('keeps successful online data available even when the disk cache cannot be written', async () => {
  const blocked = join(directory, 'blocked')
  await writeFile(blocked, 'not a directory')
  const store = new ArcAgi2Store(blocked, source())
  expect(await store.get()).toMatchObject({ status: 'ready', fromCache: false, rows: expect.any(Array), error: { code: 'cache' } })
  expect(store.cached()?.rows).toHaveLength(4)
})
