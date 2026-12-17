// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { McpServerConfig, ModelConnection, Settings, Strategy } from '../../shared/types'
import SettingsDialog from './SettingsDialog'

const astra = { agent: 'codex', model: 'astra@high' }
const ladders = { easy: [astra], medium: [astra], hard: [astra], design: [astra] }
const balanced = { id: 'balanced', name: '均衡', description: '均衡', planner: astra, reviewer: astra, ladders } as unknown as Strategy

const connection = (id: string, name: string, protocol: ModelConnection['protocol'], enabled: boolean) => ({
  id, name, provider: id, protocol, tierCount: 3, models: [{ id: id + '-m', label: name, enabled, level: 3 }]
}) as unknown as ModelConnection
const claude = connection('claude', '本机 Claude', 'claude-cli', true)
const codex = connection('codex', '本机 Codex', 'codex-cli', true)
const idle = connection('gemini', '闲置 Gemini', 'gemini-cli', false)

const github: McpServerConfig = { id: 'id-github', name: 'github', transport: 'stdio', command: 'github-mcp.exe', args: ['stdio'],
  envKeys: ['GITHUB_TOKEN'], enabled: true }
const docs: McpServerConfig = { id: 'id-docs', name: 'docs', transport: 'http', url: 'https://docs.example.com/mcp', enabled: true, readOnly: true }

let host: HTMLDivElement, root: Root, onSave: ReturnType<typeof vi.fn<(s: Settings) => Promise<void>>>
beforeEach(() => {
  vi.stubGlobal('baton', { getArcAgi2: vi.fn().mockRejectedValue(Error('offline')), getOctathlon: vi.fn().mockRejectedValue(Error('offline')) })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  onSave = vi.fn(async (_: Settings) => {})
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const settingsOf = (over: Partial<Settings> = {}) => ({ activeStrategyId: balanced.id, maxParallel: 2, repos: {}, ...over }) as Settings
async function open(over: Partial<Settings> = {}, connections = [claude, codex, idle]) {
  // A fresh page each time: the dialog takes its draft from the settings it first opened with.
  await act(async () => root.unmount())
  root = createRoot(host)
  await act(async () => root.render(<SettingsDialog settings={settingsOf(over)} strategies={[balanced]} models={null} connections={connections}
    jobs={[]} onConnections={vi.fn()} repo="" onSave={onSave} onStrategies={vi.fn()} onClose={vi.fn()} initialSection="mcp"/>))
}
const $ = <T extends Element = HTMLElement>(sel: string) => host.querySelector<T>(sel)
const $$ = (sel: string) => [...host.querySelectorAll<HTMLElement>(sel)]
const button = (text: string, scope: ParentNode = host) =>
  [...scope.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === text)!
const click = (el: Element) => act(async () => { (el as HTMLElement).click() })
async function type(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
const field = (label: string) => [...host.querySelectorAll<HTMLLabelElement>('label.field')]
  .find(l => l.firstChild?.textContent?.trim() === label)!.querySelector<HTMLInputElement | HTMLTextAreaElement>('input, textarea')!
const rows = () => $$('.mcp-row')
const row = (name: string) => rows().find(r => r.querySelector('b')?.textContent === name)!
const saved = async () => { await click(button('保存')); return onSave.mock.calls.at(-1)![0] }

it('lists servers under 模型 with switch, transport, read-only badge and which enabled connections pass them through', async () => {
  await open({ mcpServers: [github, { ...docs, enabled: false }] })
  const group = [...host.querySelectorAll('.settings-nav > div')].find(g => g.querySelector('h2')?.textContent === '模型')!
  expect(group.textContent).toContain('MCP 工具')
  expect($('.settings-head h1')?.textContent).toBe('MCP 工具')

  expect(rows().map(r => r.querySelector('b')?.textContent)).toEqual(['github', 'docs'])
  const gh = row('github'), dc = row('docs')
  expect(gh.querySelector<HTMLInputElement>('input[role=switch]')!.checked).toBe(true)
  expect(gh.querySelector('[data-transport]')?.textContent).toBe('stdio')
  expect(gh.querySelector('.mcp-row-target')?.textContent).toBe('github-mcp.exe stdio')
  expect(gh.textContent).toContain('仅在可写入的回合使用')
  expect(gh.textContent).toContain('环境变量 GITHUB_TOKEN')
  expect(gh.textContent).not.toContain('只读')
  expect(dc.querySelector<HTMLInputElement>('input[role=switch]')!.checked).toBe(false)
  expect(dc.getAttribute('data-enabled')).toBe('false')
  expect(dc.querySelector('[data-transport]')?.textContent).toBe('HTTP')
  expect([...dc.querySelectorAll('.mcp-pill')].map(p => p.textContent)).toEqual(['HTTP', '只读', '已停用'])
  expect(dc.querySelector('.mcp-row-target')?.textContent).toBe('https://docs.example.com/mcp')

  const support = $('[aria-label="MCP 透传支持"]')!
  const conns = [...support.querySelectorAll('.mcp-connections li')]
  expect(conns.map(li => li.querySelector('b')?.textContent)).toEqual(['本机 Claude', '本机 Codex'])
  expect(conns[0].querySelector('.mcp-pill')?.getAttribute('data-tone')).toBe('ok')
  expect(conns[0].textContent).toContain('支持透传')
  expect(conns[0].textContent).toContain('Claude Code CLI')
  expect(conns[1].textContent).toContain('不透传')
  expect(conns[1].textContent).toContain('Codex')
  expect(support.querySelector('.mcp-summary')?.getAttribute('data-tone')).toBe('ok')
  expect(support.querySelector('.mcp-summary')?.textContent).toBe('本机 Claude 每轮会收到已启用的 1 个服务器；其他连接暂不透传。')
  expect(support.textContent).toContain('「手动确认」权限下不透传')
  expect($('.mcp-toolbar')?.textContent).toContain('共 2 个，已启用 1 个')
})

it('warns when no enabled connection can take MCP, or when none is enabled', async () => {
  await open({ mcpServers: [github] }, [codex, idle])
  expect($('.mcp-summary')?.getAttribute('data-tone')).toBe('warn')
  expect($('.mcp-summary')?.textContent).toContain('都不支持 MCP 透传')
  await open({ mcpServers: [github] }, [idle])
  expect($('.mcp-summary')?.textContent).toContain('还没有启用的模型连接')
  expect($('.mcp-connections')).toBeNull()
  await open({ mcpServers: [{ ...github, enabled: false }] }, [claude])
  expect($('.mcp-summary')?.textContent).toBe('本机 Claude 支持 MCP 透传，目前没有启用的服务器。')
})

it('switches a server off as an unsaved change, saves it, and can undo', async () => {
  await open({ mcpServers: [github, docs] })
  expect($('.settings-foot.dirty')).toBeNull()
  await click(row('github').querySelector('input[role=switch]')!)
  expect(row('github').getAttribute('data-enabled')).toBe('false')
  expect($('.settings-foot')?.textContent).toContain('有未保存的修改：MCP 工具')
  const nav = [...host.querySelectorAll('.nav-item')].find(b => b.textContent?.includes('MCP 工具'))!
  expect(nav.querySelector('.unsaved-dot')).not.toBeNull()
  await click(button('撤销修改'))
  expect(row('github').querySelector<HTMLInputElement>('input[role=switch]')!.checked).toBe(true)
  await click(row('docs').querySelector('input[role=switch]')!)
  expect((await saved()).mcpServers).toEqual([github, { ...docs, enabled: false }])
})

it('adds a stdio server through the form, with plain Chinese errors first', async () => {
  vi.spyOn(crypto, 'randomUUID').mockReturnValue('00000000-0000-4000-8000-000000000001')
  await open({ mcpServers: [github] })
  await click(button('添加服务器'))
  const form = $('[role=form][aria-label="添加 MCP 服务器"]')!
  expect(form).not.toBeNull()
  await click(button('添加', form))
  expect(form.querySelector('[role=alert]')?.textContent).toBe('请填写名称。')

  await type(field('名称'), 'GitHub')
  await type(field('启动命令'), 'srv.exe')
  await click(button('添加', form))
  expect(form.querySelector('[role=alert]')?.textContent).toBe('名称「GitHub」已被其他服务器使用（不区分大小写）。')

  await type(field('名称'), 'fs')
  await type(field('启动命令'), 'cmd.exe')
  await click(button('添加', form))
  const shell = form.querySelector('[role=alert]')?.textContent ?? ''
  expect(shell).toContain('stdio command')
  expect(shell).not.toContain('第 1 项')

  await type(field('启动命令'), 'C:\\Tools\\fs-mcp.exe')
  await type(field('参数'), '--root\n\n  C:\\work  \n')
  await type(field('凭证环境变量名'), 'FS_TOKEN，  OTHER_KEY')
  await click(form.querySelector<HTMLInputElement>('input[type=checkbox]')!)
  await click(button('添加', form))
  expect($('[role=form]')).toBeNull()
  expect($('.mcp-notice')?.textContent).toBe('已添加「fs」，点「保存」后生效。')
  expect(row('fs').querySelector('.mcp-row-target')?.textContent).toBe('C:\\Tools\\fs-mcp.exe --root C:\\work')
  expect((await saved()).mcpServers).toEqual([github, { id: '00000000-0000-4000-8000-000000000001', name: 'fs', transport: 'stdio',
    command: 'C:\\Tools\\fs-mcp.exe', args: ['--root', 'C:\\work'], envKeys: ['FS_TOKEN', 'OTHER_KEY'], readOnly: true, enabled: true }])
})

it('edits a server in place, keeps its id, and rejects a secret in the arguments', async () => {
  await open({ mcpServers: [github, docs] })
  await click(button('编辑', row('docs')))
  const form = $('[role=form][aria-label="编辑 MCP 服务器"]')!
  expect(form.querySelector('h3')?.textContent).toBe('编辑「docs」')
  expect(form.querySelector<HTMLInputElement>('input[value=http]')!.checked).toBe(true)
  expect(field('服务地址').value).toBe('https://docs.example.com/mcp')
  expect([...form.querySelectorAll('label.field')].some(l => l.textContent?.startsWith('启动命令'))).toBe(false)

  await type(field('服务地址'), 'https://u:p@docs.example.com/mcp')
  await click(button('更新', form))
  expect(form.querySelector('[role=alert]')?.textContent).toContain('http url')
  expect(form.querySelector('[role=alert]')?.textContent).not.toContain('u:p')
  await type(field('服务地址'), 'https://docs2.example.com/mcp')
  await type(field('凭证环境变量名'), 'DOCS_TOKEN')
  await click(button('更新', form))
  expect($('.mcp-notice')?.textContent).toBe('已更新「docs」，点「保存」后生效。')

  await click(button('编辑', row('github')))
  await type(field('参数'), 'stdio\n--token=abc123')
  await click(button('更新'))
  const alert = $('[role=form] [role=alert]')?.textContent ?? ''
  expect(alert).toBe('args（请使用独立参数，凭证通过环境变量名提供）无效。')
  expect(alert).not.toContain('abc123')
  await click(button('取消'))

  expect((await saved()).mcpServers).toEqual([github, { ...docs, url: 'https://docs2.example.com/mcp', envKeys: ['DOCS_TOKEN'] }])
})

it('deletes only after confirming', async () => {
  const confirm = vi.fn(() => false)
  vi.stubGlobal('confirm', confirm)
  await open({ mcpServers: [github, docs] })
  await click(button('删除', row('github')))
  expect(confirm).toHaveBeenCalledWith('删除 MCP 服务器「github」？点「保存」后生效。')
  expect(rows()).toHaveLength(2)
  confirm.mockReturnValue(true)
  await click(button('删除', row('github')))
  expect(rows().map(r => r.querySelector('b')?.textContent)).toEqual(['docs'])
  expect($('.mcp-notice')?.textContent).toBe('已删除「github」，点「保存」后生效。')
  expect((await saved()).mcpServers).toEqual([docs])
})

it('adding then removing on settings that never had MCP leaves the page clean', async () => {
  vi.stubGlobal('confirm', () => true)
  await open()
  expect($('.mcp-empty')?.textContent).toContain('还没有 MCP 服务器')
  await click(button('添加服务器'))
  await type(field('名称'), 'tmp')
  await type(field('启动命令'), 'tmp-mcp')
  await click(button('添加', $('[role=form]')!))
  expect($('.settings-foot.dirty')).not.toBeNull()
  await click(button('删除', row('tmp')))
  expect($('.settings-foot.dirty')).toBeNull()
})

it('imports a pasted mcpServers snippet, keeps only variable names, and merges by name', async () => {
  let n = 0
  vi.spyOn(crypto, 'randomUUID').mockImplementation(() => '00000000-0000-4000-8000-00000000000' + ++n as `${string}-${string}-${string}-${string}-${string}`)
  await open({ mcpServers: [{ ...github, enabled: false }] })
  await click(button('粘贴 JSON 导入'))
  const form = $('[role=form][aria-label="导入 mcpServers JSON"]')!
  expect(button('解析并导入', form).disabled).toBe(true)
  const secret = 'ghp_SAMPLE'
  await type(form.querySelector('textarea')!, JSON.stringify({ mcpServers: {
    github: { command: 'github-mcp.exe', args: ['stdio', '--toolsets', 'repos'], env: { GITHUB_TOKEN: secret } },
    search: { type: 'http', url: 'https://search.example.com/mcp', headers: { Authorization: 'Bearer ${SEARCH_KEY}' }, timeout: 30 }
  } }, null, 2))
  await click(button('解析并导入', form))

  expect($('[aria-label="导入 mcpServers JSON"]')).toBeNull()
  const notices = $$('.mcp-notice').map(p => p.textContent)
  expect(notices[0]).toBe('已导入 1 个新服务器，更新「github」（保留原来的启停状态），点「保存」后生效。')
  expect(notices[1]).toContain('已丢弃「github」的 env 取值，只保留变量名')
  expect(notices[2]).toBe('已忽略 Baton 暂不支持的字段：timeout。')
  expect(host.innerHTML).not.toContain(secret)
  expect(row('github').getAttribute('data-enabled')).toBe('false')
  expect(row('search').querySelector('[data-transport]')?.textContent).toBe('HTTP')

  const payload = (await saved()).mcpServers!
  expect(JSON.stringify(payload)).not.toContain(secret)
  expect(payload).toEqual([
    { id: 'id-github', name: 'github', transport: 'stdio', command: 'github-mcp.exe', args: ['stdio', '--toolsets', 'repos'], envKeys: ['GITHUB_TOKEN'], enabled: false },
    { id: '00000000-0000-4000-8000-000000000002', name: 'search', transport: 'http', url: 'https://search.example.com/mcp', envKeys: ['SEARCH_KEY'], enabled: true }
  ])

  await click(button('粘贴 JSON 导入'))
  expect($<HTMLTextAreaElement>('[aria-label="导入 mcpServers JSON"] textarea')!.value).toBe('')
})

it('explains in Chinese why a paste was not imported, without echoing credentials', async () => {
  await open({ mcpServers: [github] })
  await click(button('粘贴 JSON 导入'))
  const area = () => $<HTMLTextAreaElement>('[aria-label="导入 mcpServers JSON"] textarea')!
  const importNow = () => click(button('解析并导入', $('[aria-label="导入 mcpServers JSON"]')!))
  const alert = () => $('[aria-label="导入 mcpServers JSON"] [role=alert]')?.textContent ?? ''

  await type(area(), '{\n  "mcpServers": {\n    "a": { "command": "a.exe" }\n    "b": {}\n  }\n}')
  await importNow()
  expect(alert()).toMatch(/^没有导入任何服务器：JSON 格式有误（第 4 行第 \d+ 列附近），请检查逗号、引号和括号是否成对。$/)

  await type(area(), '{ "mcpServers": { "live": { "type": "sse", "url": "https://x.example.com/sse" },'
    + ' "web": { "url": "https://x.example.com/mcp", "headers": { "Authorization": "Bearer sk-LITERAL" } },'
    + ' "bad name": { "command": "x" }, "sh": { "command": "powershell.exe", "args": ["-c", "x"] } } }')
  await importNow()
  const text = alert()
  expect(text).toContain('「live」使用 SSE 传输，Baton 目前只支持 stdio 和 HTTP。')
  expect(text).toContain('「web」的 headers 无法导入')
  expect(text).toContain('「bad name」的名称只能用字母、数字、下划线或连字符')
  expect(text).toContain('「sh」的 stdio command')
  expect(text).not.toContain('sk-LITERAL')
  expect($$('[aria-label="导入 mcpServers JSON"] [role=alert] li')).toHaveLength(4)
  expect(rows()).toHaveLength(1)
  expect($('.settings-foot.dirty')).toBeNull()

  await type(area(), '{ "servers": [] }')
  expect(alert()).toBe('')
  await importNow()
  expect(alert()).toContain('没有找到 mcpServers')

  await type(area(), '"notes": { "command": "notes-mcp" }')
  await importNow()
  expect(rows().map(r => r.querySelector('b')?.textContent)).toEqual(['github', 'notes'])
})

it('shows per-variable set/unset badges and warns before send when an enabled MCP server is missing an env var', async () => {
  const checkMcpEnvKeys = vi.fn(async (keys: string[]) => Object.fromEntries(keys.map(k => [k, k === 'GITHUB_TOKEN'])))
  vi.stubGlobal('baton', {
    getArcAgi2: vi.fn().mockRejectedValue(Error('offline')),
    getOctathlon: vi.fn().mockRejectedValue(Error('offline')),
    checkMcpEnvKeys
  })
  const reader: McpServerConfig = { id: 'id-reader', name: 'reader', transport: 'stdio', command: 'reader.exe',
    envKeys: ['READER_KEY'], enabled: true, readOnly: true }
  await open({ mcpServers: [github, reader] })
  expect(checkMcpEnvKeys).toHaveBeenCalledWith(['GITHUB_TOKEN', 'READER_KEY'])

  const ghPill = row('github').querySelector('.mcp-env-pill')!
  expect(ghPill.textContent).toBe('已设置')
  expect(ghPill.getAttribute('data-tone')).toBe('ok')
  const rdPill = row('reader').querySelector('.mcp-env-pill')!
  expect(rdPill.textContent).toBe('未设置')
  expect(rdPill.getAttribute('data-tone')).toBe('bad')

  const warn = $('.mcp-warn')!
  expect(warn.textContent).toContain('reader（READER_KEY）')
  expect(warn.textContent).toContain('重启 Baton')

  // Disabling the server clears the active warning and softens the row badge from bad to warn.
  await click(row('reader').querySelector('input[role=switch]')!)
  expect($('.mcp-warn')).toBeNull()
  expect(row('reader').querySelector('.mcp-env-pill')?.getAttribute('data-tone')).toBe('warn')
})
