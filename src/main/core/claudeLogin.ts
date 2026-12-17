import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { ModelConnection } from '../../shared/types'
import { claudeLoginRequired } from '../../shared/claudeAuth'
import { command } from './agents/command'

type Connection = Pick<ModelConnection, 'id' | 'executable' | 'args'> & { protocol?: string }
type LoginState = 'auth-required' | 'authenticating'
type Session = {
  config: string; state?: LoginState; reason?: string; rejected: boolean
  checkedAt?: number; probe?: Promise<void>; login?: Promise<void>; revision: number
}

// Claude returns JSON and exit code 1 when signed out. Only keep its boolean,
// never send the CLI's account details or unfiltered diagnostics to the UI.
export async function claudeSignedIn(c: Connection, signal: AbortSignal): Promise<boolean | undefined> {
  try {
    const { file, args } = command('claude', ['auth', 'status'], c)
    return await new Promise(resolve => {
      execFile(file, args, { cwd:tmpdir(), windowsHide:true, encoding:'utf8', timeout:10000, maxBuffer:65536, signal }, (error, stdout) => {
        try {
          const { loggedIn } = JSON.parse(stdout)
          resolve(loggedIn === true && !error ? true : loggedIn === false && error?.code === 1 ? false : undefined)
        } catch { resolve(undefined) }
      })
    })
  } catch { return undefined }
}

const exec = promisify(execFile)
async function openLogin(c: Connection, signal: AbortSignal) {
  const { file, args } = command('claude', ['auth', 'login'], c)
  const options = { cwd:tmpdir(), windowsHide:true, signal }
  if (process.platform !== 'win32') {
    await exec(file, args, options)
    return
  }
  // The official CLI can ask for a browser code. Launch it in its own visible
  // console, passing the executable and literal Windows argv as data.
  const argv = args.map(arg => '"' + arg.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, '$&$&') + '"').join(' ')
  const launcher = join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const script = "$ErrorActionPreference='Stop'; $exe=$env:BATON_LOGIN_EXE; $argv=$env:BATON_LOGIN_ARGV; " +
    "Remove-Item Env:BATON_LOGIN_EXE,Env:BATON_LOGIN_ARGV; " +
    "$p=Start-Process -FilePath $exe -ArgumentList $argv -WindowStyle Normal -PassThru; " +
    "$null=$p.Handle; $p.WaitForExit(); if ($null -eq $p.ExitCode) { exit 1 }; exit $p.ExitCode"
  await exec(launcher, ['-NoProfile', '-NonInteractive', '-Command', script], {
    ...options, env:{ ...process.env, BATON_LOGIN_EXE:file, BATON_LOGIN_ARGV:argv }
  })
}

export class ClaudeLogin {
  private readonly sessions = new Map<string, Session>()
  private readonly stop = new AbortController()
  private readonly file: string
  private rejected: Record<string, { config: string; signedOut: boolean }>

  constructor(dataDir: string, private changed: () => void, private status = claudeSignedIn, private open = openLogin, private now = Date.now) {
    this.file = join(dataDir, 'claude-login-required.json')
    try { this.rejected = JSON.parse(readFileSync(this.file, 'utf8')) }
    catch { this.rejected = {} }
  }

  private record(id: string, marker?: { config: string; signedOut: boolean }) {
    const prior = this.rejected[id]
    if (prior?.config === marker?.config && prior?.signedOut === marker?.signedOut) return
    if (marker) this.rejected[id] = marker
    else delete this.rejected[id]
    writeFileSync(this.file + '.tmp', JSON.stringify(this.rejected), { mode:0o600 })
    renameSync(this.file + '.tmp', this.file)
  }

  private session(c: Connection): Session {
    const config = createHash('sha256').update(JSON.stringify([c.executable ?? '', c.args ?? []])).digest('hex')
    let entry = this.sessions.get(c.id)
    if (!entry || entry.config !== config) {
      const saved = this.rejected[c.id]
      if (saved && saved.config !== config) this.record(c.id)
      const invalid = saved?.config === config
      entry = { config, rejected:invalid && !saved.signedOut, revision:0,
        state:invalid ? 'auth-required' : undefined, reason:invalid ? claudeLoginRequired : undefined }
      this.sessions.set(c.id, entry)
    }
    return entry
  }

  row(c: Connection) {
    if (c.protocol !== 'claude-cli') return
    const {state, reason} = this.session(c)
    if (state) return { state, reason, until:undefined }
  }

  requireLogin(c: Connection) {
    if (c.protocol !== 'claude-cli') return
    const s = this.session(c)
    if (s.login) return
    s.revision++
    s.checkedAt = undefined
    s.rejected = true
    s.state = 'auth-required'
    s.reason = claudeLoginRequired
    this.record(c.id, { config:s.config, signedOut:false })
    this.changed()
  }

  async check(c: Connection) {
    if (c.protocol !== 'claude-cli') { this.forget(c.id); return }
    const s = this.session(c)
    if (s.login || s.probe) return s.probe
    if (!s.state && s.checkedAt !== undefined && this.now() - s.checkedAt < 5000) return
    s.checkedAt = this.now()
    const revision = s.revision
    s.probe = this.status(c, this.stop.signal).then(signedIn => {
      if (this.sessions.get(c.id) !== s || s.revision !== revision || signedIn === undefined) return
      // Some CLI versions report cached credentials as signed in just after an
      // OAuth rejection. A verified sign-out → sign-in or a fresh login clears it.
      if (!signedIn && s.rejected) {
        s.rejected = false
        this.record(c.id, { config:s.config, signedOut:true })
      }
      if (signedIn && s.rejected) return
      if (signedIn) this.record(c.id)
      s.state = signedIn ? undefined : 'auth-required'
      s.reason = signedIn ? undefined : claudeLoginRequired
      this.changed()
    }).finally(() => { s.probe = undefined })
    return s.probe
  }

  async login(c: Connection | undefined) {
    if (c?.protocol !== 'claude-cli') throw new Error('请选择 Claude CLI 连接')
    const s = this.session(c)
    if (s.login) return s.login
    if (s.state !== 'auth-required') throw new Error('此连接当前无需登录')
    s.revision++
    s.state = 'authenticating'
    s.reason = '请在 Claude 登录窗口完成授权'
    s.login = (async () => {
      try {
        await this.open(c, this.stop.signal).catch(() => { throw new Error('Claude 登录未完成，请点击「需要登录」重试') })
        const signedIn = await this.status(c, this.stop.signal)
        if (signedIn !== true) throw new Error(signedIn === false ? 'Claude 仍需要登录，请重新打开登录窗口并完成授权' : '无法确认 Claude CLI 登录状态，请检查连接后重试')
        if (this.sessions.get(c.id) === s) this.record(c.id)
        s.state = undefined
        s.reason = undefined
        s.rejected = false
      } catch (error) {
        s.state = 'auth-required'
        s.reason = error instanceof Error ? error.message : claudeLoginRequired
        throw error
      } finally {
        s.login = undefined
        s.checkedAt = this.now()
        this.changed()
      }
    })()
    this.changed()
    return s.login
  }

  forget(id: string) { this.sessions.delete(id); this.record(id) }
  dispose() { this.stop.abort() }
}
