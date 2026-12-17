import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ClaudeLogin, claudeSignedIn } from './claudeLogin'
import { AvailabilityStore } from './quota'

const cli = {id:'work', protocol:'claude-cli', provider:'anthropic', executable:process.execPath, args:['private-profile-argument']}
const api = {id:'api', protocol:'anthropic-api', provider:'anthropic'}
const expired = 'Failed to authenticate: OAuth session expired and could not be refreshed'
let dir: string
let availability: AvailabilityStore | undefined
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'baton-login-')) })
afterEach(() => { availability?.dispose(); rmSync(dir, { recursive:true, force:true }) })

it('reads only confirmed CLI login status from the configured executable and arguments', async () => {
  const script = join(dir,'test status.cjs')
  writeFileSync(script,`const [mode,...args] = process.argv.slice(2)
if (JSON.stringify(args) !== '["auth","status"]') process.exit(3)
console.log(mode === 'unsupported' ? 'Unknown command' : JSON.stringify({loggedIn:mode === 'yes', email:'private'}))
process.exit(mode === 'no' || mode === 'unsupported' ? 1 : 0)`)
  const signal = new AbortController().signal
  const check = (mode: string) => claudeSignedIn({...cli,args:[script,mode]},signal)
  expect(await check('no')).toBe(false)
  expect(await check('yes')).toBe(true)
  expect(await check('unsupported')).toBeUndefined()
  expect(await check('inconsistent')).toBeUndefined()
})

it('preserves an explicit rejection through restarts or stale probes and clears it after verified login', async () => {
  let resolveProbe!: (v:boolean) => void
  const first = new ClaudeLogin(dir, vi.fn(), () => new Promise(resolve => { resolveProbe = resolve }))
  const pending = first.check(cli)
  first.requireLogin(cli)
  resolveProbe(true)
  await pending
  expect(first.row(cli)?.state).toBe('auth-required')
  expect(readFileSync(join(dir,'claude-login-required.json'),'utf8')).not.toContain('private-profile-argument')
  const probe = vi.fn().mockResolvedValue(true)
  let finish!: () => void
  const open = vi.fn(() => new Promise<void>(resolve => { finish = resolve }))
  const restarted = new ClaudeLogin(dir, vi.fn(), probe, open)
  await restarted.check(cli)
  expect(restarted.row(cli)?.state).toBe('auth-required')
  const retry = restarted.login(cli), doubleClick = restarted.login(cli)
  expect(restarted.row(cli)?.state).toBe('authenticating')
  await restarted.check(cli)
  expect(probe).toHaveBeenCalledTimes(1)
  expect(open).toHaveBeenCalledTimes(1)
  finish()
  await Promise.all([retry, doubleClick])
  expect(probe).toHaveBeenCalledTimes(2)
  expect(restarted.row(cli)).toBeUndefined()
  expect(new ClaudeLogin(dir,vi.fn()).row(cli)).toBeUndefined()
})

it('retains login-needed on cancellation and failed verification, ignores other protocols and replaced CLI configurations', async () => {
  const probe = vi.fn().mockResolvedValue(false)
  const open = vi.fn().mockRejectedValueOnce(new Error('private-cli-output')).mockResolvedValue(undefined)
  const login = new ClaudeLogin(dir, vi.fn(), probe, open)
  await login.check(api)
  await expect(login.login(api)).rejects.toThrow('Claude CLI')
  expect(probe).not.toHaveBeenCalled()
  expect(open).not.toHaveBeenCalled()
  await login.check(cli)
  await expect(login.login(cli)).rejects.toThrow('未完成')
  expect(login.row(cli)?.reason).not.toContain('private-cli-output')
  await expect(login.login(cli)).rejects.toThrow('仍需要登录')
  expect(login.row(cli)?.state).toBe('auth-required')
  login.requireLogin(cli)
  expect(new ClaudeLogin(dir,vi.fn()).row({...cli,args:['new-profile']})).toBeUndefined()
  expect(new ClaudeLogin(dir,vi.fn()).row(cli)).toBeUndefined()
})

it('recovers from an external sign-out then sign-in and keeps quota and daily budget independent', async () => {
  const signedIn = join(dir,'signed-in')
  const script = join(dir,'profile.cjs')
  writeFileSync(script,`const ok = require('fs').existsSync(process.argv[2]);console.log(JSON.stringify({loggedIn:ok}));process.exit(ok ? 0 : 1)`)
  const connection = {...cli,args:[script,signedIn]}
  const settings = {activeStrategyId:'balanced',maxParallel:2,repos:{},claudeDailyBudgetUsd:1}
  const store = () => new AvailabilityStore(dir, () => settings, () => 0, undefined, Date.now, () => [connection,api])
  availability = store()
  expect(availability.observeError('work','429 retry-after:300')).toBe(true)
  availability.recordAnalystCost('anthropic',1)
  expect(availability.observeError('work',expired)).toBe(false)
  expect(availability.observeError('api',expired)).toBe(false)
  expect(availability.unavailable('api')?.state).toBe('budget')
  expect(availability.clearBlock('work')[0].state).toBe('auth-required')
  availability.dispose()
  availability = store()
  expect(availability.unavailable('work')?.state).toBe('auth-required')
  await availability.claudeLogin.check(connection)
  writeFileSync(signedIn,'yes')
  availability.dispose()
  availability = store()
  await availability.claudeLogin.check(connection)
  expect(availability.unavailable('work')?.state).toBe('budget')
  settings.claudeDailyBudgetUsd = 2
  expect(availability.unavailable('work')?.state).toBe('rate-limited')
  expect(availability.unavailable('api')).toBeUndefined()
})
