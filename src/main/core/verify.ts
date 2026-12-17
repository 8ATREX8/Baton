// Verification helpers.
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { lstat, stat, symlink, unlink } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { Readable } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'
import { promisify, stripVTControlCharacters } from 'node:util'
import { createCheckDiagnosticCollector, type CheckFailureDiagnostics } from '../../shared/checkDiagnostics'

const exec = promisify(execFile)

/** Capture the shell's lifetime: background children can keep its pipes open after exit. */
export function windowsTreeKiller(child: ChildProcess, startedAt: number) {
  let exitedAt: number | undefined
  child.once('exit', () => { exitedAt = Date.now() })
  return async () => {
    if (!child.pid) return
    const system32 = join(process.env.SystemRoot!, 'System32')
    const options = { windowsHide: true }
    if (exitedAt === undefined) {
      try {
        await exec(join(system32, 'taskkill.exe'), ['/pid', String(child.pid), '/T', '/F'], options)
        return
      } catch { /* WMI access can be denied in restricted Windows sessions. */ }
      if (child.exitCode === null && child.signalCode === null) child.kill()
    }
    // Counters retain the creator PID even after the shell exits. Match direct
    // children by birth time as well, since Windows can reuse the shell's PID.
    const script = `
      $ErrorActionPreference = 'Stop'
      $table = [Diagnostics.PerformanceCounterCategory]::new('Process').ReadCategory()
      function Stop-Children($parentId, $since, $until) {
        foreach ($entry in $table['Creating Process ID'].Values) {
          if ($entry.RawValue -ne $parentId) { continue }
          $id = $table['ID Process'][$entry.InstanceName].RawValue
          $sub = Get-Process -Id $id -ErrorAction SilentlyContinue
          if (!$sub) { continue }
          $born = ([DateTimeOffset]$sub.StartTime).ToUnixTimeMilliseconds()
          if ($born -lt $since -or $born -gt $until) { continue }
          Stop-Children $id $born ([long]::MaxValue)
          Stop-Process -InputObject $sub -Force -ErrorAction SilentlyContinue
        }
      }
      Stop-Children ${child.pid} ${startedAt} ${exitedAt ?? Date.now()}`
    try {
      await exec(join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
        ['-NoProfile', '-NonInteractive', '-Command', script], options)
    } catch (error) {
      child.stdout?.destroy()
      child.stderr?.destroy()
      throw error
    }
  }
}

export interface CheckResult {
  environment?: boolean
  ok: boolean
  output: string // combined stdout+stderr, last 4000 chars
  assertion?: string // a reported assertion can precede a long test-runner footer
  diagnostics?: CheckFailureDiagnostics
  timedOut: boolean
}

// cmd /c can report a missing executable as exit 1 instead of 9009. Match only
// the shell's opening diagnostic, never a mention in a test report or on stdout.
function missingCommand(head: Buffer) {
  const diagnostic = /^'[^'\r\n]+' (?:is not recognized as an internal or external command|不是内部或外部命令)/i
  const text = head.toString('utf8')
  if (diagnostic.test(text)) return true
  if (!text.startsWith("'") || !text.includes('\uFFFD')) return false
  // A Chinese Windows console can emit this single message in the OEM codepage.
  try { return diagnostic.test(new TextDecoder('gbk').decode(head)) } catch { return false }
}

/** Run the user's configured check command (e.g. "npm test") in cwd through cmd.exe. Kill the whole tree on timeout/abort. */
export async function runCheck(cwd: string, command: string, signal: AbortSignal, timeoutMs = 10 * 60_000): Promise<CheckResult> {
  let output = ''
  let timedOut = false
  if (signal.aborted) return { ok: false, output, timedOut }
  function append(text: string) {
    output = (output + text).slice(-4000)
  }
  let assertion: string | undefined
  let spawnFailure = false
  const collector = createCheckDiagnosticCollector()
  let stderrHead = Buffer.alloc(0)
  function capture(stream: Readable, stderr = false) {
    const decoder = new StringDecoder('utf8')
    let pending = ''
    function checkLine(line: string) {
      collector.feedLine(line)
      const text = stripVTControlCharacters(line.slice(0, 1500)).trim()
      if (/^(?:Error:\s*)?spawn(?:\s+.+)?\s+(?:EACCES|EPERM|ENOENT)\s*$/i.test(text)) spawnFailure = true
      if (/^(?:AssertionError\b|Error\s*\[ERR_ASSERTION\]|Assertion failed\b)/i.test(text)) assertion ??= text
    }
    stream.on('data', (bytes: Buffer) => {
      if (stderr && stderrHead.length < 512)
        stderrHead = Buffer.concat([stderrHead, bytes.subarray(0,512-stderrHead.length)])
      const chunk = decoder.write(bytes)
      append(chunk)
      const lines = (pending + chunk).split(/[\r\n]/)
      pending = lines.pop()!.slice(0, 1500)
      for (const line of lines) checkLine(line)
    }).once('end', () => {
      const tail = decoder.end()
      append(tail)
      checkLine(pending + tail)
    })
  }
  try {
    const cmd = join(process.env.SystemRoot!, 'System32', 'cmd.exe')
    const startedAt = Date.now()
    const child = spawn(cmd, ['/d', '/s', '/c', '"' + command + '"'], {
      cwd, windowsVerbatimArguments: true, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']
    })
    capture(child.stdout)
    capture(child.stderr,true)
    const killTree = windowsTreeKiller(child, startedAt)
    let stopping: Promise<void> | undefined
    function stop() {
      clearTimeout(timer)
      signal.removeEventListener('abort', stop)
      stopping = killTree().catch(error => append(String(error)))
    }
    const timer = setTimeout(() => {
      timedOut = true
      stop()
    }, timeoutMs)
    signal.addEventListener('abort', stop, { once: true })
    try {
      const [code] = await once(child, 'close')
      await stopping
      const missing = code === 1 && missingCommand(stderrHead)
      if (missing) append('\n未找到宿主检查命令，请核对项目检查设置和 PATH。')
      const environment = code === 9009 || spawnFailure || missing
      const ok = code === 0 && !timedOut && !signal.aborted
      const diagnostics = !ok && !signal.aborted ? collector.finish() : undefined
      return { ok, output, timedOut, ...(!ok && assertion ? {assertion} : {}), ...(diagnostics ? {diagnostics} : {}), ...(environment && {environment:true}) }
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', stop)
    }
  } catch (error) {
    append(String(error))
    return { ok: false, output, timedOut, environment:true }
  }
}

/** Junction repoPath/node_modules into worktreePath/node_modules, only if it exists in the repo AND git ignores it there.
 *  Returns true if a link was created. */
export async function linkDeps(repoPath: string, worktreePath: string): Promise<boolean> {
  const target = resolve(repoPath, 'node_modules')
  try {
    if (!(await stat(target)).isDirectory()) return false
    // Trailing slash: the dir doesn't exist in the worktree yet, so a dir-only rule like "node_modules/" only matches this form.
    await exec('git', ['check-ignore', '-q', 'node_modules/'], { cwd: worktreePath, windowsHide: true })
    // symlink fails atomically if another caller already created this entry.
    await symlink(target, join(worktreePath, 'node_modules'), 'junction')
    return true
  } catch {
    return false
  }
}

/** Remove the junction created by linkDeps. Must NEVER delete the target's contents. Safe if absent. */
export async function unlinkDeps(worktreePath: string): Promise<void> {
  const path = join(worktreePath, 'node_modules')
  try {
    if ((await lstat(path)).isSymbolicLink()) await unlink(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}
