import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { scoreVersions } from '../shared/octathlonRouting'
import sample from './__fixtures__/octathlon-d41b2897.json'
import { OctathlonStore, parseOctathlon } from './octathlon'

const { sha } = sample
const payload = () => structuredClone(sample.data)
type Part = keyof typeof sample.data
const response = (value: unknown) => new Response(JSON.stringify(value))
const repo = 'Wendystar0628/AI-All-Round-Bench'
const branchUrl = 'https://api.github.com/repos/' + repo + '/commits/gh-pages'
const manifestUrl = 'https://api.github.com/repos/' + repo + '/contents/decathlon/data?ref=' + sha
const raw = 'https://raw.githubusercontent.com/' + repo + '/' + sha + '/decathlon/data/'
const site = 'https://octathlon.wendystars.com/decathlon/data/'

function mockSource(data = payload(), mirror = false) {
  const fetcher = vi.fn(async (url: string, init: RequestInit) => {
    expect(init).toMatchObject({ credentials:'omit', cache:'no-store' })
    expect(init.signal).toBeInstanceOf(AbortSignal)
    if (url === branchUrl) return response({ sha })
    if (url === manifestUrl) {
      return response(Object.entries(data).map(([name, part]) => {
        const bytes = Buffer.from(JSON.stringify(part))
        return { name: name + '.json', sha: createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex') }
      }))
    }
    if (url.startsWith(raw)) {
      if (mirror) return new Response(null, {status:503})
    } else expect(url.startsWith(site)).toBe(true)
    const part = /\/data\/(models|scores|tasks|zeros)\.json$/.exec(url)?.[1] as Part
    expect(part).toBeTruthy()
    return response(data[part])
  })
  return fetcher
}

function mockWebsite(failure: number | 'offline', data = payload()) {
  return vi.fn(async (url: string) => {
    if (url === branchUrl) {
      if (failure === 'offline') throw new Error('offline')
      return new Response(null, { status:failure })
    }
    expect(url.startsWith(site)).toBe(true)
    const part = url.slice(site.length).replace(/\.json$/, '') as Part
    expect(Object.hasOwn(data, part)).toBe(true)
    return response(data[part])
  })
}

it('reads the fixed official price, category and total without estimating private or per-category costs', () => {
  const d = parseOctathlon(sample.data, sha)
  expect(d).toMatchObject({ publishedAt:'2026-11-19', sha, suiteTasks:13, offline:false })
  const astra = d.rows.find(r => r.id === 'gpt-6-2-astra')!
  expect(astra).toMatchObject({ provider:'OpenAI', agent:'Codex', effort:'xhigh', total:84,
    categories:{ reason:100, battle:99 }, costCny:38, costTasks:13, costBasis:'subscription', provisional:false })
  expect(astra.costCny! / astra.costTasks!).toBeCloseTo(2.92, 2)
  const hy = d.rows.find(r => r.id === 'hy4')!
  expect(hy.categories.reason).toBe(0)
  expect(hy.provisional).toBe(false)
  expect(hy.zeroReasons.join(' ')).toContain('形式化证明题')
})

it('distinguishes an official zero, a provisional zero, null scores, missing cost and partial cost', () => {
  const data = payload()
  const why = data.zeros.reasons['formal-proof'].hy4
  why.kind = 'provisional'
  data.scores.scores.hy4.cost.tasks = 9
  const a = data.scores.scores['gpt-6-2-astra']
  Object.assign(a, { total:null, done:12, status:'testing', cost:null })
  Object.assign(a.categories, { algo:null })
  Object.assign(a.tasks, { circuit:null })
  const [incomplete, zero] = parseOctathlon(data, sha).rows.sort((l,r) => l.id.localeCompare(r.id))
  expect(incomplete).toMatchObject({ total:null, costCny:undefined, testing:true, provisional:true, provisionalCategories:['algo'] })
  expect(incomplete.categories.algo).toBeUndefined()
  expect(zero).toMatchObject({ costTasks:9, provisional:true, provisionalCategories:['reason'], categories:{reason:0} })
  Object.assign(data.scores.scores.hy4, { provisional:true })
  const provisionalRow = parseOctathlon(data, sha).rows.find(r => r.id === 'hy4')!
  expect(provisionalRow.provisional).toBe(true)
  expect(provisionalRow.provisionalCategories).toBeUndefined()
})

it('accepts a changed task count and rejects mismatched score rows and unknown zero-reason tasks', () => {
  const data = payload()
  const task = data.tasks[0].tasks[0]
  data.tasks[0].tasks.push({ ...task, key:'new-task', name:'Additional task' })
  for (const score of Object.values(data.scores.scores)) {
    score.done++
    Object.assign(score.tasks, { 'new-task':0 })
  }
  expect(parseOctathlon(data, sha)).toMatchObject({ suiteTasks:14, taskIds:expect.arrayContaining(['new-task']) })
  const missing = structuredClone(data)
  const { 'new-task': value, ...tasks } = missing.scores.scores.hy4.tasks as Record<string,number>
  Object.assign(missing.scores.scores.hy4, { tasks })
  expect(() => parseOctathlon(missing, sha)).toThrow('题集')
  Object.assign(tasks, { 'different-task':value })
  expect(() => parseOctathlon(missing, sha)).toThrow('题集')
  Object.assign(data.zeros.reasons, { 'unknown-task':data.zeros.reasons['formal-proof'] })
  expect(() => parseOctathlon(data, sha)).toThrow('unknown-task')
})

let dir: string
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'baton-octa-')) })
afterEach(async () => { await rm(dir, { recursive:true, force:true }) })
const cacheFile = () => join(dir,'octathlon-v1.json')

it('refreshes after the old upstream data paths return 404', async () => {
  const data = payload()
  const fetcher = vi.fn(async (url: string) => {
    if (url.endsWith('/commits/gh-pages')) return response({ sha })
    if (url.includes('/contents/data?ref=')) return response([{ name:'topics.json' }])
    const part = url.slice(raw.length).replace(/\.json$/, '') as Part
    if (url.startsWith(raw) && Object.hasOwn(data, part)) return response(data[part])
    return new Response(null, { status:404 })
  })
  const refreshed = await new OctathlonStore(dir, fetcher).get(true)
  expect(refreshed.error).toBeUndefined()
  expect(refreshed).toMatchObject({ sha, offline:false })
  expect(fetcher).toHaveBeenCalledWith(branchUrl, expect.anything())
  expect(JSON.parse(await readFile(cacheFile(), 'utf8')).data).toEqual(data)
})

it('fetches one fixed batch in parallel, shares in-flight callers, and loads a verified disk snapshot on restart', async () => {
  const source = mockSource()
  const releases: (() => void)[] = []
  let ready!: () => void
  const fourStarted = new Promise<void>(resolve => { ready = resolve })
  const store = new OctathlonStore(dir, async (url, init) => {
    if (url.includes('raw.githubusercontent.com') && releases.length < 4) {
      await new Promise<void>(resolve => { releases.push(resolve); if (releases.length === 4) ready() })
    }
    return source(url, init)
  })
  const first = store.get()
  expect(store.get(true)).toBe(first)
  await fourStarted
  expect(store.getForRouting().rows).toEqual([])
  releases.forEach(release => release())
  const loaded = await first
  expect(loaded.offline).toBe(false)
  expect(source).toHaveBeenCalledTimes(5)
  expect(new OctathlonStore(dir, source).getForRouting()).toEqual(loaded)
  expect(await store.get()).toEqual(loaded)
  expect(source).toHaveBeenCalledTimes(5)
  await store.get(true)
  expect(source).toHaveBeenCalledTimes(10)
})

it.each(['models','tasks','scores','zeros'] as const)('rejects an invalid %s file on the same SHA and does not overwrite the previous batch', async part => {
  const input = payload(), store = new OctathlonStore(dir, mockSource(input))
  const original = await store.get()
  const saved = await readFile(cacheFile())
  if (part === 'models') input.models.push(input.models[0])
  if (part === 'tasks') input.tasks[1].tasks[0].key = input.tasks[0].tasks[0].key
  if (part === 'scores') input.scores.scores.hy4.categories.reason = -1
  if (part === 'zeros') Object.assign(input.zeros.reasons['formal-proof'], { 'missing-row': input.zeros.reasons['formal-proof'].hy4 })
  expect(await store.get(true)).toMatchObject({ ...original,offline:true })
  expect(await readFile(cacheFile())).toEqual(saved)
  expect(await readdir(dir)).toEqual(['octathlon-v1.json'])
})

it('rejects an unknown grading status instead of replacing a verified snapshot', async () => {
  const data = payload(), store = new OctathlonStore(dir, mockSource(data))
  const original = await store.get()
  data.scores.scores['gpt-6-2-astra'].status = 'unknown'
  expect(await store.get(true)).toMatchObject({ rows:original.rows, offline:true, error:expect.stringContaining('未知记录状态') })
})

it('accepts website fallback only for bytes matching the pinned Git blobs', async () => {
  const source = mockSource(payload(), true), store = new OctathlonStore(dir, source)
  const valid = await store.get()
  expect(valid).toMatchObject({ sha, offline:false })
  expect(source.mock.calls.filter(([url]) => url === manifestUrl)).toHaveLength(1)
  expect(source.mock.calls.filter(([url]) => url.startsWith(site))).toHaveLength(4)
  const saved = await readFile(cacheFile())
  const other = mockSource(payload(), true)
  const drift = new OctathlonStore(dir, (url, opts) => url === site + 'models.json' ?
    Promise.resolve(new Response(JSON.stringify(sample.data.models, null, 2))) : other(url,opts))
  expect(await drift.get(true)).toMatchObject({ ...valid, offline:true, error:expect.stringContaining('Git blob SHA') })
  expect(await readFile(cacheFile())).toEqual(saved)
})

it.each([404,403,429,'offline'] as const)('loads a new complete website snapshot after GitHub fails with %s', async failure => {
  const saved = await new OctathlonStore(dir, mockSource()).get()
  const data = payload()
  data.scores.updated = '2026-11-23'
  const fetcher = mockWebsite(failure, data), store = new OctathlonStore(dir, fetcher)
  const latest = await store.get(true)
  expect(latest).toMatchObject({ offline:false, publishedAt:'2026-11-23', sha:expect.stringMatching(/^[0-9a-f]{40}$/) })
  expect(latest.sha).not.toBe(saved.sha)
  expect(scoreVersions(latest)).not.toEqual(scoreVersions(saved))
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual([branchUrl, ...['models','tasks','scores','zeros'].map(p => site + p + '.json')])
  expect(JSON.parse(await readFile(cacheFile(), 'utf8'))).toMatchObject({ sha:latest.sha, data })
  expect(new OctathlonStore(dir, fetcher).cached()).toEqual(latest)
})

it('fingerprints the entire website batch independently of object key order and formatting', async () => {
  const data = payload(), source = mockWebsite(404, data)
  const first = await new OctathlonStore(dir, source).get()
  expect(first.sha).toMatch(/^[0-9a-f]{40}$/)
  const reordered = new OctathlonStore(dir, async url => {
    const res = await source(url)
    if (!res.ok) return res
    return new Response(JSON.stringify(await res.json(), (_key, value) =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).reverse()) : value, 2))
  })
  const second = await reordered.get(true)
  expect(second.sha).toBe(first.sha)
  expect(scoreVersions(second)).toEqual(scoreVersions(first))
  Object.assign(data.models[0], { short:'Updated display metadata' })
  expect((await reordered.get(true)).sha).not.toBe(first.sha)
})

it('downloads a new website batch when GitHub no longer exposes the pinned path', async () => {
  const web = mockWebsite(404)
  const fetcher = vi.fn(async (url: string) => {
    if (url === branchUrl) return response({ sha })
    if (url === manifestUrl) return new Response(null, { status:404 })
    if (url === raw + 'models.json') return response([])
    if (url.startsWith(raw)) return new Response(null, { status:404 })
    return web(url)
  })
  const result = await new OctathlonStore(dir, fetcher).get()
  expect(result).toMatchObject({ offline:false, rows:parseOctathlon(sample.data, sha).rows })
  expect(result.sha).toMatch(/^[0-9a-f]{40}$/)
  expect(result.sha).not.toBe(sha)
  expect(web).toHaveBeenCalledTimes(4)
})

it.each(['missing', 'inconsistent'] as const)('keeps the old cache when the direct website batch is %s', async problem => {
  const original = await new OctathlonStore(dir, mockSource()).get()
  const saved = await readFile(cacheFile())
  const data = payload(), web = mockWebsite(429, data)
  if (problem === 'inconsistent') Object.assign(data.scores.scores.hy4.tasks, { 'unexpected-task':0 })
  const store = new OctathlonStore(dir, url => problem === 'missing' && url === site + 'scores.json'
    ? Promise.resolve(new Response(null, { status:404 })) : web(url))
  const result = await store.get(true)
  expect(result).toMatchObject({ ...original, offline:true })
  expect(result.error).toContain('GitHub gh-pages (HTTP 429)')
  expect(result.error).toContain(problem === 'missing' ? '官网数据 decathlon/data/scores.json (HTTP 404)' : '官网数据 · Octathlon 数据校验失败')
  expect(store.getForRouting()).toEqual(result)
  expect(await readFile(cacheFile())).toEqual(saved)
  expect(await readdir(dir)).toEqual(['octathlon-v1.json'])
})

it('reports raw, manifest and direct HTTP failures without replacing the cache', async () => {
  const original = await new OctathlonStore(dir, mockSource()).get()
  const saved = await readFile(cacheFile())
  const result = await new OctathlonStore(dir, async url => {
    if (url === branchUrl) return response({ sha })
    if (url === manifestUrl) return new Response(null, { status:403 })
    if (url.startsWith(raw) || url === site + 'scores.json') return new Response(null, { status:404 })
    return mockWebsite(404)(url)
  }).get(true)
  expect(result).toMatchObject({ ...original, offline:true })
  expect(result.error).toContain('GitHub raw decathlon/data/models.json (HTTP 404)')
  expect(result.error).toContain('GitHub 文件清单 decathlon/data (HTTP 403)')
  expect(result.error).toContain('官网数据 decathlon/data/scores.json (HTTP 404)')
  expect(await readFile(cacheFile())).toEqual(saved)
})

it('returns stale data immediately to routing, preserves it offline and bypasses the retry delay on manual refresh', async () => {
  const online = mockSource(), saved = await new OctathlonStore(dir, online).get()
  const disk = JSON.parse(await readFile(cacheFile(),'utf8'))
  await writeFile(cacheFile(), JSON.stringify({...disk, checkedAt:1}))
  let reject!: (err:Error) => void
  const outage = new Promise<Response>((_, rejectCall) => { reject = rejectCall })
  const network = mockSource().mockImplementationOnce(() => outage)
  const restart = new OctathlonStore(dir, (url, options) =>
    url.startsWith(site) ? Promise.reject(new Error('offline')) : network(url, options))
  expect(restart.getForRouting()).toEqual(saved)
  const refresh = restart.get()
  reject(new Error('offline'))
  expect(await refresh).toMatchObject({ sha, offline:true })
  expect(restart.getForRouting()).toMatchObject({ sha, offline:true })
  expect(network).toHaveBeenCalledTimes(1)
  expect(await restart.get(true)).toEqual(saved)
})

it('first offline run returns an explicit empty state without blocking dispatch or re-reading on each task', async () => {
  const source = vi.fn(async () => { throw new Error('offline') })
  const store = new OctathlonStore(dir, source)
  expect(store.getForRouting()).toMatchObject({ rows:[] })
  expect(await store.get()).toMatchObject({ rows:[], offline:true, error:expect.stringContaining('GitHub gh-pages（offline）') })
  expect(store.getForRouting().offline).toBe(true)
  expect(source).toHaveBeenCalledTimes(5)
  expect(await readdir(dir)).toEqual([])
})
