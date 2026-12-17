import { mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { UpdateCheckState } from '../shared/types'
import { compareSemver, parseGitHubRepoSlug, parseSemver, UpdateCheckStore, validateReleaseUrl } from './updateCheck'

vi.mock(import('node:fs/promises'), async importOriginal => {
  const fs = await importOriginal()
  return { ...fs, rename: vi.fn(fs.rename) }
})

const HOUR = 60 * 60 * 1000
const START = Date.UTC(2026, 10, 1)
const REPO = '8ATREX8/Baton'
const RELEASE = 'https://github.com/' + REPO + '/releases/tag/'
const API = 'https://api.github.com/repos/' + REPO + '/releases/latest'

function release(tag = 'v0.2.0', extra: Record<string, unknown> = {}): Response {
  return Response.json({
    tag_name: tag, html_url: RELEASE + tag, draft: false, prerelease: false,
    published_at: '2026-10-30T01:02:03Z', ...extra
  })
}

describe('strict versions and GitHub release URLs', () => {
  it.each(['01.2.3', '1.02.3', '1.2', '1.2.3.4', 'v1.2.3-', 'v1.2.3-01', '1.2.3-alpha..one',
    '1.2.3+', '1.2.3+foo.', ' 1.2.3', '1.2.3\n'])('rejects invalid SemVer %j', version => {
    expect(parseSemver(version)).toBeNull()
  })

  it('follows SemVer precedence, including large numbers and build metadata', () => {
    const versions = ['alpha', 'alpha.1', 'alpha.beta', 'beta', 'beta.2', 'beta.11', 'rc.1']
      .map(suffix => '1.0.0-' + suffix).concat('1.0.0')
    for (let index = 1; index < versions.length; index++) {
      expect(compareSemver(versions[index - 1], versions[index])).toBe(-1)
      expect(compareSemver(versions[index], versions[index - 1])).toBe(1)
    }
    expect(parseSemver('v1.2.3+001')?.version).toBe('1.2.3+001')
    expect(compareSemver('v1.2.3+001', '1.2.3+002')).toBe(0)
    expect(compareSemver('9007199254740993.0.0', '9007199254740992.0.0')).toBe(1)
    expect(compareSemver('1.2.3-9999999999999999999', '1.2.3-10000000000000000000')).toBe(-1)
    expect(() => compareSemver('broken', '1.0.0')).toThrow()
  })

  it('accepts exact GitHub repository and tag paths and rejects URL normalization tricks', () => {
    expect(parseGitHubRepoSlug('git+https://github.com/' + REPO + '.git')).toBe(REPO)
    expect(parseGitHubRepoSlug('https://github.com/a-b/c_d.e')).toBe('a-b/c_d.e')
    for (const value of ['http://github.com/a/b', 'https://github.com:443/a/b', 'https://github.com@elsewhere/a/b',
      'https://github.com/a/../b', 'https://github.com/a/..x', 'https://github.com/a/b.git?x=1',
      'https://github.com/a/%62', 'https://github.com/a/b.git\n']) expect(parseGitHubRepoSlug(value)).toBeNull()
    expect(validateReleaseUrl(RELEASE + 'v1.0.0', REPO, 'v1.0.0')).toBe(true)
    expect(validateReleaseUrl(RELEASE + 'v1.0.0%2Bbuild', REPO, 'v1.0.0+build')).toBe(true)
    for (const url of [RELEASE + 'v1.0.0?', RELEASE + 'v1.0.0#', RELEASE + 'v1.0.0/',
      RELEASE + '1.0.0', RELEASE + '%761.0.0', RELEASE + 'v1.0.0\n',
      'https://github.com:443/' + REPO + '/releases/tag/v1.0.0',
      'https://user@github.com/' + REPO + '/releases/tag/v1.0.0',
      'https://github.com/' + REPO + '/releases/./tag/v1.0.0',
      'https://github.com.evil.invalid/' + REPO + '/releases/tag/v1.0.0',
      'https://github.com/somewhere/else/releases/tag/v1.0.0']) {
      expect(validateReleaseUrl(url, REPO, 'v1.0.0')).toBe(false)
    }
  })
})

describe('offline release checks', () => {
  let userDataDir: string
  let time: number
  const now = () => time
  const cacheName = 'update-check-v1.json'

  beforeEach(async () => {
    userDataDir = await mkdtemp(join(tmpdir(), 'baton-update-check-'))
    time = START
  })
  afterEach(async () => {
    vi.useRealTimers()
    vi.mocked(rename).mockReset()
    await rm(userDataDir, { recursive: true, force: true })
  })

  function store(fetcher: typeof fetch, options: Partial<ConstructorParameters<typeof UpdateCheckStore>[0]> = {}) {
    return new UpdateCheckStore({ userDataDir, currentVersion: '0.1.0', fetcher, now, env: {}, ...options })
  }

  it('sends a single anonymous request, publishes progress and persists a verified release', async () => {
    const fetcher = vi.fn(async () => release())
    const onState = vi.fn<(state: UpdateCheckState) => void>()
    const updater = store(fetcher, { onState })
    expect(updater.getState()).toMatchObject({ status: 'idle', currentVersion: '0.1.0', repoSlug: REPO })
    const pending = updater.check()
    expect(updater.check(true)).toBe(pending)
    expect(updater.getState().status).toBe('checking')
    expect(await pending).toMatchObject({
      status: 'update-available', updateAvailable: true, checkedAt: START,
      latest: { tag: 'v0.2.0', version: '0.2.0', releaseUrl: RELEASE + 'v0.2.0', publishedAt: '2026-10-30T01:02:03Z' }
    })
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(API, {
      credentials: 'omit', cache: 'no-store', redirect: 'error', signal: expect.any(AbortSignal),
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Baton/0.1.0' }
    })
    expect(onState.mock.calls.map(([state]) => state.status)).toEqual(['checking', 'update-available'])
    expect(await readdir(userDataDir)).toEqual([cacheName])
    const disk = JSON.parse(await readFile(join(userDataDir, cacheName), 'utf8'))
    expect(disk).toMatchObject({ enabled: true, consecutiveFailures: 0, checkedAt: START, latest: { version: '0.2.0' } })
    expect(store(fetcher).getState()).toEqual(updater.getState())
  })

  it('throttles automatic checks for six hours including after restart, and allows a manual refresh', async () => {
    const fetcher = vi.fn(async () => release())
    await store(fetcher).check()
    time += 6 * HOUR - 1
    const reopened = store(fetcher)
    expect((await reopened.check()).checkedAt).toBe(START)
    expect(fetcher).toHaveBeenCalledTimes(1)
    time++
    expect((await reopened.check()).checkedAt).toBe(time)
    expect((await reopened.check(true)).checkedAt).toBe(time)
    expect(fetcher).toHaveBeenCalledTimes(3)
  })

  it('records a quiet negative result for 404 and discards the old release', async () => {
    const fetcher = vi.fn(async () => release())
    const updater = store(fetcher)
    await updater.check()
    fetcher.mockResolvedValueOnce(new Response(null, { status: 404 }))
    time++
    expect(await updater.check(true)).toMatchObject({
      checkedAt: time, status: 'up-to-date', latest: undefined, error: undefined, updateAvailable: false
    })
    expect((await updater.check()).status).toBe('up-to-date')
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['draft', () => release('v1.0.0', { draft: true })],
    ['GitHub prerelease flag', () => release('v1.0.0', { prerelease: true })],
    ['prerelease tag', () => release('v1.0.0-rc.1')],
    ['equal precedence', () => release('v0.1.0+build')],
    ['older version', () => release('v0.0.9')]
  ] as const)('reports no update for %s', async (_label, response) => {
    expect(await store(vi.fn(async () => response())).check()).toMatchObject({
      status: 'up-to-date', checkedAt: START, updateAvailable: false, error: undefined
    })
  })

  it('offers the stable version to a local prerelease and rejects invalid release data', async () => {
    const fetcher = vi.fn(async () => release('v0.2.0'))
    const updater = store(fetcher, { currentVersion: '0.2.0-rc.1' })
    expect((await updater.check()).status).toBe('update-available')
    fetcher.mockResolvedValueOnce(release('v0.3.0', { html_url: RELEASE + 'v0.2.0' }))
    expect(await updater.check(true)).toMatchObject({ status: 'error', latest: { version: '0.2.0' } })
    fetcher.mockResolvedValueOnce(release('v01.3.0'))
    expect((await updater.check(true)).error).toBe('Invalid GitHub release tag')
    fetcher.mockResolvedValueOnce(new Response('invalid JSON'))
    expect((await updater.check(true)).error).toBe('Invalid GitHub release response')
    expect(await updater.dismissVersion('0.2.0')).toMatchObject({ status: 'dismissed', updateAvailable: false })
  })

  it('persists exponential backoff and resets it on a successful check', async () => {
    const fetcher = vi.fn<typeof fetch>().mockRejectedValue(new Error('private fetch details'))
    const updater = store(fetcher)
    expect(await updater.check()).toMatchObject({
      status: 'error', error: 'Could not reach GitHub for updates', nextRetryAt: time + 5 * 60_000
    })
    time += 5 * 60_000 - 1
    expect((await store(fetcher).check()).status).toBe('error')
    expect(fetcher).toHaveBeenCalledTimes(1)
    time++
    expect((await store(fetcher).check()).nextRetryAt).toBe(time + 10 * 60_000)
    fetcher.mockResolvedValueOnce(new Response(null, { status: 404 }))
    const reopened = store(fetcher)
    expect(await reopened.check(true)).toMatchObject({ status: 'up-to-date', nextRetryAt: undefined })
    expect((await reopened.check(true)).nextRetryAt).toBe(time + 5 * 60_000)
  })

  it('clears persisted errors and backoff when re-enabled and permits an automatic retry', async () => {
    const fetcher = vi.fn<typeof fetch>().mockRejectedValue(new Error('network unavailable'))
    const updater = store(fetcher)
    await updater.check()
    expect(await updater.check(true)).toMatchObject({
      status: 'error', error: 'Could not reach GitHub for updates', nextRetryAt: START + 10 * 60_000
    })

    await updater.setEnabled(false)
    expect(await updater.setEnabled(true)).toMatchObject({
      status: 'idle', enabled: true, error: undefined, nextRetryAt: undefined
    })
    expect(JSON.parse(await readFile(join(userDataDir, cacheName), 'utf8'))).toEqual({
      enabled: true, consecutiveFailures: 0
    })
    expect(await updater.check()).toMatchObject({ status: 'error', nextRetryAt: START + 5 * 60_000 })
    expect(fetcher).toHaveBeenCalledTimes(3)
  })

  it('uses the larger server retry hint and caps backoff', async () => {
    const fetcher = vi.fn(async () => new Response(null, { status: 429 }))
    const updater = store(fetcher)
    fetcher.mockResolvedValueOnce(new Response(null, { status: 403, headers: {
      'Retry-After': '1200', 'x-ratelimit-reset': String((time + HOUR) / 1000)
    } }))
    expect((await updater.check()).nextRetryAt).toBe(time + HOUR)
    expect((await updater.check()).nextRetryAt).toBe(time + HOUR)
    expect(fetcher).toHaveBeenCalledTimes(1)
    fetcher.mockResolvedValueOnce(new Response(null, { status: 429, headers: {
      'Retry-After': new Date(time + 2 * HOUR).toUTCString()
    } }))
    expect((await updater.check(true)).nextRetryAt).toBe(time + 2 * HOUR)
    fetcher.mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '99999999' } }))
    expect((await updater.check(true)).nextRetryAt).toBe(time + 24 * HOUR)
    for (let attempt = 0; attempt < 10; attempt++) await updater.check(true)
    expect(updater.getState().nextRetryAt).toBe(time + 6 * HOUR)
  })

  it('aborts at exactly five seconds even if the fetcher never resolves', async () => {
    vi.useFakeTimers()
    const fetcher = vi.fn<typeof fetch>().mockImplementation(() => new Promise(() => {}))
    const updater = store(fetcher)
    const result = updater.check()
    await vi.advanceTimersByTimeAsync(4999)
    const signal = fetcher.mock.calls[0][1]?.signal
    expect(signal?.aborted).toBe(false)
    expect(updater.getState().status).toBe('checking')
    await vi.advanceTimersByTimeAsync(1)
    expect(signal?.aborted).toBe(true)
    expect(await result).toMatchObject({ status: 'error', error: 'GitHub release check timed out' })
  })

  it('does no network I/O when disabled, including after reopening and via manual checks', async () => {
    const fetcher = vi.fn(async () => release())
    const updater = store(fetcher, { env: { BATON_DISABLE_UPDATE_CHECK: '1' } })
    expect(await updater.check(true)).toMatchObject({
      enabled: true, envDisabled: true, status: 'disabled', updateAvailable: false
    })
    await updater.setEnabled(false)
    const reopened = store(fetcher)
    expect(await reopened.check()).toMatchObject({ enabled: false, envDisabled: false, status: 'disabled' })
    expect((await reopened.check(true)).status).toBe('disabled')
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('cancels an in-flight check on disable and prevents old results from replacing preferences', async () => {
    const fetcher = vi.fn<typeof fetch>(() => new Promise(() => {}))
    const updater = store(fetcher)
    const pending = updater.check()
    await Promise.resolve()
    await updater.setEnabled(false)
    expect(fetcher.mock.calls[0][1]?.signal?.aborted).toBe(true)
    expect(await pending).toMatchObject({ status: 'disabled', error: undefined, checkedAt: undefined })
    await Promise.all([updater.dismissVersion('v0.2.0'), updater.setEnabled(true)])
    fetcher.mockResolvedValueOnce(release())
    expect(await updater.check(true)).toMatchObject({ status: 'dismissed', updateAvailable: false, enabled: true })
    expect(store(fetcher).getState()).toMatchObject({ status: 'dismissed', dismissedVersion: '0.2.0' })
  })

  it.each([
    ['disabling', (updater: UpdateCheckStore) => updater.setEnabled(false)],
    ['dismissing', (updater: UpdateCheckStore) => updater.dismissVersion('0.2.0')]
  ] as const)('preserves state, pushes and disk when %s cannot be saved', async (_label, change) => {
    const fetcher = vi.fn(async () => release())
    const onState = vi.fn<(state: UpdateCheckState) => void>()
    const updater = store(fetcher, { onState })
    const persisted = await updater.check()
    const cache = join(userDataDir, cacheName)
    const initialDisk = await readFile(cache, 'utf8')
    onState.mockClear()
    vi.mocked(rename).mockRejectedValueOnce(new Error('injected rename failure'))

    const result = change(updater)
    const beforeWrite = updater.getState()
    await expect(result).rejects.toThrow('Could not save update check preferences')
    expect(beforeWrite).toEqual(persisted)
    expect(updater.getState()).toEqual(persisted)
    expect(onState).not.toHaveBeenCalled()
    expect(await readFile(cache, 'utf8')).toBe(initialDisk)
    expect(await readdir(userDataDir)).toEqual([cacheName])
    expect(store(fetcher).getState()).toEqual(persisted)
  })

  it('aborts immediately and pushes persisted state when a disable cannot be saved', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(release())
      .mockImplementation(() => new Promise(() => {}))
    const onState = vi.fn<(state: UpdateCheckState) => void>()
    const updater = store(fetcher, { onState })
    const persisted = await updater.check()
    const cache = join(userDataDir, cacheName)
    const initialDisk = await readFile(cache, 'utf8')
    onState.mockClear()

    const pending = updater.check(true)
    await Promise.resolve()
    vi.mocked(rename).mockRejectedValueOnce(new Error('injected rename failure'))
    const disabling = updater.setEnabled(false)
    expect(fetcher.mock.calls[1][1]?.signal?.aborted).toBe(true)
    await expect(disabling).rejects.toThrow('Could not save update check preferences')
    expect(await pending).toEqual(persisted)
    expect(updater.getState()).toEqual(persisted)
    expect(onState.mock.calls.map(([state]) => state)).toEqual([
      { ...persisted, status: 'checking' }, persisted
    ])
    expect(await readFile(cache, 'utf8')).toBe(initialDisk)
  })

  it('preserves the previous cached result and accepts subsequent writes after a check cannot be saved', async () => {
    const fetcher = vi.fn(async () => release())
    const onState = vi.fn<(state: UpdateCheckState) => void>()
    const updater = store(fetcher, { onState })
    const persisted = await updater.check()
    onState.mockClear()
    fetcher.mockResolvedValueOnce(release('v0.3.0'))
    vi.mocked(rename).mockRejectedValueOnce(new Error('injected rename failure'))

    expect(await updater.check(true)).toEqual(persisted)
    expect(onState.mock.calls.map(([state]) => state)).toEqual([
      { ...persisted, status: 'checking' }, persisted
    ])
    expect(store(fetcher).getState()).toEqual(persisted)
    expect(await updater.dismissVersion('0.2.0')).toMatchObject({ status: 'dismissed' })
    expect(store(fetcher).getState()).toEqual(updater.getState())
  })

  it('suppresses dismissed versions through restart, then offers higher stable releases', async () => {
    const fetcher = vi.fn(async () => release())
    const updater = store(fetcher)
    await updater.check()
    await updater.dismissVersion('v0.2.0+local')
    const reopened = store(fetcher)
    expect((await reopened.check()).status).toBe('dismissed')
    fetcher.mockResolvedValueOnce(release('0.1.8'))
    expect((await reopened.check(true)).status).toBe('dismissed')
    fetcher.mockResolvedValueOnce(release('v0.2.1'))
    expect(await reopened.check(true)).toMatchObject({ status: 'update-available', updateAvailable: true })
    await reopened.dismissVersion('0.2.1')
    expect((await reopened.dismissVersion(null)).status).toBe('update-available')
    await expect(reopened.dismissVersion('0.2.1-rc.1')).rejects.toThrow()
  })

  it('drops unverified cache metadata and refuses to fetch for invalid repository or version inputs', async () => {
    await writeFile(join(userDataDir, cacheName), JSON.stringify({
      latest: { tag: 'v1.0.0', version: '1.0.0', releaseUrl: 'https://example.invalid' }
    }))
    const fetcher = vi.fn(async () => release())
    expect(store(fetcher).getState().latest).toBeUndefined()
    expect((await store(fetcher, { repositoryUrl: 'https://example.invalid/a/b' }).check(true)).status).toBe('error')
    expect((await store(fetcher, { currentVersion: 'unvalidated' }).check(true)).status).toBe('error')
    expect(fetcher).not.toHaveBeenCalled()
  })
})
