import { expect, it } from 'vitest'
import type { McpServerConfig } from '../../shared/types'
import { mergeMcpServers, parseMcpImport } from './mcpImport'

const servers = (text: string) => {
  const r = parseMcpImport(text)
  if (!r.ok) throw new Error(r.errors.join('\n'))
  return r.servers.map(({ id: _, ...s }) => s)
}
const errors = (text: string) => {
  const r = parseMcpImport(text)
  return r.ok ? [] : r.errors
}

it('reads the wrapped, bare and single-entry shapes', () => {
  const one = { command: 'srv.exe', args: ['a'] }
  const expected = [{ name: 'one', transport: 'stdio', command: 'srv.exe', args: ['a'], enabled: true }]
  expect(servers(JSON.stringify({ mcpServers: { one } }))).toEqual(expected)
  expect(servers(JSON.stringify({ one }))).toEqual(expected)
  expect(servers('"one": ' + JSON.stringify(one) + ',\n')).toEqual(expected)
})

it('maps transports, disabled flags, read-only marks and bearer references', () => {
  expect(servers(JSON.stringify({ mcpServers: {
    a: { url: 'https://a.example.com/mcp' },
    b: { type: 'streamable-http', url: 'https://b.example.com/mcp', headers: { authorization: 'Bearer ${B_KEY}' }, disabled: true },
    c: { transport: 'stdio', command: 'c', readOnly: true, env: { C_KEY: '${C_KEY}' } }
  } }))).toEqual([
    { name: 'a', transport: 'http', url: 'https://a.example.com/mcp', enabled: true },
    { name: 'b', transport: 'http', url: 'https://b.example.com/mcp', envKeys: ['B_KEY'], enabled: false },
    { name: 'c', transport: 'stdio', command: 'c', readOnly: true, envKeys: ['C_KEY'], enabled: true }
  ])
})

it('keeps env names only and says so, but stays quiet for empty values and same-name references', () => {
  const dropped = parseMcpImport(JSON.stringify({ mcpServers: { a: { command: 'a', env: { TOKEN: 'secret-1' } } } }))
  expect(dropped.ok && dropped.notes.join()).toContain('已丢弃「a」的 env 取值')
  expect(JSON.stringify(dropped)).not.toContain('secret-1')
  const quiet = parseMcpImport(JSON.stringify({ mcpServers: { a: { command: 'a', env: { A: '', B: '${B}' } } } }))
  expect(quiet).toMatchObject({ ok: true, notes: [] })
})

it('rejects everything when any entry is unusable, naming servers but not values', () => {
  const list = errors(JSON.stringify({ mcpServers: {
    ok: { command: 'ok' },
    url: { url: 'https://user:sample-only@x.example.com/mcp' },
    arg: { command: 'x', args: ['--api-key=sample-only'] },
    hdr: { url: 'https://x.example.com', headers: { 'X-Api-Key': 'sample-only' } },
    both: { url: 'https://x.example.com', command: 'x' },
    weird: { type: 'websocket', url: 'wss://x' },
    dup: { command: 'x' }, DUP: { command: 'x' }
  } }))
  expect(list).toEqual([
    expect.stringMatching(/^「url」的 http url/),
    '「arg」的 args（请使用独立参数，凭证通过环境变量名提供）无效。',
    expect.stringMatching(/^「hdr」的 headers 无法导入/),
    '「both」同时填写了 url 和 command，请只保留一种。',
    '「weird」使用「websocket」传输，Baton 目前只支持 stdio 和 HTTP。',
    '「DUP」重复出现，名称不区分大小写。'
  ])
  expect(list.join()).not.toContain('sample-only')
})

it('explains malformed or empty pastes in Chinese', () => {
  expect(errors('')).toEqual(['请先粘贴 mcpServers JSON。'])
  expect(errors('{\n  "a": 1,\n}')[0]).toMatch(/^JSON 格式有误（第 3 行第 1 列附近）/)
  expect(errors('[1]')[0]).toContain('需要是 JSON 对象')
  expect(errors('{ "mcpServers": [] }')).toEqual(['mcpServers 需要是「名称 → 配置」的对象。'])
  expect(errors('{ "mcpServers": {} }')).toEqual(['mcpServers 是空的，没有可导入的服务器。'])
  expect(errors('{ "command": "x" }')[0]).toContain('缺少服务器名称')
})

it('merges by name, keeping id, on/off state and an existing read-only mark', () => {
  const old: McpServerConfig[] = [{ id: 'k', name: 'Docs', transport: 'stdio', command: 'old', enabled: false, readOnly: true }]
  const { next, added, replaced } = mergeMcpServers(old, [
    { id: 'n1', name: 'docs', transport: 'http', url: 'https://d.example.com/mcp', enabled: true },
    { id: 'n2', name: 'new', transport: 'stdio', command: 'n', enabled: true }
  ])
  expect(next).toEqual([
    { id: 'k', name: 'docs', transport: 'http', url: 'https://d.example.com/mcp', enabled: false, readOnly: true },
    { id: 'n2', name: 'new', transport: 'stdio', command: 'n', enabled: true }
  ])
  expect(added).toEqual(['new'])
  expect(replaced).toEqual(['docs'])
})
