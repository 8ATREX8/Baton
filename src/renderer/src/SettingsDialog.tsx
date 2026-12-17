import { useLocale } from './LocaleProvider'
import { msg, translate, type MessageKey } from '../../shared/locale'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { FinalCheckMode, ModelConnection, RepoContextMode, RepoSettings, ReviewMode, Settings, Strategy } from '../../shared/types'
import { dispatchCatalog, NO_DISPATCH_MODELS, PROVIDER_FIRST } from '../../shared/dispatchPresets'
import { providerName } from '../../shared/providers'
import { cleanError, modelLabel, type Models } from './ui'
import SoulTeamModal from './SoulTeamModal'
import ConnectionsPanel from './ConnectionsPanel'
import ConnectionBudgets from './ConnectionBudgets'
import { validateBudgets } from '../../shared/connectionBudget'
import type { HistoryRow } from '../../shared/jobSync'
import CapabilitiesPanel from './CapabilitiesPanel'
import { captainConnection, captainProvider, DEFAULT_DISPATCH_SOUL, sameRef } from '../../shared/dispatchSoul'
import { permissionSupport } from '../../shared/permissionMode'
import { Icon, type IconName } from './icons'
import PaletteSettings from './PaletteSettings'
import type { Palette } from './hooks/useNavigation'
import SkillsPanel from './SkillsPanel'
import ProjectRulesCard from './ProjectRulesCard'
import McpPanel from './McpPanel'
import ArchivedConversations from './ArchivedConversations'
import WebSearchSettingsPanel, { searchProviderLabels } from './WebSearchSettingsPanel'
import { isWebSearchKeyProvider, validateWebSearchSettings } from '../../shared/webSearch'
import AboutUpdatePanel from './AboutUpdatePanel'
import type { UpdateCheckController } from './hooks/useUpdateCheck'

export type SettingsSection = 'connections' | 'models' | 'capabilities' | 'strategy' | 'mcp' | 'review' | 'budget' | 'templates' | 'skills' | 'appearance' | 'project' | 'archive' | 'webSearch' | 'about'
type Section = SettingsSection
const SEARCH_ALIASES: Partial<Record<Section, MessageKey>> = {
  connections: '账号 登录 密钥 接口 服务商 Codex Claude Gemini Antigravity',
  models: '默认模型 推理档 工具能力 授权',
  strategy: '调度 路由 候补',
  skills: '技能', archive: '归档', appearance: '主题 暗色 黑色 语言 中文 英文 简体中文',
  review: '并发 双审 评审', budget: '费用 余额 限额 Token 美元 每日上限 付费 避开',
  project: '宿主 验证 检查命令 测试 规则 依赖 git npm'
}
const sectionKeys: { group: MessageKey; items: { id: Section; icon: IconName; label: MessageKey | 'Skills'; desc: MessageKey }[] }[] = [
  { group: '模型', items: [
    { id: 'connections', icon: 'plug', label: '连接管理', desc: '管理 CLI 和 API 接入、凭证、并发与模型目录。' },
    { id: 'models', icon: 'gauge', label: '模型设置', desc: '按连接管理模型启停、推理强度、自动派单资格和 API 单价。' },
    { id: 'capabilities', icon: 'gauge', label: '能力与费效', desc: '查看 ARC-AGI-2 与 Octathlon 成绩。榜单仅供参考，派单由 SOUL 队长负责。' },
    { id: 'strategy', icon: 'route', label: '派单手册（SOUL）', desc: '队长会参考手册和模型特长分配任务、指定候补与验收员。保存后对新派单生效。' },
    { id: 'mcp', icon: 'terminal', label: 'MCP 工具', desc: '声明要交给模型使用的 MCP 服务器，支持透传的连接每轮会收到已启用的服务器。凭证只填环境变量名。修改后点「保存」生效。' }
  ] },
  { group: '聊天', items: [
    { id: 'webSearch', icon: 'globe', label: '联网搜索', desc: '为 Baton 代检索选择搜索引擎。每条消息是否联网，仍在聊天输入框的「权限」菜单里选择。' },
    { id: 'templates', icon: 'edit', label: '常用指令模板', desc: '在消息行首输入 / 和触发词，按回车展开模板。' },
    { id: 'skills', icon: 'sparkles', label: 'Skills', desc: '项目、全局与内置的可复用指令。在消息行首输入 / 选用，正文会展开到输入框。修改立即保存到磁盘。' },
    { id: 'archive', icon: 'archive', label: '已存档对话', desc: '查看所有项目的已存档对话。恢复后，对话会回到原项目的列表，聊天记录不会改变。' }
  ] },
  { group: '界面', items: [
    { id: 'appearance', icon: 'sparkles', label: '外观', desc: '配色风格，选中后立即生效。浅色、深色在侧栏底部的主题按钮切换。' }
  ] },
  { group: '质量与成本', items: [
    { id: 'review', icon: 'shield', label: '验收方式', desc: '子任务是否启用 AI 验收，是否终审，最多同时跑几个子任务。' },
    { id: 'budget', icon: 'wallet', label: '预算与额度', desc: '按连接设置每日上限，本机时间零点重置。任一上限达到后暂停该连接的新调用。' }
  ] },
  { group: '项目', items: [
    { id: 'project', icon: 'folder', label: '当前项目', desc: '子任务快速检查、合并前全量检查与项目长期规范。' }
  ] },
  { group: '通用', items: [
    { id: 'about', icon: 'info', label: '关于与更新', desc: '查看当前 Baton 版本并管理 GitHub Release 更新检查。' }
  ] }
]

export default function SettingsDialog(props: {
  settings: Settings
  strategies: Strategy[]
  models: Models | null
  connections: ModelConnection[]
  jobs: HistoryRow[]
  archivedConversations?: HistoryRow[][]
  savingSettings?: boolean
  onConnections: (list: ModelConnection[], models?: Models) => Promise<void>
  repo: string
  onSave: (s: Settings) => Promise<void>
  onStrategies: (list: Strategy[]) => void
  /** Section to open on, e.g. from the model picker's "manage connections" or the budget chip. */
  initialSection?: Section
  budgetAgent?: string
  /** The colour palette and how to change it; it applies at once and is not part of the saved settings. */
  palette?: Palette
  onPalette?: (palette: Palette) => void
  updateCheck?: UpdateCheckController
  onClose: () => void
}) {
  const focusBudget = props.initialSection === 'budget' ? (props.budgetAgent ?? props.connections[0]?.id) : undefined
  const { strategies, repo } = props
  const models = useMemo(() => props.models && dispatchCatalog(props.models), [props.models])
  const [draft, setDraft] = useState<Settings>(() => structuredClone(props.settings))
  const [error, setError] = useState('')
  const [section, setSection] = useState<Section>(props.initialSection ?? 'strategy')
  useLocale()
  const [filter, setFilter] = useState('')
  const scroll = useRef<HTMLDivElement>(null)
  useEffect(() => { if (scroll.current) scroll.current.scrollTop = 0 }, [section])
  const query = filter.trim().toLowerCase()
  const sections = sectionKeys.map(({ group, items }) => ({
    group: msg(group),
    items: items.map(item => {
      const alias = SEARCH_ALIASES[item.id]
      const keys = [group, item.desc, ...(item.label === 'Skills' ? [] : [item.label]), ...(alias ? [alias] : [])]
      const search = [item.id, ...keys.flatMap(key => [key, translate('en', key)])].join(' ').toLowerCase()
      return { ...item, label: item.label === 'Skills' ? item.label : msg(item.label), desc: msg(item.desc), search }
    })
  }))
  const groups = query ? sections.map(group => ({ ...group,
    items: group.items.filter(item => item.search.includes(query))
  })).filter(group => group.items.length) : sections
  function selectSection(id: Section) {
    setFilter('')
    setSection(id)
  }
  const [savedAt, setSavedAt] = useState(0)
  const restricted = captainProvider(draft)
  const connection = captainConnection(draft)
  const providers = [...new Set(Object.entries(models ?? {}).flatMap(([agent,options])=>options.map(option=>option.provider ?? agent)))]
  const preferred = restricted ?? draft.preferredProvider ?? providers[0]
  const roster = Object.entries(models ?? {}).flatMap(([agent,options])=>options.flatMap(option => {
    const ref = {agent,model:option.id}
    const provider = option.provider ?? agent
    if ((connection && connection !== agent) || (restricted && restricted !== provider)) return []
    const protocol=option.protocol ?? props.connections.find(c=>c.id===agent)?.protocol
    return [{ref,option,provider,key:JSON.stringify(ref),canLead:permissionSupport(protocol,'plan').execution!=='unsupported'}]
  }))
  const captains = roster.filter(member=>member.canLead)
  const chosen = captains.find(member=>sameRef(member.ref,draft.captainRef))
  const previousSettings = useRef(props.settings)
  useEffect(() => {
    const prior = previousSettings.current
    const next = props.settings
    previousSettings.current = next
    if (prior.settingsRevision !== next.settingsRevision) return
    setDraft(d => {
      const activeStrategyId = d.activeStrategyId !== prior.activeStrategyId && (d.activeStrategyId === PROVIDER_FIRST || strategies.some(s => s.id === d.activeStrategyId))
        ? d.activeStrategyId : next.activeStrategyId
      const preferredProvider = d.preferredProvider === prior.preferredProvider ? next.preferredProvider : d.preferredProvider
      const manualAnalystConnection = d.manualAnalystConnection === prior.manualAnalystConnection ? next.manualAnalystConnection : d.manualAnalystConnection
      const lockedDispatchConnection = d.lockedDispatchConnection === prior.lockedDispatchConnection ? next.lockedDispatchConnection : d.lockedDispatchConnection
      return lockedDispatchConnection === d.lockedDispatchConnection && activeStrategyId === d.activeStrategyId && preferredProvider === d.preferredProvider && manualAnalystConnection === d.manualAnalystConnection
        ? d : { ...d, activeStrategyId, preferredProvider, manualAnalystConnection, lockedDispatchConnection }
    })
  }, [strategies, props.settings])
  // The store may normalise what it saves; adopt its copy so the page is not left "dirty".
  const [saving,setSaving] = useState(false)
  const [teamOpen,setTeamOpen] = useState(false)
  const justSaved = useRef(false)
  // A save may have started in an earlier mount. Never attach its new revision
  // to a draft copied before the receipt, even when this instance did not initiate it.
  const staleDraft = draft.settingsRevision !== props.settings.settingsRevision
  useLayoutEffect(() => {
    if (!justSaved.current && !staleDraft) return
    justSaved.current = false
    setDraft(structuredClone(props.settings))
  }, [props.settings,staleDraft])
  const repoSettings: RepoSettings = { checkCommand: '', linkNodeModules: true, ...(repo ? draft.repos[repo] : undefined) }

  const setRepo = (patch: Partial<RepoSettings>) =>
    setDraft((d) => ({ ...d, repos: { ...d.repos, [repo]: { ...repoSettings, ...patch } } }))

  const dirty = JSON.stringify(draft) !== JSON.stringify(props.settings)
  // Which pages hold the pending changes, so the bar and the nav can point at them.
  const differs = (...keys: (keyof Settings)[]) => keys.some(k => JSON.stringify(draft[k]) !== JSON.stringify(props.settings[k]))
  const unsaved: Partial<Record<Section, boolean>> = {
    strategy: differs('dispatchSoul', 'captainRef', 'activeStrategyId', 'preferredProvider', 'providerOnly', 'manualAnalystConnection', 'lockedDispatchConnection'),
    review: differs('reviewMode', 'finalReview', 'maxParallel'),
    budget: differs('connectionBudgets', 'avoidClaudeOverage', 'claudeDailyBudgetUsd'),
    templates: differs('promptTemplates'),
    mcp: differs('mcpServers'),
    webSearch: differs('webSearch'),
    project: differs('repos')
  }
  const changedSections = sections.flatMap(g => g.items).filter(i => unsaved[i.id]).map(i => i.label)
  function close() {
    if (dirty && !confirm(msg('有未保存的修改') + (changedSections.length ? msg("（") + changedSections.join(msg("、")) + msg("）") : '') + msg('，离开后会丢失。仍要离开？'))) return
    props.onClose()
  }
  const save = async () => {
    if (staleDraft || saving || props.savingSettings || teamOpen) return
    setSaving(true)
    try {
      setError('')
      let next = draft
      if (unsaved.budget) validateBudgets(draft.connectionBudgets)
      if (unsaved.webSearch) {
        setSection('webSearch')
        const config = validateWebSearchSettings(draft.webSearch?.provider === 'searxng'
          ? { ...draft.webSearch, baseUrl: draft.webSearch.baseUrl?.trim() } : draft.webSearch)
        const provider = config?.provider
        if (isWebSearchKeyProvider(provider) && !(await window.baton.getWebSearchKeyStatus())[provider]) {
          throw new Error(msg('请先保存 ') + searchProviderLabels[provider] + msg(' 的 API Key，再保存搜索引擎设置。'))
        }
        next = { ...draft, webSearch: config }
      }
      justSaved.current = true
      await props.onSave(next)
      setSavedAt(Date.now())
    } catch (err) {
      justSaved.current = false
      setError(cleanError(err))
    } finally { setSaving(false) }
  }
  const meta = sections.flatMap(g => g.items).find(i => i.id === section)!
  return (
    <div className="settings-page" aria-label={msg("设置")}>
      <nav className="settings-nav" aria-label={msg("设置分类")}>
        <button className="nav-item" onClick={close}><Icon name="arrowLeft"/> {msg("返回对话")}</button>
        <div className="settings-search">
          <Icon name="search" size={15}/>
          <input type="search" placeholder={msg("搜索设置")} aria-label={msg("搜索设置")} value={filter}
            onChange={event => setFilter(event.currentTarget.value)}
            onKeyDown={event => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return
              if (event.key === 'Escape' && filter) {
                event.preventDefault()
                event.stopPropagation()
                setFilter('')
              } else if (event.key === 'Enter' && query && groups.length) {
                event.preventDefault()
                selectSection(groups[0].items[0].id)
              }
            }}/>
        </div>
        <div className="settings-categories">
        {!groups.length && <p role="status">{msg("没有匹配的设置")}<br/><button className="link" onClick={() => setFilter('')}>{msg("显示全部设置")}</button></p>}
        {groups.map(g => <div key={g.group}>
          <h2>{g.group}</h2>
          {g.items.map(item => <button key={item.id} className={'nav-item' + (section === item.id ? ' active' : '')}
            aria-current={section === item.id ? 'page' : undefined} onClick={() => selectSection(item.id)}>
            <Icon name={item.icon}/> {item.label}
            {unsaved[item.id] && <span className="unsaved-dot" title={msg("这一页有未保存的修改")} aria-label={msg("未保存")}/>}
            {!unsaved[item.id] && item.id === 'about' && props.updateCheck?.state?.updateAvailable && props.updateCheck.state.latest && (
              <span className="update-dot" title={msg('发现新版本 v') + props.updateCheck.state.latest.version} aria-label={msg('发现新版本 v') + props.updateCheck.state.latest.version}/>
            )}
          </button>)}
        </div>)}
        </div>
      </nav>
      <div className="settings-content">
        <div className="settings-scroll" ref={scroll}>
          <div className="settings-inner">
            <header className="settings-head"><h1>{meta.label}</h1><p>{meta.desc}</p></header>

            {section === 'connections' && <ConnectionsPanel key="connections" connections={props.connections} strategies={strategies}
              jobs={props.jobs} changed={props.onConnections} onModels={()=>setSection('models')}/>}
            {section === 'models' && <ConnectionsPanel key="models" modelsOnly connections={props.connections}
              strategies={strategies} jobs={props.jobs} changed={props.onConnections}/>}

            {section === 'capabilities' && <CapabilitiesPanel models={props.models} connections={props.connections} strategy={strategies.find(s => s.id === props.settings.activeStrategyId)}
              manualAnalystConnection={props.settings.manualAnalystConnection}
              restricted={strategies.find(s => s.id === props.settings.activeStrategyId)?.allowedProvider ?? (props.settings.activeStrategyId === PROVIDER_FIRST && props.settings.providerOnly ? props.settings.preferredProvider : undefined)}/>}

            {section === 'strategy' && <section className="soul-panel">
              <label>{msg("SOUL 队长")}<select aria-label={msg("SOUL 队长")} value={chosen?.key ?? ''}
                  onChange={event=>setDraft({...draft,captainRef:captains.find(member=>member.key===event.target.value)?.ref})}>
                  <option value="">{msg("自动选择最强可用模型")}</option>
                  {captains.map(({ref,key})=><option key={key} value={key}>{modelLabel(models,ref)}</option>)}
                </select>
              </label>
              {draft.captainRef && !chosen && <p role="status">{msg("原队长暂不可用，本次将从可用名册自动选择。")}</p>}
              <SoulTeamModal blocked={staleDraft || saving || props.savingSettings} onOpenChange={setTeamOpen}
                settingsRevision={draft.settingsRevision} connections={props.connections} onConnections={props.onConnections}
                captainRef={chosen?.ref} dispatchSoul={draft.dispatchSoul} allowedConnection={connection} allowedProvider={restricted}/>
              {connection ? <div className="soul-header">
                <span>{msg("仅使用连接")} {props.connections.find(c=>c.id===connection)?.name ?? connection}{!roster.length && msg('（暂无可用模型）')}</span>
                <button type="button" className="link" onClick={()=>setDraft({...draft,activeStrategyId:PROVIDER_FIRST,
                  providerOnly:false,manualAnalystConnection:undefined,lockedDispatchConnection:undefined})}>{msg("解除连接限制")}</button>
              </div> : <label className="check"><input type="checkbox" aria-label={msg("仅使用指定供应商")} checked={!!restricted} disabled={!preferred}
                onChange={e=>setDraft({...draft,activeStrategyId:PROVIDER_FIRST,providerOnly:e.target.checked,preferredProvider:preferred})}/>{msg("仅使用指定供应商")}</label>}
              {!connection && restricted && <label>{msg("指定供应商")}<select aria-label={msg("指定供应商")} value={restricted}
                  onChange={e=>setDraft({...draft,activeStrategyId:PROVIDER_FIRST,preferredProvider:e.target.value,providerOnly:true})}>
                  {!providers.includes(restricted) && <option value={restricted}>{restricted}{msg("（暂无可用模型）")}</option>}
                  {providers.map(id=><option key={id} value={id}>{id}</option>)}
                </select>
              </label>}
              <div>
                <div className="soul-header"><label htmlFor="dispatch-soul">{msg("队长派单手册（SOUL）")}</label>
                  <button type="button" className="link" onClick={()=>setDraft({...draft,dispatchSoul:undefined})}>{msg("恢复出厂默认手册")}</button>
                </div>
                <textarea id="dispatch-soul" rows={9} value={draft.dispatchSoul ?? msg(DEFAULT_DISPATCH_SOUL)}
                  placeholder={msg("留空使用出厂默认手册")} onChange={event=>setDraft({...draft,dispatchSoul:event.target.value})}/>
              </div>
              <div>
                <div className="soul-header"><strong>{msg("当前可派单员工名册")}</strong>
                  <button type="button" className="link" onClick={()=>setSection('models')}>{msg("打开模型设置")}</button>
                </div>
                {!roster.length && <p role="status">{msg(NO_DISPATCH_MODELS)}</p>}
                {roster.map(({ref,key,provider,option})=><div className="soul-member" key={key}>
                  <span>{modelLabel(models,ref)}<small className="muted"> · {providerName(provider,models ?? undefined)} {msg("· 在岗")}</small></span>
                  <span className="muted">{option.note || msg('未填写特长')}</span>
                </div>)}
                <small className="muted">{msg("在岗表示已启用自动派单。开跑前会再检查额度、权限与所需工具。")}</small>
              </div>
              <button className="link" type="button" onClick={()=>setSection('review')}>{msg("调整交叉验收、终审和并发数")}</button>
            </section>}

            {section === 'mcp' && <McpPanel servers={draft.mcpServers ?? []} connections={props.connections}
              onChange={list => setDraft(d => {
                // An empty list on a page that never had one stays absent, so adding then removing leaves the page clean.
                const { mcpServers: _, ...rest } = d
                return list.length || props.settings.mcpServers !== undefined ? { ...rest, mcpServers: list } : rest
              })}/>}

            {section === 'webSearch' && <WebSearchSettingsPanel value={draft.webSearch} onChange={webSearch => {
              setError('')
              setDraft(d => ({
                ...d,
                webSearch: webSearch.provider === 'auto' ? props.settings.webSearch?.provider === 'auto' ? { provider: 'auto' } : undefined : webSearch
              }))
            }}/>}

            {section === 'appearance' && <PaletteSettings value={props.palette ?? 'aion'} onChange={next => props.onPalette?.(next)}/>}

            {section === 'templates' && <section className="template-settings">
              {(draft.promptTemplates ?? []).map(t => {
                const update = (field: 'trigger' | 'title' | 'content', value: string) =>
                  setDraft(d => ({ ...d, promptTemplates: d.promptTemplates?.map(item => item.id === t.id ? { ...item, [field]: value } : item) }))
                return <div className="settings-card" key={t.id}>
                  <label className="field">{msg("触发词")}<input placeholder="handoff" maxLength={32} value={t.trigger} onChange={e => update('trigger', e.target.value)}/></label>
                  <label className="field">{msg("标题")}<input value={t.title} onChange={e => update('title', e.target.value)}/></label>
                  <label className="field">{msg("提示词正文")}<textarea rows={4} value={t.content} onChange={e => update('content', e.target.value)}/></label>
                  <button className="link bad-text" onClick={() => setDraft(d => ({ ...d, promptTemplates: d.promptTemplates?.filter(item => item.id !== t.id) }))}>{msg("删除模板")}</button>
                </div>
              })}
              <button className="btn" onClick={() => setDraft(d => ({ ...d, promptTemplates: [...d.promptTemplates ?? [], { id: crypto.randomUUID(), trigger: '', title: '', content: '' }] }))}>{msg("新增模板")}</button>
            </section>}
            {section === 'skills' && <SkillsPanel repo={repo}/>}
            {section === 'archive' && <ArchivedConversations conversations={props.archivedConversations ?? []}/>}
            {section === 'review' && <>
              <section className="settings-card">
                <h3><Icon name="shield"/>{msg("子任务验收方式")}</h3>
                <p className="muted small-text">{msg("适用于新派单中的每个代码子任务。已创建的任务保留原验收方式。")}</p>
                <div className="choice-list">
                  {([
                    ['off', msg('仅宿主检查'), msg('跳过子任务 AI 验收。缺少分项证据时需人工确认。')],
                    ['single', msg('单一 AI 验收'), msg('每个代码子任务安排一名可用验收员。')],
                    ['cross', msg('交叉审查（新安装默认）'), msg('优先由其他供应商验收。仅一家时使用其他模型，单模型时依靠宿主检查和逐项核对。')],
                    ['dual', msg('双审'), msg('每个代码子任务均须两名独立验收员通过。席位不足时暂停派单。')]
                  ] as [ReviewMode, string, string][]).map(([mode, name, description]) =>
                    <label className="choice" key={mode}><input type="radio" name="reviewMode" value={mode}
                      checked={(draft.reviewMode ?? 'off') === mode} onChange={() => setDraft({ ...draft, reviewMode: mode })} />
                      <div><b>{name}</b><span>{description}</span></div>
                    </label>)}
                </div>
                <label className="check"><input type="checkbox" name="finalReview" checked={draft.finalReview ?? true}
                  onChange={e => setDraft({ ...draft, finalReview: e.target.checked })} />{msg("终审 · 由主导模型检查自动作业的完整改动，供合并时参考")}</label>
              </section>
              <section className="settings-card">
                <h3><Icon name="board"/>{msg("同时运行的子任务上限")}</h3>
                <p className="muted small-text">{msg("数值越大越快，但会同时占用更多额度。范围 1–8。")}</p>
                <input
                  type="number"
                  min={1}
                  max={8}
                  value={draft.maxParallel}
                  onChange={(e) => setDraft({ ...draft, maxParallel: Number(e.target.value) })}
                />
              </section>
            </>}

            {section === 'budget' && <ConnectionBudgets connections={props.connections} draft={draft} onChange={setDraft}
              legacyBudget={!!props.settings.claudeDailyBudgetUsd} focusBudget={focusBudget} manage={() => setSection('connections')}/>}

            {section === 'project' && <section className="settings-card">
              <h3><Icon name="folder"/>{msg("验收设置")} {repo && <span className="muted mono small-text" style={{ fontWeight: 400 }}>{repo}</span>}</h3>
              {repo ? (
                <>
                  <label className="field">
                    <span>{msg("子任务快速检查命令（在候选提交上运行）")}</span>
                    <input
                      type="text"
                      placeholder={msg("例如：npm test")}
                      value={repoSettings.checkCommand}
                      onChange={(e) => setRepo({ checkCommand: e.target.value })}
                    />
                  </label>
                  <div className="field">
                    <span>{msg("合并前检查策略")}</span>
                    <div className="choice-list">
                      {([
                        ['related', msg('相关检查（推荐默认）'), msg('仅对本轮改动影响到的代码跑类型检查与 vitest related；代码树与子任务验收完全一致时直接复用秒合；涉及全局配置或非 Vitest 项目时自动回退下方全量命令。')],
                        ['full', msg('全量检查'), msg('每次合并都在隔离版本运行下方完整全量检查命令。')],
                        ['off', msg('关闭'), msg('点击合并时不再自动重跑检查；仍可在合并旁的「⋯」菜单按需执行「全量检查后合并」。')]
                      ] as [FinalCheckMode, string, string][]).map(([mode, name, description]) => {
                        const selected: FinalCheckMode = repoSettings.finalCheckMode ?? (repoSettings.finalCheckCommand?.trim() ? 'related' : 'off')
                        return <label className="choice" key={mode}>
                          <input type="radio" name="finalCheckMode" value={mode}
                            checked={selected === mode} onChange={() => setRepo({ finalCheckMode: mode })} />
                          <div><b>{name}</b><span>{description}</span></div>
                        </label>
                      })}
                    </div>
                  </div>
                  <label className="field">
                    <span>{msg("全量检查命令（全量模式、配置改动兜底或手动全量合并时运行）")}</span>
                    <input type="text" placeholder={msg("例如：npm.cmd test")} value={repoSettings.finalCheckCommand ?? ''}
                      onChange={e => setRepo({ finalCheckCommand:e.target.value })}/>
                  </label>
                  <label className="check">
                    <input
                      type="checkbox"
                      checked={repoSettings.linkNodeModules}
                      onChange={(e) => setRepo({ linkNodeModules: e.target.checked })}
                    />{msg("把项目的 node_modules 链接进每个副本（这样检查命令不用重新安装依赖）")}</label>
                </>
              ) : (
                <div className="muted">{msg("先在左侧选择项目文件夹")}</div>
              )}
            </section>}
            {section === 'project' && repo && <section className="settings-card" aria-label={msg("仓库现场默认策略")}>
              <h3><Icon name="merge"/>{msg("仓库现场默认策略")}</h3>
              <p className="muted small-text">{msg("控制新消息是否默认附带宿主只读仓库现场摘要（分支、未提交改动、最近提交与可选的远端/PR）。单条消息仍可在顶部「仓库现场」抽屉临时调整。")}</p>
              <label className="field">
                <span>{msg("默认附带仓库现场")}</span>
                <select aria-label={msg("默认附带仓库现场")} value={repoSettings.defaultRepoContext ?? 'off'}
                  onChange={e => {
                    const next = e.target.value as RepoContextMode
                    setDraft(d => {
                      const existing = d.repos[repo]
                      const base: RepoSettings = existing ? { ...existing } : { checkCommand: '', linkNodeModules: true }
                      const { defaultRepoContext: _, ...rest } = base
                      if (next === 'off') {
                        if (!props.settings.repos[repo] && !rest.checkCommand && rest.linkNodeModules && rest.injectProjectRules === undefined &&
                            rest.finalCheckCommand === undefined && rest.finalCheckMode === undefined) {
                          const { [repo]: _removed, ...otherRepos } = d.repos
                          return { ...d, repos: otherRepos }
                        }
                        return { ...d, repos: { ...d.repos, [repo]: rest } }
                      }
                      return { ...d, repos: { ...d.repos, [repo]: { ...rest, defaultRepoContext: next } } }
                    })
                  }}>
                  <option value="off">{msg("关闭（默认）")}</option>
                  <option value="local">{msg("仅本地 Git")}</option>
                  <option value="remote">{msg("含远端与 PR")}</option>
                </select>
              </label>
            </section>}
            {section === 'project' && repo && <ProjectRulesCard repo={repo} enabled={repoSettings.injectProjectRules !== false}
              onToggle={on => setDraft(d => {
                // On is the default, so turning it back on drops the key and leaves the page clean.
                const { injectProjectRules: _, ...rest } = { ...repoSettings }
                return { ...d, repos: { ...d.repos, [repo]: on ? rest : { ...rest, injectProjectRules: false } } }
              })}/>}
            {section === 'about' && <AboutUpdatePanel updateCheck={props.updateCheck}/>}
            {error && <div className="error-box">{error}</div>}
          </div>
        </div>
        {/* Connections and model settings save in their own editor; this bar covers every other page, and follows you while changes are pending. */}
        {(dirty || (section !== 'connections' && section !== 'models' && section !== 'capabilities' && section !== 'appearance' && section !== 'skills' && section !== 'archive' && section !== 'about')) && <div className={'settings-foot' + (dirty ? ' dirty' : '')}>
          {dirty ? <span className="dirty-note"><Icon name="info" size={14}/>{msg("有未保存的修改")}{changedSections.length > 0 && msg("：") + changedSections.join(msg("、"))}{msg("，点「保存」后生效")}</span>
            : savedAt > 0 ? <span className="saved-note"><Icon name="check" size={14}/>{msg("已保存")}</span>
            : <span className="idle-note">{msg("修改后点「保存」生效")}</span>}
          <button className="btn" disabled={!dirty} onClick={() => { setDraft(structuredClone(props.settings)); setError('') }}>{msg("撤销修改")}</button>
          <button className="btn primary" disabled={!dirty || staleDraft || saving || props.savingSettings || teamOpen} onClick={save}>{msg("保存")}</button>
        </div>}
      </div>
    </div>
  )
}
