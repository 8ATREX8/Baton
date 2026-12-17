import { Writable } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { protocolCapabilities, supportedChatWebSearch } from '../../../shared/protocolCapabilities'
import { validatePublicWebUrl } from '../webSnapshot'
import { claudeArgs, claudeSessionResume } from './claude'
import { claudeApprovalSession, claudeAskArgs } from './claudeApproval'
import { codexArgs, codexSessionResume } from './codex'
import type { AskForOperation } from './apiWorkspace'

const toolList = (args: string[]) => args[args.indexOf('--tools') + 1]?.split(',')
const sandbox = (args: string[]) => args[args.indexOf('--sandbox') + 1]
const model = 'model'
const cwd = 'C:/worktree'
const id = 'thread'

it('advertises only real chat search modes, preserving capability overrides', () => {
  expect(supportedChatWebSearch('codex-cli')).toEqual(['cached', 'live'])
  expect(supportedChatWebSearch('claude-cli')).toEqual(['live'])
  expect(supportedChatWebSearch('jsonl-cli')).toEqual([])
  for (const protocol of ['openai-api', 'anthropic-api'] as const)
    expect(supportedChatWebSearch(protocol)).toEqual(['live'])
  for (const protocol of ['gemini-cli', 'antigravity-cli'] as const) {
    expect(protocolCapabilities[protocol].hostChatSearch).toBe('prefetch')
    expect(supportedChatWebSearch(protocol)).toEqual([])
    expect(supportedChatWebSearch(protocol, { hostChatSearch: true })).toEqual(['live'])
  }
  for (const flag of ['--oss', '--local-provider=ollama', '--remote', '--remote=https://example.test', '--config=value', '--'])
    expect(supportedChatWebSearch('codex-cli', { args: [flag] })).toEqual([])
})

it.each(['cached', 'live'] as const)('runs Codex %s search for new and resumed chat without opening shell network', mode => {
  for (const readOnly of [true, false]) {
    const fresh = codexArgs(model, undefined, undefined, readOnly, false, mode)
    const resume = codexSessionResume.args(id, cwd, model, undefined, readOnly, undefined, mode)
    for (const args of [fresh, resume]) {
      expect(sandbox(args)).toBe(readOnly ? 'read-only' : 'workspace-write')
      expect(args).toContain('web_search="' + mode + '"')
      expect(args).not.toContain('sandbox_workspace_write.network_access=true')
      if (!readOnly) expect(args).toEqual(expect.arrayContaining([
        'sandbox_workspace_write.writable_roots=[]', 'sandbox_workspace_write.network_access=false'
      ]))
    }
    expect(codexArgs(model, undefined, undefined, readOnly, false, 'off')).toEqual(codexArgs(model, undefined, undefined, readOnly))
  }
  expect(codexArgs(model, 'schema.json', undefined, false, false, mode).join(' ')).not.toContain('web_search')
  expect(codexArgs(model, 'schema.json', undefined, false, true)).toContain('web_search="live"')
})

it('enables only the two hosted tools in Claude live chat, including ask and resume', () => {
  const plain = ['Read', 'Glob', 'Grep']
  const writing = ['Read', 'Edit', 'Write', 'Glob', 'Grep']
  const web = ['WebSearch', 'WebFetch']
  expect(toolList(claudeArgs(model, '{}', undefined, true, false, 'live'))).toEqual(plain)
  expect(toolList(claudeArgs(model, undefined, undefined, true, false, 'live'))).toEqual([...plain, ...web])
  expect(toolList(claudeArgs(model, undefined, undefined, false, false, 'live'))).toEqual([...writing, ...web])
  expect(toolList(claudeArgs(model, undefined, undefined, false, false, 'off'))).toEqual(writing)
  const approval = claudeAskArgs(model, undefined, 'live')
  expect(toolList(approval)).toEqual(['Read', 'Glob', 'Grep', 'Edit', 'Write', ...web])
  expect(approval[approval.indexOf('--settings') + 1]).toContain('"WebSearch","WebFetch"')
  for (const args of [
    claudeSessionResume.args(id, cwd, model, undefined, true, undefined, 'live'),
    claudeSessionResume.args(id, cwd, model, undefined, false, approval, 'live')
  ]) {
    expect(toolList(args)).toEqual(expect.arrayContaining(web))
    expect(toolList(args)).not.toContain('Bash')
    expect(args).toContain('--strict-mcp-config')
    expect(args).toContain('--resume')
  }
})

function approvals(ask = vi.fn<AskForOperation>().mockResolvedValue(true), live = true) {
  const rows: { response: { response: { behavior: string; updatedInput?: unknown; message?: string } } }[] = []
  const stdin = new Writable({
    write(chunk, _encoding, callback) { rows.push(JSON.parse(String(chunk))); callback() }
  })
  const signal = new AbortController().signal
  const resolve = vi.fn(async () => ['93.184.215.14'])
  const session = claudeApprovalSession(cwd, [], ask, signal, stdin, live ? 'live' : 'off',
    (url, current) => validatePublicWebUrl(url, current, resolve))
  return { ask, signal, resolve, session, async request(tool: string, input: unknown) {
    const i = rows.length
    session.request({ request_id: 'req-' + i, request: { subtype: 'can_use_tool', tool_name: tool, input } })
    await vi.waitFor(() => expect(rows).toHaveLength(i + 1))
    return rows[i].response.response
  } }
}

describe('Claude host approval', () => {
  it('asks with the actual query and canonical public URL before allowing hosted tools', async () => {
    const { request, ask, resolve, signal } = approvals()
    await expect(request('WebSearch', { query: 'Baton 搜索' })).resolves.toMatchObject({ behavior: 'allow' })
    await expect(request('WebFetch', { url: 'https://PUBLIC.example/guide', prompt: '摘要' }))
      .resolves.toMatchObject({ behavior: 'allow', updatedInput: { url: 'https://public.example/guide', prompt: '摘要' } })
    expect(resolve).toHaveBeenCalledExactlyOnceWith('public.example')
    expect(ask).toHaveBeenNthCalledWith(1, { kind: 'tool', toolName: 'WebSearch', title: '联网搜索', detail: 'Baton 搜索', cwd }, signal)
    expect(ask).toHaveBeenNthCalledWith(2, { kind: 'tool', toolName: 'WebFetch', title: '读取网页', detail: 'https://public.example/guide', cwd }, signal)
  })

  it.each(['file:///C:/private.txt', 'http://localhost/', 'http://example.internal/', 'http://127.0.0.1/',
    'https://user:pwd@public.example/', 'http://[::1]/', 'https://mixed.example/'])(
    'rejects restricted WebFetch URL before asking: %s', async url => {
      const { request, ask, resolve } = approvals()
      resolve.mockResolvedValue(['93.184.215.14', '127.0.0.2'])
      await expect(request('WebFetch', { url })).resolves.toMatchObject({ behavior: 'deny' })
      expect(ask).not.toHaveBeenCalled()
    })

  it('rejects empty queries, unapproved actions, Bash and off-mode requests', async () => {
    const empty = approvals()
    await expect(empty.request('WebSearch', { query: ' ' })).resolves.toMatchObject({ behavior: 'deny' })
    expect(empty.ask).not.toHaveBeenCalled()
    const denied = approvals(vi.fn<AskForOperation>().mockResolvedValue(false))
    await expect(denied.request('WebSearch', { query: 'hello' })).resolves.toMatchObject({ behavior: 'deny' })
    const bash = approvals()
    await expect(bash.request('Bash', { command: 'test' })).resolves.toMatchObject({ behavior: 'deny' })
    expect(bash.ask).not.toHaveBeenCalled()
    const off = approvals(undefined, false)
    await expect(off.request('WebSearch', { query: 'hello' })).resolves.toMatchObject({ behavior: 'deny' })
    expect(off.ask).not.toHaveBeenCalled()
  })
})
