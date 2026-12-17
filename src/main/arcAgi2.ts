import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ARC_AGI_2_SOURCE, arcAgi2Identity, type ArcAgi2Error, type ArcAgi2Row, type ArcAgi2Snapshot } from '../shared/arcAgi2Data'

export const ARC_AGI_2_MAX_AGE = 24 * 60 * 60 * 1000
export const ARC_AGI_2_TIMEOUT = 8000
type Fetcher = (url: string, init: RequestInit) => Promise<Response>
const message = (error: unknown) => error instanceof Error ? error.message : String(error)
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('ARC-AGI-2: expected object')
  return value as Record<string, unknown>
}
function text(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('ARC-AGI-2: invalid ' + field)
  return value
}
function date(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d\d-\d\dT/.test(value) && Number.isFinite(Date.parse(value))
}
function resultsUrl(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null
  try {
    const url = new URL(value, ARC_AGI_2_SOURCE.url)
    return url.protocol === 'https:' ? url.href : null
  } catch { return null }
}

/** Official v2.json schema; allowlist excludes Custom, Refinement and CoT + Synthesis systems. */
export function parseArcAgi2(value: unknown): Pick<ArcAgi2Snapshot, 'updatedAt' | 'rows'> {
  const data = object(value)
  if (data.version !== 'v2' || !date(data.generatedAt) || !Array.isArray(data.datasets) ||
      !data.datasets.some(d => object(d).id === ARC_AGI_2_SOURCE.datasetId) || !Array.isArray(data.evaluations)) {
    throw new Error('ARC-AGI-2: invalid v2 dataset or generatedAt')
  }
  const ids = new Set<string>(), rows: ArcAgi2Row[] = []
  for (const value of data.evaluations) {
    const row = object(value)
    if (row.datasetId !== ARC_AGI_2_SOURCE.datasetId || row.display !== true ||
        (row.modelType !== 'Base LLM' && row.modelType !== 'CoT')) continue
    if (typeof row.modelGroup === 'string' && /(?:human|kaggle|synthesis|ensemble|scaffold|refinement)/i.test(row.modelGroup)) continue
    const id = text(row.modelId, 'modelId')
    if (ids.has(id)) throw new Error('ARC-AGI-2: duplicate modelId ' + id)
    ids.add(id)
    const score = typeof row.score === 'number' && Number.isFinite(row.score) && row.score >= 0 && row.score <= 1 ? row.score * 100 : null
    const cost = row.costPerTask
    rows.push({
      id, ...arcAgi2Identity(id, row.modelType), label: text(row.modelDisplayName, 'modelDisplayName'),
      provider: text(row.providerId, 'providerId'), providerLabel: text(row.providerDisplayName, 'providerDisplayName'),
      modelType: row.modelType, modelGroup: typeof row.modelGroup === 'string' ? row.modelGroup : null,
      score, costPerTaskUsd: typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 ? cost : null,
      resultsUrl: resultsUrl(row.resultsUrl)
    })
  }
  return { updatedAt: data.generatedAt, rows }
}

export class ArcAgi2Store {
  private readonly file: string
  private cache?: { checkedAt: number; data: Pick<ArcAgi2Snapshot, 'updatedAt' | 'rows'> }
  private readDisk = false
  private pending?: Promise<ArcAgi2Snapshot>
  private failure?: ArcAgi2Error
  private retryAt = 0

  constructor(private readonly directory: string, private readonly fetcher: Fetcher = fetch) {
    this.file = join(directory, 'arc-agi-2-v1.json')
  }

  cached(): ArcAgi2Snapshot | undefined {
    if (!this.readDisk) {
      this.readDisk = true
      try {
        const stored = object(JSON.parse(readFileSync(this.file, 'utf8')))
        if (stored.version === 1 && typeof stored.checkedAt === 'number' && stored.checkedAt > 0 && Number.isFinite(new Date(stored.checkedAt).getTime())) {
          this.cache = { checkedAt: stored.checkedAt, data: parseArcAgi2(stored.data) }
        }
      } catch { /* First use or invalid cache: fetch a new verified snapshot. */ }
    }
    if (!this.cache) return
    const age = Date.now() - this.cache.checkedAt
    return { source: ARC_AGI_2_SOURCE, ...this.cache.data, fetchedAt: new Date(this.cache.checkedAt).toISOString(), fromCache: true,
      status: this.failure || age < 0 || age >= ARC_AGI_2_MAX_AGE ? 'stale' : 'ready', ...(this.failure && { error: this.failure }) }
  }

  get(refresh = false): Promise<ArcAgi2Snapshot> {
    if (this.pending) return this.pending
    const saved = this.cached()
    if (!refresh && (saved?.status === 'ready' || Date.now() < this.retryAt)) return Promise.resolve(saved ?? this.empty())
    return this.pending = this.download().finally(() => { this.pending = undefined })
  }

  private empty(): ArcAgi2Snapshot {
    return { source: ARC_AGI_2_SOURCE, updatedAt: null, fetchedAt: null, fromCache: false, status: 'error', rows: [], error: this.failure }
  }

  private async download(): Promise<ArcAgi2Snapshot> {
    const controller = new AbortController()
    let timeout: ReturnType<typeof setTimeout> | undefined
    let stage: ArcAgi2Error['code'] = 'network'
    try {
      const data = await Promise.race([
        (async () => {
          const response = await this.fetcher(ARC_AGI_2_SOURCE.dataUrl, { signal: controller.signal, credentials: 'omit', cache: 'no-store' })
          if (!response.ok) { stage = 'http'; throw new Error('ARC-AGI-2 HTTP ' + response.status) }
          stage = 'parse'
          return await response.json() as unknown
        })(),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => {
            stage = 'timeout'
            reject(new Error('ARC-AGI-2 request timed out'))
            controller.abort()
          }, ARC_AGI_2_TIMEOUT)
        })
      ])
      clearTimeout(timeout)
      const parsed = parseArcAgi2(data), checkedAt = Date.now()
      this.cache = { checkedAt, data: parsed }
      this.failure = undefined
      this.retryAt = 0
      const snapshot: ArcAgi2Snapshot = { source: ARC_AGI_2_SOURCE, ...parsed, fetchedAt: new Date(checkedAt).toISOString(), fromCache: false, status: 'ready' }
      const temporary = this.file + '.' + randomUUID() + '.tmp'
      try {
        await mkdir(this.directory, { recursive: true })
        await writeFile(temporary, JSON.stringify({ version: 1, checkedAt, data }), 'utf8')
        await rename(temporary, this.file)
      } catch (error) {
        snapshot.error = { code: 'cache', message: message(error) }
      } finally { await rm(temporary, { force: true }).catch(() => {}) }
      return snapshot
    } catch (error) {
      this.failure = { code: stage, message: message(error) }
      this.retryAt = Date.now() + 5 * 60 * 1000
      return this.cached() ?? this.empty()
    } finally { if (timeout !== undefined) clearTimeout(timeout) }
  }
}
