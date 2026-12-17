import { msg } from '../../shared/locale'
import { useEffect, useState } from 'react'
import type { McpServerConfig, ModelConnection } from '../../shared/types'
import { validateMcpServers } from '../../shared/mcpConfig'
import { protocolCapabilities } from '../../shared/protocolCapabilities'
import { protocolNames } from './ConnectionGuide'
import { Icon } from './icons'
import { mergeMcpServers, parseMcpImport } from './mcpImport'
import './mcp.css'

interface Form {
  /** The server being edited; a new one has none. */
  id?: string
  name: string
  transport: 'stdio' | 'http'
  command: string
  args: string
  url: string
  envKeys: string
  readOnly: boolean
  enabled: boolean
}

const blank: Form = { name: '', transport: 'stdio', command: '', args: '', url: '', envKeys: '', readOnly: false, enabled: true }
const formOf = (s: McpServerConfig): Form => ({
  id: s.id, name: s.name, transport: s.transport, command: s.command ?? '', args: (s.args ?? []).join('\n'), url: s.url ?? '',
  envKeys: (s.envKeys ?? []).join(', '), readOnly: !!s.readOnly, enabled: s.enabled
})
const TRANSPORT_LABEL = { stdio: 'stdio', http: 'HTTP' } as const

/** Build the declaration a form describes, or say in plain words what is wrong with it. */
function serverOf(form: Form, others: readonly McpServerConfig[]): McpServerConfig | string {
  const name = form.name.trim()
  if (!name) return msg('请填写名称。')
  if (others.some(s => s.name.toLowerCase() === name.toLowerCase())) return msg('名称「') + name + msg('」已被其他服务器使用（不区分大小写）。')
  const envKeys = form.envKeys.split(/[\s,，]+/).filter(Boolean)
  const args = form.args.split('\n').map(a => a.trim()).filter(Boolean)
  const command = form.command.trim(), url = form.url.trim()
  if (form.transport === 'stdio' && !command) return msg('请填写启动命令。')
  if (form.transport === 'http' && !url) return msg('请填写服务地址。')
  const candidate = {
    id: form.id ?? crypto.randomUUID(), name, transport: form.transport, enabled: form.enabled,
    ...(form.readOnly && { readOnly: true }),
    ...(form.transport === 'stdio' ? { command, ...(args.length && { args }) } : { url }),
    ...(envKeys.length && { envKeys })
  }
  try { return validateMcpServers([candidate])![0] } catch (err) {
    return String((err as Error).message)
      .replace(/^MCP 第 1 项的 ?/, '')
      .replace(/） 无效$/, msg('）无效'))
      .replace(/([\u4e00-\u9fff])\s*envKeys\s*([\u4e00-\u9fff])/g, msg('$1环境变量名$2'))
      .replace(/envKeys/g, msg('环境变量名')) + msg("。")
  }
}

/**
 * Settings page for the MCP servers Baton declares to model connections that can take them. The list lives in
 * the settings draft and is saved with the page; credentials are only ever named, never stored.
 */
export default function McpPanel({ servers, connections, onChange }: {
  servers: readonly McpServerConfig[]
  connections: readonly ModelConnection[]
  onChange: (next: McpServerConfig[]) => void
}) {
  const [form, setForm] = useState<Form | null>(null)
  const [formError, setFormError] = useState('')
  const [paste, setPaste] = useState('')
  const [importOpen, setImportOpen] = useState(false)
  const [importErrors, setImportErrors] = useState<string[]>([])
  const [notice, setNotice] = useState<string[]>([])
  const [envStatus, setEnvStatus] = useState<Record<string, boolean>>({})

  const envKeyList = [...new Set(servers.flatMap(s => s.envKeys ?? []))].sort()
  const envKeySig = envKeyList.join('\0')
  useEffect(() => {
    const check = window.baton?.checkMcpEnvKeys
    if (!envKeySig || typeof check !== 'function') { setEnvStatus({}); return }
    let live = true
    Promise.resolve().then(() => check(envKeySig.split('\0')))
      .then(result => { if (live && result && typeof result === 'object') setEnvStatus(result) }, () => { if (live) setEnvStatus({}) })
    return () => { live = false }
  }, [envKeySig])

  const enabled = connections.filter(c => c.models.some(m => m.enabled))
  const passing = enabled.filter(c => protocolCapabilities[c.protocol]?.mcpPassthrough === 'claude-config')
  const active = servers.filter(s => s.enabled).length
  const missingEnabled = servers.flatMap(s => {
    if (!s.enabled || !s.envKeys?.length) return []
    const missing = s.envKeys.filter(key => envStatus[key] === false)
    return missing.length ? [{ name: s.name, missing }] : []
  })

  function open(next: Form) { setForm(next); setFormError(''); setNotice([]) }
  function patch(change: Partial<Form>) { setForm(f => f && { ...f, ...change }) }
  function submit() {
    if (!form) return
    const result = serverOf(form, servers.filter(s => s.id !== form.id))
    if (typeof result === 'string') { setFormError(result); return }
    onChange(form.id ? servers.map(s => s.id === form.id ? result : s) : [...servers, result])
    setNotice([(form.id ? msg('已更新') : msg('已添加')) + msg("「") + result.name + msg('」，点「保存」后生效。')])
    setForm(null)
  }
  function remove(server: McpServerConfig) {
    if (!confirm(msg('删除 MCP 服务器「') + server.name + msg('」？点「保存」后生效。'))) return
    onChange(servers.filter(s => s.id !== server.id))
    if (form?.id === server.id) setForm(null)
    setNotice([msg('已删除「') + server.name + msg('」，点「保存」后生效。')])
  }
  function importPaste() {
    const result = parseMcpImport(paste)
    if (!result.ok) { setImportErrors(result.errors); return }
    const { next, added, replaced } = mergeMcpServers(servers, result.servers)
    if (next.length > 50) { setImportErrors([msg('导入后共 ') + next.length + msg(' 项，最多只能配置 50 个 MCP 服务器。')]); return }
    onChange(next)
    // The paste may hold credential values; do not keep it on screen once its names are taken.
    setPaste('')
    setImportErrors([])
    setImportOpen(false)
    setNotice([
      msg('已导入') + (added.length ? ' ' + added.length + msg(' 个新服务器') : '') + (added.length && replaced.length ? msg("，") : '') +
        (replaced.length ? msg('更新') + replaced.map(n => msg("「") + n + msg("」")).join(msg("、")) + msg('（保留原来的启停状态）') : '') + msg('，点「保存」后生效。'),
      ...result.notes
    ])
  }

  return <section className="mcp-panel">
    <div className="settings-card mcp-support" aria-label={msg("MCP 透传支持")}>
      <h3><Icon name="plug"/>{msg("哪些模型会收到这些工具")}</h3>
      {!enabled.length ? <p className="mcp-summary" data-tone="warn">{msg("还没有启用的模型连接，先到「模型连接」启用模型。")}</p>
        : passing.length ? <p className="mcp-summary" data-tone="ok">
          {passing.map(c => c.name).join(msg("、")) + (active ? msg(' 每轮会收到已启用的 ') + active + msg(' 个服务器') : msg(' 支持 MCP 透传，目前没有启用的服务器'))}
          {passing.length < enabled.length && msg('；其他连接暂不透传')}{msg("。")}</p>
        : <p className="mcp-summary" data-tone="warn">{msg("当前启用的模型连接都不支持 MCP 透传。这里的配置会保存，但暂时不会被任何模型使用。")}</p>}
      {enabled.length > 0 && <ul className="mcp-connections" aria-label={msg("已启用的模型连接")}>
        {enabled.map(c => {
          const caps = protocolCapabilities[c.protocol]
          const ok = caps?.mcpPassthrough === 'claude-config'
          return <li key={c.id}>
            <b>{c.name}</b>
            <span className="muted small-text">{protocolNames[c.protocol] ?? c.protocol}</span>
            <span className="mcp-pill" data-tone={ok ? 'ok' : 'off'}>{ok ? msg('支持透传') : msg('不透传')}</span>
            {caps?.mcpNote && <small className="mcp-conn-note">{caps.mcpNote}</small>}
          </li>
        })}
      </ul>}
      <p className="muted small-text">{msg("规划、讨论、复核和只读聊天只带标记为「只读」的服务器；「手动确认」权限下不透传外部工具。 凭证只填环境变量名，值放在系统环境变量里，Baton 不保存。")}</p>
    </div>

    <div className="mcp-toolbar">
      <span className="muted small-text">{servers.length ? msg('共 ') + servers.length + msg(' 个，已启用 ') + active + msg(' 个') : ''}</span>
      <span className="mcp-toolbar-actions">
        <button className="btn" aria-expanded={importOpen} onClick={() => { setImportOpen(o => !o); setImportErrors([]) }}>
          <Icon name="download" size={14}/>{msg("粘贴 JSON 导入")}</button>
        <button className="btn" onClick={() => open(blank)}><Icon name="plus" size={14}/>{msg("添加服务器")}</button>
      </span>
    </div>
    {notice.map(n => <p key={n} className="mcp-notice" role="status">{n}</p>)}
    {missingEnabled.length > 0 && <p className="mcp-warn" role="status">{msg("以下已启用的 MCP 服务器缺少系统环境变量，发送消息前请在系统环境变量中设置并重启 Baton，或先停用对应服务器：")}{missingEnabled.map(item => `${item.name}（${item.missing.join(msg("、"))}）`).join(msg("；"))}{msg("。\n    ")}</p>}

    {importOpen && <div className="settings-card mcp-import" role="form" aria-label={msg("导入 mcpServers JSON")}>
      <h3><Icon name="download"/>{msg("粘贴 mcpServers JSON")}</h3>
      <p className="muted small-text">{msg("支持 Claude Desktop、Claude Code 等常见格式：完整的")} <code>{'{ "mcpServers": { … } }'}</code>{msg("、不带外层的名称映射，或单个")} <code>{msg('"名称": { … }')}</code>{msg("。同名服务器会被更新。")}</p>
      <textarea rows={8} className="mono" spellCheck={false} aria-label="mcpServers JSON" value={paste}
        placeholder={'{\n  "mcpServers": {\n    "github": { "command": "github-mcp.exe", "args": ["stdio"], "env": { "GITHUB_TOKEN": "" } }\n  }\n}'}
        onChange={e => { setPaste(e.target.value); setImportErrors([]) }}/>
      {importErrors.length > 0 && <div className="mcp-error" role="alert">
        <b>{msg("没有导入任何服务器：")}</b>
        <ul>{importErrors.map(e => <li key={e}>{e}</li>)}</ul>
      </div>}
      <div className="mcp-form-actions">
        <button className="btn" onClick={() => { setImportOpen(false); setPaste(''); setImportErrors([]) }}>{msg("取消")}</button>
        <button className="btn primary" disabled={!paste.trim()} onClick={importPaste}>{msg("解析并导入")}</button>
      </div>
    </div>}

    {form && <div className="settings-card mcp-form" role="form" aria-label={form.id ? msg('编辑 MCP 服务器') : msg('添加 MCP 服务器')}>
      <h3><Icon name={form.id ? 'edit' : 'plus'}/>{form.id ? msg('编辑「') + (servers.find(s => s.id === form.id)?.name ?? form.name) + msg("」") : msg('添加 MCP 服务器')}</h3>
      <label className="field">{msg("名称")}<input placeholder={msg("例如 github")} maxLength={64} value={form.name} onChange={e => patch({ name: e.target.value })}/>
        <small className="muted">{msg("字母、数字、下划线或连字符，模型里显示为工具前缀。")}</small></label>
      <div className="field">
        <span>{msg("传输方式")}</span>
        <div className="mcp-choice" role="radiogroup" aria-label={msg("传输方式")}>
          {(['stdio', 'http'] as const).map(t => <label key={t} className="check">
            <input type="radio" name="mcp-transport" value={t} checked={form.transport === t} onChange={() => patch({ transport: t })}/>
            {t === 'stdio' ? msg('stdio（本机程序）') : msg('HTTP（远程地址）')}
          </label>)}
        </div>
      </div>
      {form.transport === 'stdio' ? <>
        <label className="field">{msg("启动命令")}<input className="mono" placeholder={msg("github-mcp-server 或 C:\\Tools\\server.exe")} value={form.command}
          onChange={e => patch({ command: e.target.value })}/>
          <small className="muted">{msg("单个程序名或绝对路径；Windows 需是 .exe，不接受 cmd、PowerShell 或脚本。")}</small></label>
        <label className="field">{msg("参数")}<textarea rows={3} className="mono" placeholder={msg('每行一个参数，例如\nstdio')} value={form.args}
          onChange={e => patch({ args: e.target.value })}/></label>
      </> : <label className="field">{msg("服务地址")}<input className="mono" placeholder="https://mcp.example.com/mcp" value={form.url}
        onChange={e => patch({ url: e.target.value })}/>
        <small className="muted">{msg("不能包含账号、查询参数或片段。")}</small></label>}
      <label className="field">{msg("凭证环境变量名")}<input className="mono" placeholder={form.transport === 'http' ? msg('例如 EXAMPLE_TOKEN（仅 HTTPS，作为 Bearer 令牌）') : msg('例如 GITHUB_TOKEN, SLACK_TOKEN')}
        value={form.envKeys} onChange={e => patch({ envKeys: e.target.value })}/>
        <small className="muted">{msg("只填变量名，用逗号或空格分隔。启动模型前若未设置会提示。")}</small></label>
      <div className="mcp-choice">
        <label className="check"><input type="checkbox" checked={form.readOnly} onChange={e => patch({ readOnly: e.target.checked })}/>{msg("只读服务器（不会修改任何数据，规划和讨论回合也可使用）")}</label>
        <label className="check"><input type="checkbox" checked={form.enabled} onChange={e => patch({ enabled: e.target.checked })}/>{msg("启用")}</label>
      </div>
      {formError && <p className="mcp-error" role="alert">{formError}</p>}
      <div className="mcp-form-actions">
        <button className="btn" onClick={() => { setForm(null); setFormError('') }}>{msg("取消")}</button>
        <button className="btn primary" onClick={submit}>{form.id ? msg('更新') : msg('添加')}</button>
      </div>
    </div>}

    {!servers.length ? <p className="muted mcp-empty">{msg("还没有 MCP 服务器。可以手动添加，或粘贴现有的 mcpServers JSON。")}</p>
      : <ul className="mcp-list" aria-label={msg("MCP 服务器")}>
        {servers.map(s => <li key={s.id} className="mcp-row" data-enabled={s.enabled}>
          <div className="mcp-row-head">
            <label className="mcp-switch" title={s.enabled ? msg('已启用') : msg('已停用')}>
              <input type="checkbox" role="switch" aria-label={msg('启用 ') + s.name} checked={s.enabled}
                onChange={e => onChange(servers.map(x => x.id === s.id ? { ...x, enabled: e.target.checked } : x))}/>
              <span aria-hidden="true"/>
            </label>
            <b>{s.name}</b>
            <span className="mcp-pill" data-transport={s.transport}>{TRANSPORT_LABEL[s.transport]}</span>
            {s.readOnly && <span className="mcp-pill" data-tone="ok" title={msg("规划、讨论、复核和只读聊天也会使用")}>{msg("只读")}</span>}
            {!s.enabled && <span className="mcp-pill" data-tone="off">{msg("已停用")}</span>}
            <span className="mcp-row-actions">
              <button className="link" onClick={() => open(formOf(s))}>{msg("编辑")}</button>
              <button className="link bad-text" onClick={() => remove(s)}>{msg("删除")}</button>
            </span>
          </div>
          <code className="mcp-row-target">{s.transport === 'stdio' ? [s.command, ...(s.args ?? [])].join(' ') : s.url}</code>
          <small className="muted">
            {s.readOnly ? msg('只读：所有回合都可使用') : msg('仅在可写入的回合使用')}
            {s.envKeys?.length ? <span className="mcp-env-list"> {msg("· 环境变量")} {s.envKeys.map((key, idx) => {
              const present = envStatus[key]
              return <span key={key} className="mcp-env-item">
                {idx > 0 ? msg("、") : ''}
                {key}
                {present !== undefined && <span className="mcp-env-pill" data-tone={present ? 'ok' : s.enabled ? 'bad' : 'warn'}>
                  {present ? msg('已设置') : msg('未设置')}
                </span>}
              </span>
            })}</span> : null}
          </small>
        </li>)}
      </ul>}
  </section>
}
