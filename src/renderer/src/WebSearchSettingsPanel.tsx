import { msg } from '../../shared/locale'
import { useEffect, useState } from 'react'
import type { WebSearchKeyProvider, WebSearchSettings } from '../../shared/types'
import { isWebSearchKeyProvider } from '../../shared/webSearch'

export const searchProviderLabels = {
  get auto() { return msg('DuckDuckGo Lite（默认，无需 API Key）') },
  tavily: 'Tavily',
  brave: 'Brave Search',
  get searxng() { return msg('SearXNG（自建）') }
} satisfies Record<WebSearchSettings['provider'], string>

function ProviderKey({ provider }: { provider: WebSearchKeyProvider }) {
  const name = searchProviderLabels[provider]
  const [stored, setStored] = useState<boolean>()
  const [key, setKey] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')

  useEffect(() => {
    let active = true
    void window.baton.getWebSearchKeyStatus().then(status => {
      if (active) setStored(status[provider])
    }, () => {
      if (active) {
        setStored(false)
        setError(msg('无法读取 API Key 状态。仍可尝试保存新 Key。'))
      }
    })
    return () => { active = false }
  }, [provider])

  async function changeKey(next: string | null) {
    setBusy(true)
    setError('')
    setMessage('')
    try {
      await window.baton.setWebSearchKey(provider, next)
      setStored(next !== null)
      setKey('')
      setMessage(next === null ? msg('已清除 API Key。') : msg('已保存 API Key。'))
    } catch {
      // Credentials and raw IPC error data are never included in UI messages.
      setError(next === null ? msg('无法清除 API Key，请重试。') : msg('无法保存 API Key，请检查格式和系统加密存储后重试。'))
    } finally {
      setBusy(false)
    }
  }

  return <>
    <label className="field">{name} API Key
      <input type="password" autoComplete="off" spellCheck={false} maxLength={4096}
        placeholder={stored ? msg('已保存，可输入新 Key 替换') : msg('输入 API Key')} value={key} disabled={busy}
        onChange={e => { setKey(e.target.value); setMessage('') }}/>
    </label>
    <p className="muted small-text">{msg("API Key 用系统加密存储，与搜索引擎设置分开，即时保存且不回显。「已保存」不代表已验证 Key 可用。")}</p>
    <div className="actions">
      <button type="button" className="btn" disabled={busy || stored === undefined || !key.trim()} onClick={() => void changeKey(key.trim())}>{msg("保存 API Key")}</button>
      {stored && <button type="button" className="btn" disabled={busy}
        onClick={() => {
          if (confirm(msg('清除 ') + name + msg(' 的 API Key？仍使用此引擎时，搜索会失败，直到重新配置。'))) void changeKey(null)
        }}>{msg("清除 API Key")}</button>}
    </div>
    {message && <p className="muted small-text" role="status">{message}</p>}
    {error && <p className="error-box" role="alert">{error}</p>}
  </>
}

export default function WebSearchSettingsPanel({ value, onChange }: {
  value?: WebSearchSettings
  onChange: (next: WebSearchSettings) => void
}) {
  const provider = value?.provider ?? 'auto'
  return <section className="settings-card">
    <h3>{msg("搜索引擎")}</h3>
    <p className="muted small-text">{msg("只影响 Baton 代为执行的网页搜索。Codex、Claude 等客户端的原生搜索不受影响；这里不会替你开启聊天联网。")}</p>
    <label className="field">{msg("Baton 搜索引擎")}<select value={provider} onChange={e => {
        const next = e.target.value
        if (next === 'auto' || next === 'searxng' || isWebSearchKeyProvider(next)) onChange({ provider: next })
      }}>
        {Object.entries(searchProviderLabels).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
      </select>
    </label>
    {provider === 'auto' && <p className="muted small-text">{msg("不需要账号或 Key。若默认服务限流，可改用其他引擎；不会自动把关键词转发给备用引擎。")}</p>}
    {isWebSearchKeyProvider(provider) && <ProviderKey key={provider} provider={provider}/>}
    {provider === 'searxng' && <>
      <label className="field">{msg("SearXNG 实例地址")}<input type="url" spellCheck={false} maxLength={2048} placeholder="https://search.example.com"
          value={value?.baseUrl ?? ''} onChange={e => onChange({ provider, baseUrl: e.target.value })}/>
      </label>
      <p className="muted small-text">{msg("选用你信任、可从公网访问且启用了 JSON 搜索结果的实例。建议用 HTTPS，地址不要带账号密码或查询参数。")}</p>
    </>}
    <p className="muted small-text">{msg("搜索关键词会发给所选引擎；修改引擎后点页面底部的「保存」。")}</p>
  </section>
}
