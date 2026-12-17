import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
// @ts-expect-error The standalone Node CLI has no TypeScript declaration file.
import { findLeaks, markdownLinks, parseArguments, runCli } from './check-oss-hygiene.mjs'

const windows = 'c:' + '\\USERS\\Example\\data.json'
const forward = 'C:' + '/Users' + '/sample/data.json'
const mac = '/' + 'Users/sample/data.json'
const linux = '/' + 'HOME/sample/data.json'
const tokens = [
  ['sk-', 'SyntheticFixture123456'],
  ['sk-ant-', 'SyntheticFixture123456'],
  ['sk-proj-', 'SyntheticFixture123456'],
  ['ghp_', 'SyntheticFixture123456789012345'],
  ['github_pat_', 'Synthetic_Fixture_123456789012345'],
  ['AKIA', '0000000000000000'],
  ['AIza', 'SyntheticFixture123456789'],
  ['xoxb-', '1234567890-1234567890-abcdefghijkl'],
  ['-----BEGIN ', 'OPENSSH PRIVATE KEY-----']
].map(parts => parts.join(''))

let root: string
const report = { log: vi.fn(), error: vi.fn() }

async function put(file: string, data: string | Uint8Array) {
  const path = join(root, file)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, data)
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'baton-hygiene-'))
  report.log.mockClear()
  report.error.mockClear()
  await put('SECURITY.md', '# Security')
  await put('LICENSE', 'A sample license')
  await put('README.md', '[English](./README.en.md) [Contributing](CONTRIBUTING.md#guide)')
  await put('README.en.md', '[Chinese](./README.md) [Notices](THIRD_PARTY_NOTICES.md)')
  await put('CONTRIBUTING.md', '# Guide')
  await put('THIRD_PARTY_NOTICES.md', '# Notices\n[License](LICENSE)')
})
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

it('detects local paths and each supported credential family with redacted locations', async () => {
  const contents = [windows, forward, mac, linux, ...tokens].join('\n')
  const issues = findLeaks('src/example.ts', contents)
  expect(issues.map((issue: { line: number; kind: string }) => [issue.line, issue.kind])).toEqual([
    [1, 'local absolute path'], [2, 'local absolute path'], [3, 'local absolute path'], [4, 'local absolute path'],
    [5, 'API secret key'], [6, 'API secret key'], [7, 'API secret key'], [8, 'GitHub token'],
    [9, 'GitHub token'], [10, 'AWS access key'], [11, 'Google API key'], [12, 'Slack token'],
    [13, 'private key block']
  ])
  await put('src/example.ts', contents)
  expect(runCli(['--root', root], { ...report, listFiles: () => ['src/example.ts'] })).toBe(1)
  expect(report.error).toHaveBeenCalledTimes(13)
  for (const value of [windows, forward, mac, linux, ...tokens])
    expect(report.error.mock.calls.flat().join('\n')).not.toContain(value)
})

it('limits exceptions to known fixture values and preserves the API key prefix boundary', () => {
  const fixture = 'src/main/windowNavigation.test.ts'
  const placeholder = 'file:///C:/' + 'Users/test/private.html'
  expect(findLeaks(fixture, placeholder)).toEqual([])
  expect(findLeaks(fixture, placeholder + '.unlisted')).toHaveLength(1)
  expect(findLeaks('other.test.ts', placeholder)).toHaveLength(1)
  expect(findLeaks(fixture, '.task-checklist-more { display: flex; }')).toEqual([])
  expect(findLeaks(fixture, placeholder + '\n' + tokens[0])).toHaveLength(1)
})

it('fails on missing or empty root docs, missing language links, and broken paths and fragments', async () => {
  await rm(join(root, 'LICENSE'))
  await put('THIRD_PARTY_NOTICES.md', ' \n')
  await put('README.md', '[Absent](./no-such-file.md)\n[Fragment](CONTRIBUTING.md#no-such-heading)')
  await put('README.en.md', '[Guide](CONTRIBUTING.md)')
  expect(runCli(['--root', root], { ...report, listFiles: () => [] })).toBe(1)
  expect(report.error.mock.calls.flat()).toEqual([
    'LICENSE: required root document is missing, empty or unreadable',
    'THIRD_PARTY_NOTICES.md: required root document is missing, empty or unreadable',
    'README.md:1: broken relative Markdown link',
    'README.md:2: broken relative Markdown link',
    'README.md: missing link to README.en.md',
    'README.en.md: missing link to README.md'
  ])
})

it('accepts local inline, image and reference targets and ignores illustrative code links', async () => {
  const contents = [
    '[English](<./README.en.md>)',
    '[Chinese heading](./docs/intro.md#' + encodeURIComponent('模型与协议') + ')',
    '![diagram](<docs/a figure.png>)',
    '[Contributing][guide]',
    '[guide]: CONTRIBUTING.md#guide "Guide"',
    '[External](https://example.invalid)',
    '`[This is code](example.md)`',
    '~~~md', '[This is fenced code](example.md)', '~~~',
    '<!-- [This is a comment](example.md) -->'
  ].join('\n')
  await put('README.md', contents)
  await put('docs/intro.md', '## 模型与协议')
  await put('docs/a figure.png', new Uint8Array([0, 255, 0, 99]))
  expect(markdownLinks(contents)).toHaveLength(5)
  expect(runCli(['--root', root], { ...report, listFiles: () => ['README.md', 'docs/a figure.png'] })).toBe(0)
  expect(report.error).not.toHaveBeenCalled()
})

it('checks every tracked path by default, including archives and binary data', async () => {
  const files = ['docs/handoffs/old/log.md', 'out/later.js', 'dist/later.js', 'nested/node_modules/later.js']
  for (const file of files) await put(file, windows)
  await put('binary.dat', Buffer.concat([Buffer.from([0, 255, 0]), Buffer.from(linux)]))
  await put('untracked.txt', windows)
  const listFiles = () => [...files, 'binary.dat']
  expect(runCli(['--root', root], { ...report, listFiles })).toBe(1)
  expect(report.error).toHaveBeenCalledTimes(9)
  for (const file of listFiles()) expect(report.error).toHaveBeenCalledWith(expect.stringContaining(file + ':'))
  expect(parseArguments(['--strict', '--root', root])).toEqual({ root, strict: true })
  expect(runCli(['--root'], { ...report, listFiles })).toBe(2)
})

it('restricts network fixtures to reviewed files and rejects credentials and workstation details', () => {
  const host = '192.' + '168.1.1'
  const file = 'src/main/core/webSnapshot.test.ts'
  expect(findLeaks(file, host)).toEqual([])
  expect(findLeaks(file, host + ':1234')).toHaveLength(1)
  expect(findLeaks(file, host + '2')).toHaveLength(1)
  for (const value of [host, '100.' + '80.1.1', '172.' + '22.0.1', '10.' + '1.0.1', 'demo.' + 'local',
    'C:' + '/app/example', ':' + '8888', 'Bearer ' + 'example123456', 'Cookie: ' + 'sid=example',
    'password=' + '"synthetic-example"', 'demo@' + 'gmail.com', 'example@' + 'baton.' + 'local', 'E' + '99pro', 'SHA256:' + 'a'.repeat(43)])
    expect(findLeaks('sample.txt', value)).toHaveLength(1)
})
