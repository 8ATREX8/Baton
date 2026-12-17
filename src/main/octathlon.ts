import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { capabilities, type Capability, type OctathlonRow, type OctathlonSnapshot } from '../shared/octathlon'

export const OCTATHLON_SITE = 'https://octathlon.wendystars.com'
export const OCTATHLON_LEADERBOARD = OCTATHLON_SITE + '/decathlon/leaderboard/'
const repo = 'Wendystar0628/AI-All-Round-Bench'
const api = 'https://api.github.com/repos/' + repo
const branch = 'gh-pages'
const dataPath = 'decathlon/data'
const parts = ['models', 'tasks', 'scores', 'zeros'] as const
type Part = typeof parts[number]
type Batch = Record<Part, unknown>
const maxAge = 24 * 60 * 60 * 1000
const shaPattern = /^[0-9a-f]{40}$/

function check(condition: unknown, field: string): asserts condition {
  if (!condition) throw new Error('Octathlon 数据校验失败（' + field + '）')
}
function object(value: unknown, field: string): Record<string, unknown> {
  check(value && typeof value === 'object' && !Array.isArray(value), field)
  return value as Record<string, unknown>
}
function name(value: unknown, field: string): string {
  check(typeof value === 'string' && value.trim(), field)
  return value
}
function sameKeys(actual: string[], expected: string[]): boolean {
  return actual.length === expected.length && new Set(actual).size === actual.length && expected.every(k => actual.includes(k))
}
function score(value: unknown, partial: boolean): number | null {
  if (partial && value === null) return null
  check(typeof value === 'number' && value >= 0 && value <= 100, '0–100 分')
  return value
}

export function parseOctathlon(data: Batch, sha: string): OctathlonSnapshot {
  check(shaPattern.test(sha), '来源 SHA')
  check(Array.isArray(data.tasks) && data.tasks.length === capabilities.length, '类别数')
  const taskCategory = new Map<string, Capability>()
  const taskNames = new Map<string, string>()
  const categoryKeys = data.tasks.map(item => {
    const cat = object(item, '类别'), key = name(cat.key, '类别键') as Capability
    check(capabilities.includes(key) && Array.isArray(cat.tasks) && cat.tasks.length > 0, key)
    for (const entry of cat.tasks) {
      const t = object(entry, '题目'), id = name(t.key, '题目键')
      check(t.category === key && !taskCategory.has(id), '题目 ' + id)
      taskCategory.set(id, key)
      taskNames.set(id, name(t.name, '题名'))
    }
    return key
  })
  const taskIds = [...taskCategory.keys()].sort()
  check(sameKeys(categoryKeys, capabilities), '类别键集合')

  const scores = object(data.scores, 'scores'), values = object(scores.scores, 'scores.scores')
  const publishedAt = name(scores.updated, '发布日期')
  check(/^\d{4}-\d\d-\d\d$/.test(publishedAt) && Number.isFinite(Date.parse(publishedAt)) &&
    new Date(publishedAt).toISOString().startsWith(publishedAt), '发布日期')
  check(Array.isArray(data.models) && data.models.length > 0, 'models')
  const models = data.models.map(m => object(m, '模型'))
  const ids = models.map(m => name(m.id, '模型 ID'))
  check(sameKeys(ids, Object.keys(values)) && Array.isArray(scores.order) && sameKeys(scores.order, ids), '模型 ID 集合')
  const reasons = object(object(data.zeros, 'zeros').reasons, 'zeros.reasons')
  const zeroReasons = new Map<string, string[]>()
  const pendingCategories = new Map<string, Set<Capability>>()
  for (const [task, entries] of Object.entries(reasons)) {
    const category = taskCategory.get(task)
    check(category, '零分题目 ' + task)
    for (const [id, details] of Object.entries(object(entries, task))) {
      check(ids.includes(id), '零分模型 ' + id)
      const row = object(values[id], id), why = object(details, '零分原因')
      check(object(row.tasks, '单题得分')[task] === 0, '零分原因与题分不符')
      const kind = name(why.kind, '零分类别'), text = name(why.zh, '零分说明')
      const list = zeroReasons.get(id) ?? []
      list.push(taskNames.get(task) + '：' + text)
      zeroReasons.set(id, list)
      if (why.provisional === true || ['provisional', 'pending', 'testing', 'unscored'].includes(kind) ||
          /暂定|暂记(?:为)?\s*[0零]\s*分|待复核|待复评/.test(text)) {
        const cats = pendingCategories.get(id) ?? new Set<Capability>()
        cats.add(category)
        pendingCategories.set(id, cats)
      }
    }
  }

  const rows: OctathlonRow[] = models.map(m => {
    const id = name(m.id, '模型 ID'), s = object(values[id], id)
    const cats = object(s.categories, '细类分'), tasks = object(s.tasks, '题分')
    check(sameKeys(Object.keys(cats), capabilities) && sameKeys(Object.keys(tasks), taskIds), '模型 ' + id + ' 的题集')
    const status = name(s.status, '记录状态')
    check(status === 'ranked' || status === 'testing', '未知记录状态 ' + status)
    check(typeof s.done === 'number' && Number.isInteger(s.done) && s.done >= 0 && s.done <= taskIds.length, '完成题数')
    const testing = status !== 'ranked'
    check(testing || s.done === taskIds.length, '正式记录的完成题数')
    const pending = pendingCategories.get(id) ?? new Set<Capability>()
    const categories: OctathlonRow['categories'] = {}
    for (const key of capabilities) {
      const value = score(cats[key], testing)
      if (value === null) pending.add(key)
      else categories[key] = value
    }
    for (const task of taskIds) if (score(tasks[task], testing) === null) pending.add(taskCategory.get(task)!)
    const cost = s.cost == null ? {} : object(s.cost, '整套费用')
    if (cost.cny != null) check(typeof cost.cny === 'number' && Number.isFinite(cost.cny) && cost.cny >= 0, '人民币费用')
    if (cost.tasks != null) check(typeof cost.tasks === 'number' && Number.isInteger(cost.tasks) && cost.tasks >= 0 && cost.tasks <= taskIds.length, '费用覆盖题数')
    return {
      id, model: name(m.model_id ?? m.id, '稳定模型 ID'), label: name(m.name, '模型名称'),
      provider: name(m.vendor, '厂商'), agent: name(m.agent, '评测 agent'), effort: m.effort ? name(m.effort, '推理档') : undefined,
      total: score(s.total, testing), categories, ...(testing ? { testing: true } : {}),
      provisional: testing || s.provisional === true || pending.size > 0,
      ...(pending.size && s.provisional !== true ? { provisionalCategories: [...pending].sort() } : {}),
      zeroReasons: zeroReasons.get(id)?.sort() ?? [],
      costCny: cost.cny ?? undefined, costTasks: cost.tasks ?? undefined,
      costBasis: cost.basis != null ? name(cost.basis, '计价依据') : undefined
    }
  })
  return { sha, publishedAt, suiteTasks: taskIds.length, taskIds, rows, offline: false }
}

type Fetcher = (url: string, init: RequestInit) => Promise<Response>

class SourceUnavailable extends Error {}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

async function download(fetcher: Fetcher) {
  async function bytes(url: string, stage: string, deadline: AbortSignal) {
    try {
      const response = await fetcher(url, {
        credentials: 'omit', cache: 'no-store', signal: AbortSignal.any([deadline, AbortSignal.timeout(8000)])
      })
      if (!response.ok) throw new SourceUnavailable(stage + ' (HTTP ' + response.status + ')')
      return Buffer.from(await response.arrayBuffer())
    } catch (error) {
      if (error instanceof SourceUnavailable) throw error
      throw new SourceUnavailable(stage + '（' + errorMessage(error) + '）')
    }
  }
  function json(body: Buffer, stage: string): unknown {
    try { return JSON.parse(body.toString('utf8')) }
    catch { throw new Error(stage + '（JSON 无效）') }
  }
  function validated(data: Batch, sha: string, stage: string) {
    try { return { data, snapshot: parseOctathlon(data, sha) } }
    catch (error) { throw new Error(stage + ' · ' + errorMessage(error)) }
  }

  async function pinned() {
    const deadline = AbortSignal.timeout(20_000)
    const branchStage = 'GitHub ' + branch
    const commit = object(json(await bytes(api + '/commits/' + branch, branchStage, deadline), branchStage), branchStage)
    const sha = name(commit.sha, branchStage + ' SHA')
    check(shaPattern.test(sha), branchStage + ' SHA')
    const manifestStage = 'GitHub 文件清单 ' + dataPath
    let manifest: Promise<unknown> | undefined
    async function load(part: Part) {
      const file = part + '.json', path = dataPath + '/' + file
      const rawStage = 'GitHub raw ' + path
      let body: Buffer
      try { body = await bytes('https://raw.githubusercontent.com/' + repo + '/' + sha + '/' + path, rawStage, deadline) }
      catch (rawError) {
        try {
          // The website can advance independently. Verify mirror bytes against this commit's Git blobs.
          manifest ??= bytes(api + '/contents/' + dataPath + '?ref=' + sha, manifestStage, deadline)
            .then(body => json(body, manifestStage))
          const list = await manifest
          check(Array.isArray(list), manifestStage)
          const entry = list.map(v => object(v, manifestStage)).find(v => v.name === file)
          if (!entry) throw new SourceUnavailable(manifestStage + ' 缺少 ' + file)
          const mirrorStage = '官网镜像 ' + path
          const mirror = await bytes(OCTATHLON_SITE + '/' + path, mirrorStage, deadline)
          const hash = createHash('sha1').update('blob ' + mirror.length + '\0').update(mirror).digest('hex')
          check(entry.sha === hash, mirrorStage + ' 与固定版本 Git blob SHA 不一致')
          return [part, json(mirror, mirrorStage)] as const
        } catch (mirrorError) {
          const detail = errorMessage(rawError) + ' · ' + errorMessage(mirrorError)
          if (mirrorError instanceof SourceUnavailable) throw new SourceUnavailable(detail)
          throw new Error(detail)
        }
      }
      return [part, json(body, rawStage)] as const
    }

    const results = await Promise.allSettled(parts.map(load))
    const failures = results.filter(r => r.status === 'rejected')
    // An integrity failure takes precedence over transport failures in other files.
    const failure = failures.find(r => !(r.reason instanceof SourceUnavailable)) ?? failures[0]
    if (failure) throw failure.reason
    const data = Object.fromEntries(results.flatMap(r => r.status === 'fulfilled' ? [r.value] : [])) as Batch
    return validated(data, sha, 'GitHub 固定版本')
  }

  try { return await pinned() }
  catch (githubError) {
    if (!(githubError instanceof SourceUnavailable)) throw githubError
    try {
      const deadline = AbortSignal.timeout(8000)
      const data = Object.fromEntries(await Promise.all(parts.map(async part => {
        const path = dataPath + '/' + part + '.json', stage = '官网数据 ' + path
        return [part, json(await bytes(OCTATHLON_SITE + '/' + path, stage, deadline), stage)] as const
      }))) as Batch
      // Normalize object keys and preserve array order for a stable fingerprint of the full batch.
      const normalized = JSON.stringify(data, (_key, value) =>
        value && typeof value === 'object' && !Array.isArray(value)
          ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
          : value)
      const sha = createHash('sha1').update(normalized).digest('hex')
      return validated(data, sha, '官网数据')
    } catch (websiteError) {
      throw new Error(errorMessage(githubError) + ' · ' + errorMessage(websiteError))
    }
  }
}

export class OctathlonStore {
  private readonly file: string
  private cache?: { checkedAt: number; snapshot: OctathlonSnapshot }
  private pending?: Promise<OctathlonSnapshot>
  private readDisk = false
  private retryAt = 0
  private offlineError?: string

  constructor(directory: string, private readonly fetcher: Fetcher = fetch) {
    this.file = join(directory, 'octathlon-v1.json')
  }

  cached(): OctathlonSnapshot | undefined {
    if (!this.readDisk) {
      this.readDisk = true
      try {
        const stored = JSON.parse(readFileSync(this.file, 'utf8'))
        if (Number.isFinite(stored.checkedAt)) this.cache = { checkedAt: stored.checkedAt, snapshot: parseOctathlon(stored.data, stored.sha) }
      } catch { /* First use or an incomplete cache. */ }
    }
    if (this.cache) return this.offlineError ? { ...this.cache.snapshot, offline: true, error: this.offlineError } : this.cache.snapshot
  }

  private empty(): OctathlonSnapshot {
    return { sha: '', publishedAt: '', suiteTasks: 0, taskIds: [], rows: [], offline: !!this.offlineError,
      error: this.offlineError ?? '暂无可用的 Octathlon 快照，继续使用项目派单策略。' }
  }

  get(refresh = false): Promise<OctathlonSnapshot> {
    if (this.pending) return this.pending
    const saved = this.cached(), now = Date.now(), age = now - (this.cache?.checkedAt ?? 0)
    if (!refresh && (now < this.retryAt || (saved && age >= 0 && age < maxAge))) return Promise.resolve(saved ?? this.empty())
    return this.pending = this.refresh().finally(() => { this.pending = undefined })
  }

  getForRouting(): OctathlonSnapshot {
    void this.get()
    return this.cached() ?? this.empty()
  }

  private async refresh(): Promise<OctathlonSnapshot> {
    try {
      const { data, snapshot } = await download(this.fetcher)
      const checkedAt = Date.now(), temporary = this.file + '.' + randomUUID() + '.tmp'
      try {
        await writeFile(temporary, JSON.stringify({ checkedAt, sha: snapshot.sha, data }), 'utf8')
        await rename(temporary, this.file)
      } finally { await rm(temporary, { force: true }) }
      this.cache = { checkedAt, snapshot }
      this.offlineError = undefined
      this.retryAt = 0
      return snapshot
    } catch (err) {
      this.offlineError = errorMessage(err)
      this.retryAt = Date.now() + 5 * 60 * 1000
      return this.cached() ?? this.empty()
    }
  }
}
