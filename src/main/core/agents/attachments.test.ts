import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AgentEvent, ModelConnection } from '../../../shared/types'
import { prepareAttachments } from '../../attachments'
import { runAgent } from './index'

const spawn = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', async orig => ({ ...await orig<typeof import('node:child_process')>(), spawn }))
vi.mock('node:os', async orig => ({ ...await orig<typeof import('node:os')>(), homedir: () => cwd }))
let cwd: string
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'baton-cli-input-'))
  vi.stubEnv('GEMINI_CLI_HOME', cwd)
  vi.stubEnv('GEMINI_CLI_SYSTEM_SETTINGS_PATH', join(cwd, 'settings.json'))
  vi.stubEnv('GEMINI_CLI_SYSTEM_DEFAULTS_PATH', join(cwd, 'defaults.json'))
  spawn.mockReset()
})
afterEach(() => { vi.unstubAllEnvs(); rmSync(cwd, { recursive: true, force: true }) })

it.each(['codex-cli', 'claude-cli', 'gemini-cli', 'antigravity-cli', 'jsonl-cli'] as const)('gives %s readable scoped files and removes them on exit', async protocol => {
  const attachments = prepareAttachments([
    { name: '截 图.png', data: Buffer.from('89504e470d0a1a0a', 'hex'), sourceUrl: 'https://docs.example/source' },
    { name: 'notes.txt', data: Buffer.from('file contents') }
  ])
  const connection: ModelConnection = { id: 'test', name: 'Test', provider: 'test', protocol, tierCount: 1,
    executable: 'fixture', models: [{ id: 'chosen', label: 'Chosen', level: 'single', enabled: true,
      reasoning: protocol === 'gemini-cli' ? undefined : { model: 'base', effort: 'high' } }] }
  let prompt = '', files: { name: string; path: string }[] = [], copies: Buffer[] = [], ignored = false
  spawn.mockImplementation((_file, _args) => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() })
    child.stdin.on('data', chunk => { prompt += chunk.toString() })
    child.stdin.on('end', () => {
      if (protocol === 'jsonl-cli') {
        files = JSON.parse(prompt).attachments
        child.stdout.end('{"type":"result","value":"ok"}\n')
      } else {
        if (protocol === 'antigravity-cli') prompt = JSON.parse(prompt).message.content
        files = JSON.parse(prompt.split('\n').at(-1)!)
        child.stdout.end(protocol === 'gemini-cli' ? '{"type":"result","status":"success"}\n' :
          protocol === 'antigravity-cli' ? '{"event":"result","result":{"status":"SUCCESS","response":"ok"}}\n' : '')
      }
      copies = files.map(f => readFileSync(resolve(cwd, f.path)))
      ignored = existsSync(resolve(cwd, dirname(files[0].path), '.gitignore'))
      child.stderr.end()
      child.emit('close', 0)
    })
    return child
  })
  const result = await runAgent({ agent: 'test', model: 'chosen', connection, prompt: '核对两个附件', attachments,
    cwd, signal: new AbortController().signal, onEvent: () => {} })
  expect(result.ok).toBe(true)
  expect(files.map(f => f.name)).toEqual(attachments.map(a => a.name))
  expect(files[0]).toMatchObject({ sourceUrl: 'https://docs.example/source' })
  expect(copies).toEqual(attachments.map(a => a.data))
  expect(ignored).toBe(protocol === 'codex-cli' || protocol === 'jsonl-cli')
  expect(readdirSync(cwd)).toEqual([])
  expect(prompt).toContain('核对两个附件')
  const argv = spawn.mock.calls[0][1] as string[]
  if (!ignored) {
    const flag = protocol === 'gemini-cli' ? '--include-directories' : '--add-dir'
    expect(isAbsolute(files[0].path)).toBe(true)
    expect(argv[argv.indexOf(flag) + 1]).toBe(dirname(files[0].path))
    expect(existsSync(dirname(files[0].path))).toBe(false)
  }
  if (protocol === 'codex-cli') {
    expect(argv[argv.indexOf('--image') + 1]).toBe(files[0].path)
    expect(argv).toContain('model_reasoning_effort="high"')
  } else if (protocol === 'claude-cli') {
    expect(argv[argv.indexOf('--effort') + 1]).toBe('high')
  } else if (protocol === 'jsonl-cli') {
    expect(JSON.parse(prompt)).toMatchObject({ model: 'base', reasoningEffort: 'high', attachments: [{ kind: 'image' }, { kind: 'file' }] })
  }
})

it('cleans up attachment copies and terminates the event stream when a CLI cannot start', async () => {
  spawn.mockImplementation(() => { throw new Error('CLI unavailable') })
  const events: AgentEvent[] = []
  const connection: ModelConnection = { id: 'wrapper', name: 'Wrapper', provider: 'test', protocol: 'jsonl-cli', tierCount: 1, executable: 'fixture', models: [] }
  const result = await runAgent({ agent: 'wrapper', connection, cwd, prompt: 'x', model: 'x',
    attachments: prepareAttachments([{ name: 'x', data: Buffer.from([0, 1, 2]) }]),
    signal: new AbortController().signal, onEvent: e => events.push(e) })
  expect(result).toMatchObject({ ok: false, error: 'CLI unavailable' })
  expect(events.filter(e => e.kind === 'done')).toMatchObject([{ kind: 'done', ok: false }])
  expect(readdirSync(cwd)).toEqual([])
})
