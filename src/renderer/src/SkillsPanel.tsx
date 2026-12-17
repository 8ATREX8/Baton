import { msg } from '../../shared/locale'
import { useEffect, useState } from 'react'
import type { JobMode, SkillDraft, SkillEntry, SkillScope } from '../../shared/types'
import { cleanError } from './ui'
import { Icon } from './icons'
import { invalidateSkills, isExternalSkill, MODE_LABEL, SCOPE_LABEL, SKILL_MODES, skillSummary } from './skillsStore'
import './skills-rules.css'

type Filter = 'all' | SkillScope
const FILTERS: Filter[] = ['all', 'project', 'global', 'external-project', 'external-global', 'builtin']
const TRIGGER = /^[a-z][a-z0-9_-]{0,31}$/
const number = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 })

interface Form {
  /** A copy has no editing source: saves can write only to managed scopes. */
  editing?: SkillEntry
  copiedExternal?: SkillEntry
  draft: SkillDraft
}

const blank = (scope: SkillDraft['scope']): SkillDraft => ({ trigger: '', title: '', description: '', content: '', scope })
const draftOf = (skill: SkillEntry, scope: SkillDraft['scope']): SkillDraft => ({
  trigger: skill.trigger, title: skill.title, description: skill.description === skill.title && skill.scope === 'builtin' ? '' : skill.description,
  content: skill.content, scope, ...(skill.modes?.length ? { modes: [...skill.modes] } : {})
})

function canEdit(skill: SkillEntry): skill is SkillEntry & { scope: SkillDraft['scope'] } {
  return skill.editable && (skill.scope === 'project' || skill.scope === 'global')
}

function skillSize(skill: SkillEntry) {
  const bytes = skill.sizeBytes ?? new TextEncoder().encode(skill.content).length
  const size = bytes >= 1024 ? number.format(bytes / 1024) + ' KiB' : number.format(bytes) + ' B'
  return msg("约 {0} 字符 · {1}", number.format(skill.content.length), size)
}

function overrideHintFor(skill: SkillEntry, scope: SkillDraft['scope']) {
  const trigger = '/' + skill.trigger
  if (skill.scope === scope) return msg("将替换现有的{0} {1}。", SCOPE_LABEL[scope], trigger)
  if (skill.scope === 'project') {
    const action = skill.overrides?.includes('global') ? msg('将替换现有的全局版本') : msg('将保存全局版本')
    return msg("当前项目已存在同名 {0}，项目版本优先；{1}，不会影响本项目。", trigger, action)
  }
  if (skill.scope === 'builtin') return msg("将覆盖内置 {0}（删除此{1}版本后可恢复内置版本）。", trigger, SCOPE_LABEL[scope])
  if (isExternalSkill(skill.scope)) return msg("将覆盖{0} {1}（不修改外部原文件）。", SCOPE_LABEL[skill.scope], trigger)
  return msg("将覆盖全局 {0}{1}。", trigger, skill.overrides?.includes('builtin') ? msg('（该触发词同时覆盖了内置版本）') : '')
}

/**
 * Settings page for the `/` skills: every source in one list, a filter by source, and an editor that saves
 * straight to disk through the main process. Read-only skills can be previewed or copied to a managed scope.
 */
export default function SkillsPanel({ repo }: { repo: string }) {
  const api = window.baton
  const supported = typeof api?.listSkills === 'function'
  const [list, setList] = useState<SkillEntry[] | null>(null)
  const [loadError, setLoadError] = useState('')
  const [filter, setFilter] = useState<Filter>('all')
  const [form, setForm] = useState<Form | null>(null)
  const [formError, setFormError] = useState('')
  const [busy, setBusy] = useState(false)
  const [preview, setPreview] = useState('')
  const [notice, setNotice] = useState('')
  useEffect(() => {
    if (!supported) return
    let live = true
    setList(null)
    Promise.resolve().then(() => api.listSkills(repo || undefined))
      .then(r => { if (live) { setList(r); setLoadError('') } }, err => { if (live) { setList([]); setLoadError(cleanError(err)) } })
    return () => { live = false }
  }, [repo, supported, api])

  if (!supported) return <section className="settings-card"><p className="muted">{msg("当前版本不支持 Skills 管理。")}</p></section>

  const shown = (list ?? []).filter(s => filter === 'all' || s.scope === filter)
  const countOf = (f: Filter) => (list ?? []).filter(s => f === 'all' || s.scope === f).length
  const defaultScope: SkillDraft['scope'] = repo ? 'project' : 'global'
  function open(next: Form) { setForm(next); setFormError(''); setNotice('') }
  function patch(change: Partial<SkillDraft>) { setForm(f => f && { ...f, draft: { ...f.draft, ...change } }) }
  function toggleMode(mode: JobMode, on: boolean) {
    if (!form) return
    const modes = SKILL_MODES.filter(m => m === mode ? on : form.draft.modes?.includes(m))
    patch({ modes: modes.length ? modes : undefined })
  }
  async function save() {
    if (!form || busy) return
    setBusy(true)
    setFormError('')
    try {
      const { draft } = form
      const clean: SkillDraft = { ...draft, trigger: draft.trigger.trim(), title: draft.title.trim(), description: draft.description?.trim() ?? '' }
      setList(await api.saveSkill(clean, repo || undefined))
      invalidateSkills()
      setNotice(msg('已保存 /') + clean.trigger + msg("（") + SCOPE_LABEL[clean.scope] + msg("）"))
      setForm(null)
    } catch (err) { setFormError(cleanError(err)) } finally { setBusy(false) }
  }
  async function remove(skill: SkillEntry) {
    if (!canEdit(skill) || busy) return
    if (!confirm(msg('删除') + SCOPE_LABEL[skill.scope] + msg(" Skill「/") + skill.trigger + msg('」？对应的文件会被移除，无法撤销。'))) return
    setBusy(true)
    setLoadError('')
    try {
      setList(await api.deleteSkill(skill.trigger, skill.scope, repo || undefined))
      invalidateSkills()
      setNotice(msg('已删除 /') + skill.trigger)
      if (form?.editing?.id === skill.id) setForm(null)
    } catch (err) { setLoadError(cleanError(err)) } finally { setBusy(false) }
  }

  const triggerHint = form && form.draft.trigger && !TRIGGER.test(form.draft.trigger.trim())
  const candidateTrigger = form && !form.editing ? form.draft.trigger.trim() : ''
  const matchingSkill = candidateTrigger && TRIGGER.test(candidateTrigger)
    ? (list ?? []).find(s => s.trigger === candidateTrigger)
    : undefined
  const overrideHint = form && matchingSkill ? overrideHintFor(matchingSkill, form.draft.scope) : ''
  const shadowed = filter === 'all' ? [] : (list ?? []).filter(s => s.overrides?.includes(filter))
  const formLabel = form?.editing ? msg('编辑 Skill') : form?.copiedExternal ? msg('复制覆盖 Skill') : msg('新建 Skill')
  return <section className="skills-panel">
    <div className="skills-toolbar">
      <div className="skills-filter" role="group" aria-label={msg("按来源筛选")}>
        {FILTERS.map(f => <button key={f} type="button" aria-pressed={filter === f} onClick={() => setFilter(f)}>
          {f === 'all' ? msg('全部') : SCOPE_LABEL[f]}<small>{countOf(f)}</small>
        </button>)}
      </div>
      <button className="btn" disabled={busy} onClick={() => open({ draft: blank(defaultScope) })}><Icon name="plus" size={14}/>{msg("新建 Skill")}</button>
    </div>
    {notice && <p className="skills-notice" role="status">{notice}</p>}
    {loadError && <p className="rules-error" role="alert">{loadError}</p>}

    {form && <div className="settings-card skill-form" role="form" aria-label={formLabel}>
      <h3><Icon name={form.editing ? 'edit' : 'plus'}/>{form.editing ? msg('编辑 /') + form.editing.trigger
        : form.copiedExternal ? msg('复制覆盖 /') + form.copiedExternal.trigger : msg('新建 Skill')}</h3>
      <div className="field">
        <span>{msg("保存到")}</span>
        <div className="skill-scope-choice" role="radiogroup" aria-label={msg("保存位置")}>
          {(['project', 'global'] as const).map(scope => <label key={scope} className="check">
            <input type="radio" name="skill-scope" value={scope} checked={form.draft.scope === scope}
              disabled={!!form.editing || (scope === 'project' && !repo)} onChange={() => patch({ scope })}/>
            {scope === 'project' ? msg('当前项目 .baton/skills') : msg('全局目录')}
          </label>)}
        </div>
        {!repo && <small className="muted">{msg("先在左侧选择项目，才能保存到项目。")}</small>}
        {form.copiedExternal && <small className="muted">{msg("只复制 Skill 正文和设置，不复制参考文件，也不修改外部原件。")}</small>}
      </div>
      <label className="field">{msg("触发词")}<input placeholder={msg("例如 handoff")} maxLength={32} value={form.draft.trigger} disabled={!!form.editing}
          onChange={e => patch({ trigger: e.target.value })} aria-invalid={triggerHint || undefined}/>
        {triggerHint ? <small className="bad-text">{msg("以小写字母开头，只用小写字母、数字、- 或 _，最多 32 个字符。")}</small>
          : overrideHint ? <small className="skill-override-warn" role="status">{overrideHint}</small>
          : <small className="muted">{msg("在消息行首输入 /触发词 即可选用。")}</small>}
      </label>
      <label className="field">{msg("标题")}<input value={form.draft.title} onChange={e => patch({ title: e.target.value })}/></label>
      <label className="field">{msg("简介")}<textarea rows={2} placeholder={msg("简要说明用途，显示在 / 菜单里")} value={form.draft.description ?? ''}
        onChange={e => patch({ description: e.target.value })}/></label>
      <label className="field">{msg("正文")}<textarea rows={6} value={form.draft.content} onChange={e => patch({ content: e.target.value })}/></label>
      <div className="field">
        <span>{msg("适用模式")} <small className="muted">{msg("都不勾选表示所有模式；其他模式仍可选用，只是排在后面")}</small></span>
        <div className="skill-modes">
          {SKILL_MODES.map(mode => <label key={mode} className="check"><input type="checkbox" checked={!!form.draft.modes?.includes(mode)}
            onChange={e => toggleMode(mode, e.target.checked)}/>{MODE_LABEL[mode]}</label>)}
        </div>
      </div>
      {formError && <p className="rules-error" role="alert">{formError}</p>}
      <div className="skill-form-actions">
        <button className="btn" disabled={busy} onClick={() => { setForm(null); setFormError('') }}>{msg("取消")}</button>
        <button className="btn primary" disabled={busy} onClick={() => void save()}>{busy ? msg('正在保存…') : msg('保存 Skill')}</button>
      </div>
    </div>}

    {list === null ? <p className="muted" role="status">{msg("正在读取 Skills…")}</p>
      : !shown.length ? <p className="muted">{filter === 'all' ? msg('还没有 Skill。') : msg('没有') + SCOPE_LABEL[filter] + msg(" Skill。")}</p>
      : <ul className="skill-list" aria-label="Skills">
        {shown.map(skill => <li key={skill.id} className="skill-row">
          <div className="skill-row-head">
            <code>/{skill.trigger}</code>
            <b>{skill.title}</b>
            <span className="skill-scope" data-scope={skill.scope}>{SCOPE_LABEL[skill.scope]}</span>
            {isExternalSkill(skill.scope) && <span className="skill-readonly-tag">{msg("外部只读")}</span>}
            {skill.overrides?.length ? <span className="skill-override-tag" title={msg('同名来源按优先级排列：') +
              [skill.scope, ...skill.overrides].map(s => SCOPE_LABEL[s]).join(' > ')}>{msg("已覆盖")}{skill.overrides.map(s => SCOPE_LABEL[s]).join(msg("、"))}
            </span> : null}
            <span className="skill-modes-tag">{skill.modes?.length ? skill.modes.map(m => MODE_LABEL[m]).join(' · ') : msg('所有模式')}</span>
            <small className="skill-size" title={msg("正文字数；有文件时显示整个文件的大小")}>{skillSize(skill)}</small>
            <span className="skill-row-actions">
              {canEdit(skill) ? <>
                <button className="link" disabled={busy} onClick={() => open({ editing: skill, draft: draftOf(skill, skill.scope) })}>{msg("编辑")}</button>
                <button className="link bad-text" disabled={busy} onClick={() => void remove(skill)}>{msg("删除")}</button>
              </> : <>
                <button className="link" aria-expanded={preview === skill.id} onClick={() => setPreview(p => p === skill.id ? '' : skill.id)}>
                  {preview === skill.id ? msg('收起') : msg('预览')}</button>
                <button className="link" disabled={busy} onClick={() => open({ draft: draftOf(skill, defaultScope),
                  ...(isExternalSkill(skill.scope) && { copiedExternal: skill }) })}>
                  {isExternalSkill(skill.scope) ? msg('复制覆盖') : skill.scope === 'builtin' ? msg('复制到项目定制') : msg('复制为可编辑')}</button>
              </>}
            </span>
          </div>
          {skillSummary(skill) && <p className="skill-row-desc">{skillSummary(skill)}</p>}
          {!skill.editable && !isExternalSkill(skill.scope) && skill.scope !== 'builtin' &&
            <p className="skill-row-desc muted">{msg("手工维护的文件，触发词与文件名不同，只读。")}</p>}
          {skill.filePath && <small className="skill-row-path mono">{skill.filePath}</small>}
          {skill.references?.length ? <details className="skill-references">
            <summary title={msg("只显示相对路径，不读取或运行参考文件")}>{msg("参考文件（")}{skill.references.length}{msg("）")}</summary>
            <ul>{skill.references.map(path => <li key={path}><code>{path}</code></li>)}</ul>
          </details> : null}
          {preview === skill.id && <pre className="skill-preview" aria-label={'/' + skill.trigger + msg(' 正文')}>{skill.content}</pre>}
        </li>)}
      </ul>}
    {filter !== 'all' && shadowed.length > 0 && <p className="rules-note" role="status">{msg("以下")}{SCOPE_LABEL[filter]} {msg("Skill 已被优先级更高的版本覆盖：")}{shadowed.map(s => msg("/{0}（已被{1}版本覆盖）", s.trigger, SCOPE_LABEL[s.scope])).join(msg("、"))}{msg("。\n    ")}</p>}
  </section>
}
