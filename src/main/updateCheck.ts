import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { UpdateCheckState, UpdateReleaseInfo } from '../shared/types'

const DEFAULT_REPOSITORY_URL = 'git+https://github.com/8ATREX8/Baton.git'
const CACHE_TTL_MS = 6 * 60 * 60 * 1000
const FIRST_RETRY_MS = 5 * 60 * 1000
const MAX_RETRY_MS = 24 * 60 * 60 * 1000
const REQUEST_TIMEOUT_MS = 5000
const GITHUB = 'https://github.com/'
const SLUG = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const SEMVER = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/
const DIGITS = /^\d+$/

interface Semver {
  version: string
  core: [bigint, bigint, bigint]
  prerelease: string[]
}

export function parseSemver(value: string): Semver | null {
  const match = SEMVER.exec(value)
  if (!match || match[0] !== value) return null
  const [, major, minor, patch, pre] = match
  const prerelease = pre?.split('.') ?? []
  if (prerelease.some(id => /^0\d+$/.test(id))) return null
  return { version: value.replace(/^v/, ''), core: [BigInt(major), BigInt(minor), BigInt(patch)], prerelease }
}

function compareParsed(left: Semver, right: Semver): number {
  for (const [index, part] of left.core.entries()) {
    if (part !== right.core[index]) return part < right.core[index] ? -1 : 1
  }
  if (!left.prerelease.length || !right.prerelease.length)
    return Number(!left.prerelease.length) - Number(!right.prerelease.length)
  for (const [index, part] of left.prerelease.entries()) {
    const other = right.prerelease[index]
    if (other === undefined) return 1
    if (part === other) continue
    const numeric = DIGITS.test(part)
    const otherNumeric = DIGITS.test(other)
    if (numeric !== otherNumeric) return numeric ? -1 : 1
    if (numeric && part.length !== other.length) return part.length < other.length ? -1 : 1
    return part < other ? -1 : 1
  }
  return left.prerelease.length < right.prerelease.length ? -1 : 0
}

export function compareSemver(left: string, right: string): number {
  const a = parseSemver(left), b = parseSemver(right)
  if (!a || !b) throw new Error('Invalid semantic version')
  return compareParsed(a, b)
}

function validSlug(slug: string): boolean {
  return SLUG.exec(slug)?.[0] === slug && !slug.includes('..') && !slug.split('/').includes('.')
}

export function parseGitHubRepoSlug(repositoryUrl: string): string | null {
  const url = repositoryUrl.replace(/^git\+/, '')
  if (!url.startsWith(GITHUB)) return null
  const slug = url.slice(GITHUB.length).replace(/\.git$/, '')
  return validSlug(slug) ? slug : null
}

export function validateReleaseUrl(url: unknown, repoSlug: string, tag: string): url is string {
  if (!validSlug(repoSlug) || !parseSemver(tag)) return false
  const prefix = GITHUB + repoSlug + '/releases/tag/'
  return url === prefix + tag || url === prefix + encodeURIComponent(tag)
}

interface SavedState {
  enabled: boolean
  dismissedVersion?: string
  checkedAt?: number
  latest?: UpdateReleaseInfo
  consecutiveFailures: number
  retryAt?: number
  error?: string
}

type UpdateFetcher = (url: string, init: RequestInit) => Promise<Response>

interface UpdateCheckOptions {
  userDataDir: string
  currentVersion: string
  repositoryUrl?: string
  fetcher?: UpdateFetcher
  now?: () => number
  env?: NodeJS.ProcessEnv
  onState?: (state: UpdateCheckState) => void
}

class CheckError extends Error {
  constructor(message: string, readonly headers?: Headers) { super(message) }
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : {}
}

function stableVersion(value: unknown): string | undefined {
  const parsed = typeof value === 'string' ? parseSemver(value) : null
  return parsed && !parsed.prerelease.length ? parsed.version : undefined
}

function timestamp(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function releaseInfo(repoSlug: string, tag: unknown, url: unknown, published: unknown): UpdateReleaseInfo | undefined {
  if (typeof tag !== 'string' || !validateReleaseUrl(url, repoSlug, tag)) return
  const version = stableVersion(tag)
  if (!version) return
  const publishedAt = typeof published === 'string' && /^\d{4}-\d\d-\d\dT/.test(published) &&
    Number.isFinite(Date.parse(published)) ? published : undefined
  return { version, tag, releaseUrl: url, ...(publishedAt && { publishedAt }) }
}

function retryDelay(failures: number, now: number, headers?: Headers): number {
  const exponential = Math.min(CACHE_TTL_MS, FIRST_RETRY_MS * 2 ** (failures - 1))
  const retryAfter = headers?.get('Retry-After') ?? ''
  const retryAfterMs = DIGITS.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - now
  const reset = headers?.get('x-ratelimit-reset') ?? ''
  const resetMs = DIGITS.test(reset) ? Number(reset) * 1000 - now : 0
  return Math.min(MAX_RETRY_MS, Math.max(exponential, retryAfterMs || 0, resetMs))
}

export class UpdateCheckStore {
  private readonly file: string
  private readonly repoSlug: string
  private readonly current: Semver | null
  private readonly fetcher: UpdateFetcher
  private readonly now: () => number
  private readonly env: NodeJS.ProcessEnv
  private saved?: SavedState
  private pending?: { controller: AbortController; result: Promise<UpdateCheckState> }
  private writes?: Promise<void>

  constructor(private readonly options: UpdateCheckOptions) {
    this.file = join(options.userDataDir, 'update-check-v1.json')
    this.repoSlug = parseGitHubRepoSlug(options.repositoryUrl ?? DEFAULT_REPOSITORY_URL) ?? ''
    this.current = parseSemver(options.currentVersion)
    this.fetcher = options.fetcher ?? fetch
    this.now = options.now ?? Date.now
    this.env = options.env ?? process.env
  }

  private read(): SavedState {
    if (this.saved) return this.saved
    let disk: Record<string, unknown> = {}
    try { disk = record(JSON.parse(readFileSync(this.file, 'utf8'))) }
    catch { /* A missing or invalid cache can be rebuilt by the next check. */ }
    const latest = record(disk.latest)
    return this.saved = {
      enabled: disk.enabled !== false,
      dismissedVersion: stableVersion(disk.dismissedVersion),
      checkedAt: timestamp(disk.checkedAt),
      latest: releaseInfo(this.repoSlug, latest.tag, latest.releaseUrl, latest.publishedAt),
      consecutiveFailures: Math.min(32, timestamp(disk.consecutiveFailures) ?? 0),
      retryAt: timestamp(disk.retryAt),
      error: typeof disk.error === 'string' ? disk.error : undefined
    }
  }

  getState(): UpdateCheckState {
    const { enabled, checkedAt, retryAt, dismissedVersion, latest, error } = this.read()
    const envDisabled = this.env.BATON_DISABLE_UPDATE_CHECK === '1'
    const disabled = !enabled || envDisabled
    const newer = !!latest && !!this.current && compareSemver(latest.version, this.current.version) > 0
    const dismissed = newer && !!dismissedVersion && compareSemver(latest.version, dismissedVersion) <= 0
    let status: UpdateCheckState['status'] = 'idle'
    if (disabled) status = 'disabled'
    else if (this.pending) status = 'checking'
    else if (dismissed) status = 'dismissed'
    else if (error) status = 'error'
    else if (newer) status = 'update-available'
    else if (checkedAt !== undefined) status = 'up-to-date'
    return {
      currentVersion: this.options.currentVersion, repoSlug: this.repoSlug, enabled, envDisabled, status,
      checkedAt, nextRetryAt: retryAt, dismissedVersion, latest: latest && { ...latest },
      updateAvailable: !disabled && newer && !dismissed, error
    }
  }

  private emit(): void {
    this.options.onState?.(this.getState())
  }

  private save(update: (current: SavedState) => SavedState, controller?: AbortController): Promise<void> {
    // Derive each update from the last committed state when its turn arrives.
    const write = (this.writes ?? Promise.resolve()).then(async () => {
      if (controller && this.pending?.controller !== controller) return
      const state = update(this.read())
      const temporary = this.file + '.' + randomUUID() + '.tmp'
      let committed = false
      try {
        await mkdir(this.options.userDataDir, { recursive: true })
        await writeFile(temporary, JSON.stringify(state), { encoding: 'utf8', flag: 'wx' })
        await rename(temporary, this.file)
        committed = true
      } finally {
        await rm(temporary, { force: true }).catch(() => {})
        if (committed) this.saved = state
        const finishedCheck = controller !== undefined && this.pending?.controller === controller
        if (finishedCheck) this.pending = undefined
        if (committed || finishedCheck) this.emit()
      }
    })
    const tail = write.catch(() => {}).finally(() => {
      if (this.writes === tail) this.writes = undefined
    })
    this.writes = tail
    return write
  }

  async setEnabled(enabled: boolean): Promise<UpdateCheckState> {
    const cancelled = enabled ? undefined : this.pending
    const write = this.save(current => ({
      ...current, enabled,
      ...(enabled && !current.enabled && { error: undefined, retryAt: undefined, consecutiveFailures: 0 })
    }))
    if (cancelled) {
      this.pending = undefined
      cancelled.controller.abort()
    }
    await this.confirmWrite(write, !!cancelled)
    return this.getState()
  }

  async dismissVersion(version: string | null): Promise<UpdateCheckState> {
    const dismissedVersion = stableVersion(version)
    if (version !== null && !dismissedVersion) throw new Error('Invalid stable release version')
    await this.confirmWrite(this.save(current => ({ ...current, dismissedVersion })))
    return this.getState()
  }

  private async confirmWrite(write: Promise<void>, reconcileOnFailure = false): Promise<void> {
    try { await write }
    catch {
      if (reconcileOnFailure) this.emit()
      throw new Error('Could not save update check preferences')
    }
  }

  check(manual = false): Promise<UpdateCheckState> {
    const state = this.getState()
    if (state.envDisabled) return Promise.resolve(state)
    if (this.pending) return this.pending.result
    if (this.writes) return this.writes.then(() => this.check(manual))
    if (state.status === 'disabled') return Promise.resolve(state)
    const now = this.now()
    if (!manual) {
      if (state.nextRetryAt !== undefined && now < state.nextRetryAt) return Promise.resolve(state)
      if (!state.error && state.checkedAt !== undefined && now >= state.checkedAt && now - state.checkedAt < CACHE_TTL_MS)
        return Promise.resolve(state)
    }

    const controller = new AbortController()
    const result = Promise.resolve().then(() => this.runCheck(controller))
    this.pending = { controller, result }
    this.emit()
    return result
  }

  private async download(signal: AbortSignal): Promise<UpdateReleaseInfo | undefined> {
    const response = await this.fetcher('https://api.github.com/repos/' + this.repoSlug + '/releases/latest', {
      credentials: 'omit', cache: 'no-store', redirect: 'error', signal,
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Baton/' + this.options.currentVersion }
    })
    if (response.status === 404) return
    if (!response.ok) throw new CheckError('GitHub release check failed (HTTP ' + response.status + ')', response.headers)
    let raw: unknown
    try { raw = await response.json() }
    catch { throw new CheckError('Invalid GitHub release response', response.headers) }
    const release = record(raw)
    if (release.draft === true || release.prerelease === true) return
    if (typeof release.tag_name !== 'string') throw new CheckError('Invalid GitHub release tag', response.headers)
    const tag = parseSemver(release.tag_name)
    if (!tag) throw new CheckError('Invalid GitHub release tag', response.headers)
    if (tag.prerelease.length) return
    const latest = releaseInfo(this.repoSlug, release.tag_name, release.html_url, release.published_at)
    if (!latest) throw new CheckError('Invalid GitHub release URL', response.headers)
    return latest
  }

  private async runCheck(controller: AbortController): Promise<UpdateCheckState> {
    if (controller.signal.aborted || this.getState().status === 'disabled') {
      if (this.pending?.controller === controller) this.pending = undefined
      await this.writes
      return this.getState()
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    let update: (current: SavedState) => SavedState
    try {
      if (!this.current || !this.repoSlug) throw new CheckError('Invalid update check configuration')
      const interrupted = new Promise<never>((_resolve, reject) => {
        controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true })
      })
      timer = setTimeout(() => controller.abort(new CheckError('GitHub release check timed out')), REQUEST_TIMEOUT_MS)
      const latest = await Promise.race([interrupted, this.download(controller.signal)])
      const checkedAt = this.now()
      update = current => ({ ...current, latest, checkedAt, consecutiveFailures: 0, retryAt: undefined, error: undefined })
    } catch (error) {
      const failure = error instanceof CheckError ? error : new CheckError('Could not reach GitHub for updates')
      const now = this.now()
      update = current => {
        const consecutiveFailures = Math.min(32, current.consecutiveFailures + 1)
        return {
          ...current, consecutiveFailures,
          retryAt: now + retryDelay(consecutiveFailures, now, failure.headers), error: failure.message
        }
      }
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }

    if (this.pending?.controller === controller) await this.save(update, controller).catch(() => {})
    if (controller.signal.aborted) await this.writes
    return this.getState()
  }
}
