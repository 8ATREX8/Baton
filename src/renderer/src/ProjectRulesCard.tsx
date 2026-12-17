import { msg } from '../../shared/locale'
import { useEffect, useState } from 'react'
import type { ProjectRulesInfo } from '../../shared/types'
import { cleanError } from './ui'
import { Icon } from './icons'
import './skills-rules.css'

const PRIMARY = '.baton/rules.md'
const count = (n: number) => n.toLocaleString('zh-CN')

/**
 * The project's standing rules: whether each turn carries them, which files were found, and the text a turn
 * would actually receive. The switch belongs to the settings draft (saved with the page); reading the files and
 * creating the template act at once.
 */
export default function ProjectRulesCard({ repo, enabled, onToggle }: {
  repo: string
  enabled: boolean
  onToggle: (enabled: boolean) => void
}) {
  const inspect = window.baton?.inspectProjectRules, init = window.baton?.initProjectRules
  const [state, setState] = useState<{ repo: string; info?: ProjectRulesInfo; error?: string }>()
  const [busy, setBusy] = useState(false)
  const [created, setCreated] = useState('')
  useEffect(() => {
    setCreated('')
    if (typeof inspect !== 'function') return
    let live = true
    Promise.resolve().then(() => inspect(repo))
      .then(info => { if (live) setState({ repo, info }) }, err => { if (live) setState({ repo, error: cleanError(err) }) })
    return () => { live = false }
  }, [repo, inspect])
  const current = state?.repo === repo ? state : undefined
  const info = current?.info
  async function create() {
    if (typeof init !== 'function' || busy) return
    setBusy(true)
    try {
      setState({ repo, info: await init(repo) })
      setCreated(msg('已创建 ') + PRIMARY + msg('。提交到 Git 后，新回合才会从快照读到它。'))
    } catch (err) {
      setState(s => ({ repo, info: s?.repo === repo ? s.info : undefined, error: cleanError(err) }))
    } finally { setBusy(false) }
  }
  const hasPrimary = !!info?.sources.some(s => s.path === PRIMARY)
  return <section className="settings-card rules-card" aria-label={msg("项目长期规范")}>
    <h3><Icon name="file"/>{msg("项目长期规范")}</h3>
    <p className="muted small-text">{msg("依次查找")} <code>.baton/rules.md</code>{msg("、")}<code>BATON.md</code>{msg("，都没有时再查找其他兼容的项目规范文件")}{msg("。 规范只作为项目约定参考，不改变权限与审批。")}</p>
    <label className="check"><input type="checkbox" checked={enabled} onChange={e => onToggle(e.target.checked)}/>{msg("每次对话自动注入项目规范")}</label>
    {typeof inspect !== 'function' ? <p className="muted small-text">{msg("当前版本无法检测项目规范文件。")}</p>
      : !current ? <p className="muted small-text" role="status">{msg("正在检测规范文件…")}</p>
      : <>
        {current.error && <p className="rules-error" role="alert">{current.error}</p>}
        {info && (info.sources.length ? <ul className="rules-sources" aria-label={msg("检测到的规范文件")}>
          {info.sources.map(s => <li key={s.path}>
            <code>{s.label}</code>
            <span className="rules-chars">{count(s.chars)} {msg("字")}</span>
            {s.truncated && <span className="rules-tag" data-tone="warn">{msg("已截断")}</span>}
          </li>)}
        </ul> : <p className="muted small-text">{msg("没有检测到规范文件。")}</p>)}
        {!enabled && info && info.sources.length > 0 && <p className="rules-note">{msg("已关闭注入：下面的正文仅供查看，新回合不会带上。")}</p>}
        {info?.preview && <details className="rules-preview">
          <summary>{msg("查看生效正文")} <small>{count(info.totalChars)} {msg("字")}{info.truncated ? msg(' · 超出预算已截断') : ''}</small></summary>
          <pre>{info.preview}</pre>
        </details>}
        {info && !hasPrimary && typeof init === 'function' && <div className="rules-actions">
          <button className="btn" disabled={busy} onClick={() => void create()}>{busy ? msg('正在创建…') : msg('创建 ') + PRIMARY + msg(' 模板')}</button>
          <small className="muted">{msg("只在文件不存在时创建，已有内容不会被覆盖。")}</small>
        </div>}
        {created && <p className="rules-note" data-tone="ok" role="status">{created}</p>}
      </>}
  </section>
}
