import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentEvent, ModelConnection, Usage } from '../../../shared/types'
import * as commandMod from './command'
import { runAgent } from './index'

const id = '1aadc6ff-20f5-4860-8b83-029c79666faf'
const firstTotals: Usage = { inputTokens: 10409, outputTokens: 12, cacheReadTokens: 0 }

describe.runIf(process.platform === 'win32')('verified native Antigravity continuation', () => {
  let dir: string
  let script: string
  let versionFile: string
  let a: string
  let b: string
  let c: string

  const connection: ModelConnection = {
    id: 'antigravity',
    name: 'Antigravity',
    provider: 'google',
    protocol: 'antigravity-cli',
    tierCount: 3,
    models: []
  }

  beforeEach(async () => {
    const tmp = resolve('.tmp-test')
    await mkdir(tmp, { recursive: true })
    dir = await mkdtemp(join(tmp, 'agy-session-'))
    script = join(dir, 'fake-agy.cjs')
    versionFile = join(dir, 'version.txt')
    a = join(dir, 'A')
    b = join(dir, 'B fresh')
    c = join(dir, 'C')
    await Promise.all([
      mkdir(a),
      mkdir(b),
      mkdir(c),
      mkdir(join(dir, '.gemini', 'antigravity-cli'), { recursive: true }),
      mkdir(join(dir, '.gemini', 'config'), { recursive: true })
    ])
    vi.stubEnv('USERPROFILE', dir)
    vi.stubEnv('HOME', dir)
    await writeFile(versionFile, '1.5.20')
    await writeFile(script, [
      "const fs = require('node:fs'), path = require('node:path')",
      "const argv = process.argv.slice(2)",
      "if (argv.includes('--version')) { console.log(fs.readFileSync(" + JSON.stringify(versionFile) + ", 'utf8').trim()); process.exit(0) }",
      "let input = ''",
      "process.stdin.setEncoding('utf8').on('data', chunk => { input += chunk }).on('end', () => {",
      "  const parsedInput = input.trim() ? JSON.parse(input.trim()) : null",
      "  fs.writeFileSync('wire.json', JSON.stringify({ argv, input: parsedInput }))",
      "  const scenario = fs.existsSync('scenario') ? fs.readFileSync('scenario', 'utf8').trim() : 'valid'",
      "  const id = " + JSON.stringify(id),
      "  const other = '74987e35-5c61-4548-8c78-169c9f055dc1'",
      "  const resumed = argv.includes('--conversation')",
      "  if (scenario === 'missing' || scenario === 'other-id' || scenario === 'billed' || scenario === 'started' || scenario === 'extra-stderr') {",
      "    const target = scenario === 'other-id' ? other : id",
      "    if (scenario === 'started') console.log(JSON.stringify({ event: 'init', conversation_id: id }))",
      "    console.error(`error: conversation \"${target}\" not found`)",
      "    if (scenario === 'extra-stderr') console.error('unexpected extra warning')",
      "    const usage = scenario === 'billed' ? { input_tokens: 50, output_tokens: 2, cache_read_tokens: 0 } : { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0 }",
      "    console.log(JSON.stringify({ event: 'result', result: { conversation_id: target, status: 'ERROR', response: '', error: `conversation \"${target}\" not found`, num_turns: 0, usage } }))",
      "    process.exit(1)",
      "  }",
      "  if (scenario === 'conflict-init') {",
      "    console.log(JSON.stringify({ event: 'init', conversation_id: other }))",
      "    console.log(JSON.stringify({ event: 'result', result: { conversation_id: other, status: 'SUCCESS', response: 'wrong session', usage: { input_tokens: 500, output_tokens: 20, cache_read_tokens: 0 } } }))",
      "    process.exit(0)",
      "  }",
      "  if (scenario === 'conflict-result') {",
      "    console.log(JSON.stringify({ event: 'init', conversation_id: id }))",
      "    console.log(JSON.stringify({ event: 'result', result: { conversation_id: other, status: 'SUCCESS', response: 'wrong result', usage: { input_tokens: 500, output_tokens: 20, cache_read_tokens: 0 } } }))",
      "    process.exit(0)",
      "  }",
      "  if (resumed && fs.existsSync('early')) {",
      "    console.log(JSON.stringify({ event: 'step_update', step_update: { conversation_id: id, step_index: 0, step_type: 'agent_response', state: 'ACTIVE', text_delta: 'unconfirmed preface' } }))",
      "  }",
      "  console.log(JSON.stringify({ event: 'init', conversation_id: id, init: { cwd: process.cwd() } }))",
      "  console.log(JSON.stringify({ event: 'step_update', step_update: { conversation_id: id, step_index: 1, step_type: 'agent_response', state: 'ACTIVE', text_delta: 'synthetic reply' } }))",
      "  console.log(JSON.stringify({ event: 'step_update', step_update: { conversation_id: id, step_index: 1, step_type: 'agent_response', state: 'DONE', text_delta: '' } }))",
      "  const [input_tokens, output_tokens, cache_read_tokens] = fs.existsSync('totals.json')",
      "    ? JSON.parse(fs.readFileSync('totals.json', 'utf8'))",
      "    : resumed ? [21089, 44, 5200] : [10409, 12, 0]",
      "  console.log(JSON.stringify({ event: 'result', result: { conversation_id: id, status: 'SUCCESS', response: 'synthetic reply', num_turns: resumed ? 2 : 1, usage: { input_tokens, output_tokens, cache_read_tokens } } }))",
      "})"
    ].join('\n'))

    const realCommand = commandMod.command
    vi.spyOn(commandMod, 'command').mockImplementation((agent, args, conn, caps) => {
      if (agent === 'antigravity' && !conn?.executable) {
        return { file: process.execPath, args: [script, ...args] }
      }
      return realCommand(agent, args, conn, caps)
    })
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  })

  const send = (
    cwd: string,
    resumeSessionId?: string,
    resumeUsageBaseline?: Usage,
    onEvent: (event: AgentEvent) => void = () => {},
    extra: Partial<Parameters<typeof runAgent>[0]> = {}
  ) => runAgent({
    agent: connection.id,
    connection,
    model: 'gemini-3.8-flash-high',
    cwd,
    permissionMode: 'auto',
    prompt: 'continue implementation',
    signal: new AbortController().signal,
    resumeSessionId,
    resumeUsageBaseline,
    onEvent,
    ...extra
  })

  it('captures init.conversation_id and resumes across fresh worktrees with exact per-turn token deltas', async () => {
    const first = await send(a)
    expect(first).toMatchObject({ ok: true, sessionId: id, sessionUsageTotal: firstTotals, usage: firstTotals })

    const events: AgentEvent[] = []
    const second = await send(b, first.sessionId, first.sessionUsageTotal, e => events.push(e))
    const secondDelta = { inputTokens: 10680, outputTokens: 32, cacheReadTokens: 5200 }
    const secondTotals = { inputTokens: 21089, outputTokens: 44, cacheReadTokens: 5200 }
    expect(second).toMatchObject({ ok: true, sessionId: id, usage: secondDelta, sessionUsageTotal: secondTotals })
    expect(events.filter(e => e.kind === 'usage')).toEqual([{ kind: 'usage', ...secondDelta, costUsd: undefined }])

    const sent = JSON.parse(await readFile(join(b, 'wire.json'), 'utf8'))
    expect(sent.argv).toEqual([
      '--input-format', 'stream-json', '--output-format', 'stream-json', '--disable-slash-commands',
      '--sandbox', '--mode', 'accept-edits', '--model', 'gemini-3.8-flash-high', '--conversation', id,
      '--settings', expect.any(String)
    ])
    expect(sent.input).toEqual({ event: 'user', message: { content: 'continue implementation' } })

    await writeFile(join(c, 'totals.json'), '[26089, 64, 9200]')
    const third = await send(c, second.sessionId, second.sessionUsageTotal)
    expect(third).toMatchObject({
      ok: true,
      usage: { inputTokens: 5000, outputTokens: 20, cacheReadTokens: 4000 },
      sessionUsageTotal: { inputTokens: 26089, outputTokens: 64, cacheReadTokens: 9200 }
    })
  })

  it('streams resumed read-only chat previews only after init confirms the conversation ID', async () => {
    await writeFile(join(b, 'early'), '1')
    const previews: string[] = []
    const events: AgentEvent[] = []
    const result = await send(b, id, firstTotals, e => events.push(e), {
      nativeChat: true,
      readOnlyChat: true,
      permissionMode: 'plan',
      preview: delta => previews.push(delta.text)
    })
    expect(result.ok).toBe(true)
    expect(previews).toContain('synthetic reply')
    expect(previews).not.toContain('unconfirmed preface')
    expect(events.filter(e => e.kind === 'text')).toEqual([{ kind: 'text', text: 'synthetic reply' }])
    const sent = JSON.parse(await readFile(join(b, 'wire.json'), 'utf8'))
    expect(sent.argv[sent.argv.indexOf('--mode') + 1]).toBe('plan')
  })

  it.each(['missing', 'other-id', 'billed', 'started', 'extra-stderr'])(
    'only permits fallback on the exact unbilled missing-conversation response (%s)',
    async scenario => {
      await writeFile(join(b, 'scenario'), scenario)
      const failed = await send(b, id, firstTotals)
      expect(failed.ok).toBe(false)
      expect(!!failed.resumeUnavailable).toBe(scenario === 'missing')
    }
  )

  it('rejects unverified CLI versions, invalid IDs, missing accounting baselines, and custom launchers before model execution', async () => {
    await writeFile(versionFile, '1.5.19')
    expect(await send(b, id, firstTotals)).toMatchObject({ ok: false, resumeUnavailable: true })
    await expect(readFile(join(b, 'wire.json'))).rejects.toMatchObject({ code: 'ENOENT' })

    await writeFile(versionFile, '1.5.20')
    for (const baseline of [undefined, { inputTokens: 100 }, { ...firstTotals, cacheReadTokens: -1 }]) {
      expect(await send(b, id, baseline)).toMatchObject({ ok: false, resumeUnavailable: true })
      await expect(readFile(join(b, 'wire.json'))).rejects.toMatchObject({ code: 'ENOENT' })
    }
    expect(await send(b, '--continue', firstTotals)).toMatchObject({ ok: false, resumeUnavailable: true })
    expect(await send(b, id, firstTotals, undefined, {
      connection: { ...connection, executable: process.execPath, args: [script] }
    })).toMatchObject({ ok: false, resumeUnavailable: true })
  })

  it('protects billing and fails cleanly when init or result reports a mismatched conversation ID', async () => {
    for (const scenario of ['conflict-init', 'conflict-result']) {
      await writeFile(join(b, 'scenario'), scenario)
      const events: AgentEvent[] = []
      const res = await send(b, id, firstTotals, e => events.push(e))
      expect(res).toMatchObject({ ok: false, failure: { kind: 'protocol' } })
      expect(res.resumeUnavailable).toBeUndefined()
      expect(res.sessionId).toBeUndefined()
      expect(res.usage?.inputTokens).toBeUndefined()
      expect(res.usage?.outputTokens).toBeUndefined()
      if (scenario === 'conflict-init') {
        expect(res.usage).toMatchObject({ incompleteCost: true })
        expect(events.find(e => e.kind === 'usage')?.incompleteCost).toBe(true)
      } else {
        // antigravityParser drops a result belonging to a different conversation_id before usage is emitted.
        expect(res.usage).toBeUndefined()
      }
    }
  })

  it('drops regressed or incomplete cumulative totals as future baselines', async () => {
    await writeFile(join(b, 'totals.json'), '[500, 44, null]')
    const res = await send(b, id, firstTotals)
    expect(res).toMatchObject({ ok: true, usage: { outputTokens: 32, incompleteCost: true } })
    expect(res.usage?.inputTokens).toBeUndefined()
    expect(res.usage?.cacheReadTokens).toBeUndefined()
    expect(res.sessionUsageTotal).toBeUndefined()
  })
})
