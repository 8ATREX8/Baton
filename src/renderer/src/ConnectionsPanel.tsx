import { msg } from '../../shared/locale'
import { useEffect, useRef, useState } from 'react'
import type { ConnectionLevel, ConnectionEdit, DiscoveredModel, ConnectionProtocol, ModelConnection, Strategy } from '../../shared/types'
import { activeConnections, strategyConnections, type HistoryRow } from '../../shared/jobSync'
import { billingKind, priceFields } from '../../shared/billing'
import { catalogOptions, familySettings, groupConnectionModels, groupModels, refreshModelCatalog, isCodexEffort, isEffort, modelReasoning } from '../../shared/modelReasoning'
import { connectionArcAgi2Choices } from '../../shared/arcAgi2'
import { cleanError } from './ui'
import { providerName } from '../../shared/providers'
import {
  API_CONNECTION_PRESETS,
  applyConnectionPreset,
  createConnectionFromPreset,
  findConnectionPreset,
  type ConnectionPreset
} from '../../shared/connectionPresets'
import ArcAgi2Chart from './ArcAgi2Chart'
import ConnectionModelList from './ConnectionModelList'
import ConnectionGuide, { protocolNames } from './ConnectionGuide'
import { AgentAvatar, Icon } from './icons'
import './connection-presets.css'
import './model-settings.css'

const defaultLevel = (tiers: ModelConnection['tierCount']): ConnectionLevel => tiers === 1 ? 'single' : 'mid'
const antigravityPreset = { name: 'Antigravity', provider: 'google', protocol: 'antigravity-cli' } as const
type Changed = (list: ModelConnection[]) => Promise<void>

export default function ConnectionsPanel({ connections, strategies, jobs, changed, modelsOnly = false, onModels }: {
  connections: ModelConnection[]; strategies: Strategy[]; jobs: HistoryRow[]; changed: Changed; modelsOnly?: boolean; onModels?: () => void
}) {
  const [draft, setDraft] = useState<ModelConnection | null>(null)
  const [draftPresetId, setDraftPresetId] = useState<string>()
  const [focusModel, setFocusModel] = useState('')
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const [deleting, setDeleting] = useState(false)
  const [showChart, setShowChart] = useState(false)
  const [catalogQuery, setCatalogQuery] = useState('')
  const [openCards, setOpenCards] = useState<Set<string>>(() => new Set())
  const overviewSearch = useRef<HTMLInputElement>(null)
  function usage(id: string) {
    const names = strategies.filter(s => strategyConnections(s).includes(id)).map(s => s.name)
    const active = jobs.filter(j => activeConnections(j).includes(id))
    return [names.length ? msg('使用此连接的策略：') + names.join(msg("、")) : '',
      active.length ? msg('进行中的相关作业：') + active.map(j => j.title).join(msg("、")) : ''].filter(Boolean).join(msg("。"))
  }
  async function remove(c: ModelConnection) {
    if (!confirm([msg('删除模型连接「') + c.name + msg("」？"),usage(c.id)].filter(Boolean).join('\n'))) return
    setError(''); setMessage(''); setDeleting(true)
    try { await changed(await window.baton.deleteConnection(c.id)); setMessage(msg('已删除「') + c.name + msg("」")) }
    catch (e) { setError(cleanError(e)) }
    finally { setDeleting(false) }
  }
  const options = connections.flatMap(connectionArcAgi2Choices)
  const enabledModels = options.filter(c => c.selected)
  function openEditor(c: ModelConnection, model = '', presetId?: string) {
    setFocusModel(model); setDraftPresetId(presetId); setDraft(c); setError(''); setMessage('')
  }
  function newConnection(preset?: Pick<ModelConnection, 'name' | 'provider' | 'protocol'>) {
    openEditor({ id: 'conn-' + crypto.randomUUID(), name: '', provider: '', protocol: 'openai-api', tierCount: 1, models: [], ...preset })
  }
  function newApiPreset(preset: ConnectionPreset) {
    openEditor(createConnectionFromPreset(preset, 'conn-' + crypto.randomUUID()), '', preset.id)
  }
  if (draft) return <ConnectionEditor key={draft.id} initial={draft} initialPresetId={draftPresetId} focusModel={focusModel} references={usage(draft.id)} existing={connections.some(c => c.id === draft.id)}
    modelsOnly={modelsOnly}
    onCancel={() => { setDraft(null); setDraftPresetId(undefined) }} onSave={async list => {
      await changed(list)
      setMessage(msg('已保存「') + (list.find(c => c.id === draft.id)?.name ?? draft.name) + msg("」"))
      setDraft(null)
      setDraftPresetId(undefined)
    }}/>
  if (modelsOnly) {
    const words = catalogQuery.toLowerCase().trim().split(/\s+/).filter(Boolean)
    const includes = (text: string) => words.every(w => text.toLowerCase().includes(w))
    const matches = connections.map(c => ({
      c, groups: groupConnectionModels(c).filter(g => includes(c.name + ' ' + c.provider) ||
        includes([g.label, g.id, ...g.options.flatMap(m => [m.label, m.id])].join(' ')))
    })).filter(({ c, groups }) => groups.length || includes(c.name + ' ' + c.provider))
    return <section className="connections-panel model-overview">
      <div className="model-overview-search">
        <Icon name="search" size={14} className="model-overview-search-icon"/>
        <input ref={overviewSearch} type="search" aria-label={msg("搜索全部模型")} placeholder={msg("搜索全部连接、模型名称或 ID")}
          value={catalogQuery} onChange={e => setCatalogQuery(e.target.value)}/>
        {catalogQuery && <button type="button" className="model-overview-search-clear" aria-label={msg("清空搜索")} title={msg("清空搜索")}
          onClick={() => { setCatalogQuery(''); overviewSearch.current?.focus({ preventScroll: true }) }}><Icon name="close" size={13}/></button>}
      </div>
      {!matches.length && <p className="model-overview-empty" role="status">
        {connections.length ? msg('没有匹配的模型或连接。') : msg('请先在「连接管理」添加连接并获取模型目录。')}
      </p>}
      {!!matches.length && <div className="model-overview-list">{matches.map(({ c, groups }) => {
        const selected = groupConnectionModels(c, true)
        const dispatchCount = selected.filter(g => g.options[0].dispatchable !== false).length
        const enabled = new Set(selected.map(g => g.id))
        const cardOpen = words.length > 0 || openCards.has(c.id)
        return <section className="model-overview-card" key={c.id}>
          <div className="model-overview-head">
            <AgentAvatar agent={c.id} connection={c} size={32}/>
            <div className="model-overview-identity">
              <strong>{c.name}</strong>
              <small>{protocolNames[c.protocol]}</small>
            </div>
            <div className="model-overview-stats">
              <span className="model-overview-stat">{msg("启用")} <b>{selected.length}</b></span>
              <span className={'model-overview-stat' + (dispatchCount > 0 ? ' active' : '')}>{msg("自动派单")} <b>{dispatchCount}</b></span>
            </div>
            <button type="button" className="btn model-overview-config" aria-label={msg('配置 ') + c.name + msg(' 的模型')}
              onClick={() => openEditor(c, includes(c.name + ' ' + c.provider) ? '' : catalogQuery)}>{msg("配置模型")}</button>
          </div>
          {!!groups.length && <details open={cardOpen} className="model-overview-fold" onToggle={e => {
            if (words.length > 0) return
            const isOpen = e.currentTarget.open
            setOpenCards(prev => {
              if (prev.has(c.id) === isOpen) return prev
              const next = new Set(prev)
              if (isOpen) next.add(c.id)
              else next.delete(c.id)
              return next
            })
          }}>
            <summary className="model-overview-fold-summary">
              <Icon name="chevron" size={13} className="model-overview-caret"/>
              <span>{msg("目录 ·")} {groups.length} {msg("个模型")}</span>
            </summary>
            <ul className="model-overview-rows">{groups.map(g => {
              const state = !enabled.has(g.id) ? 'off' : g.options[0].dispatchable === false ? 'manual' : 'dispatch'
              const stateText = state === 'off' ? msg('未启用') : state === 'manual' ? msg('仅手选') : msg('参与自动派单')
              return <li key={g.id}>
                <button type="button" className="model-overview-row" onClick={() => openEditor(c, g.id)}>
                  <span className="model-overview-name" title={g.label}>{g.label}</span>
                  <span className={'model-overview-badge ' + state}>{stateText}</span>
                  <Icon name="chevron" size={12} className="model-overview-row-arrow"/>
                </button>
              </li>
            })}</ul>
          </details>}
        </section>
      })}</div>}
      {message && <p className="model-overview-notice" role="status">{message}</p>}
      {!!enabledModels.length && <details className="connections-chart" open={showChart} onToggle={e => setShowChart(e.currentTarget.open)}>
        <summary className="connections-chart-summary">
          <Icon name="chevron" size={13} className="model-overview-caret"/>
          <span>{msg("每题成本与得分")}</span>
          <small>{msg("ARC-AGI-2 Semi-Private · 可用来比较模型")}</small>
        </summary>
        {showChart && <div className="connections-chart-body"><ArcAgi2Chart selections={enabledModels} action={{ mode: 'edit', choices: options, choose: choice => {
          const c = connections.find(item => item.id === choice.connection)
          if (c) openEditor(c, choice.reasoning?.model ?? choice.id)
        } }}/></div>}
      </details>}
    </section>
  }
  return <section className="connections-panel">
    <div className="connections-head"><h3>{msg("已配置的连接")}</h3><div className="actions">
      {!connections.some(c => c.protocol === 'antigravity-cli') && <button className="btn" onClick={() => newConnection(antigravityPreset)}>{msg("连接 Antigravity CLI")}</button>}
      <button className="btn primary" onClick={() => newConnection()}>{msg("新增连接")}</button>
    </div></div>
    <ConnectionGuide/>
    {onModels && <button className="link" onClick={onModels}>{msg("前往模型设置")}</button>}
    {connections.length === 0 && <p className="muted">{msg("添加一个 CLI 或 API 连接，然后启用要使用的模型。")}</p>}
    {connections.length > 0 && <div className="connection-directory">{connections.map(c => <div className="connection-item" key={c.id}>
      <AgentAvatar agent={c.id} connection={c} size={31}/>
      <div className="connection-identity"><strong>{c.name}</strong><small>{providerName(c.provider)} · {protocolNames[c.protocol]}</small></div>
      <span className="connection-count">{msg("目录")} {groupConnectionModels(c).length} {msg("个模型")}</span>
      <button className="btn" disabled={deleting} aria-label={msg('编辑 ') + c.name + msg(' 连接')} onClick={() => openEditor(c)}>{msg("编辑")}</button>
      <button className="icon-btn connection-remove" disabled={deleting} title={msg('删除 ') + c.name + msg(' 连接')} aria-label={msg('删除 ') + c.name + msg(' 连接')}
        onClick={() => remove(c)}><Icon name="trash" size={14}/></button>
    </div>)}</div>}
    <section className="connection-presets" aria-label={msg("主流模型一键预设")}>
      <div className="connection-presets-head">
        <h4>{msg("一键添加主流模型")}</h4>
        <small>{msg("自动填入协议、厂商与基础地址，只需填 API Key 或确认本机端口即可获取模型")}</small>
      </div>
      <div className="connection-preset-grid">
        {API_CONNECTION_PRESETS.map(preset => (
          <button key={preset.id} type="button" className="connection-preset-card" data-preset={preset.id}
            disabled={deleting} title={preset.hint} aria-label={msg('使用 ') + preset.label + msg(' 预设新增连接')}
            onClick={() => newApiPreset(preset)}>
            <AgentAvatar agent={preset.id} connection={{ name: preset.name, provider: preset.provider }} size={24}/>
            <span className="connection-preset-body">
              <strong>{preset.label}</strong>
              <small>{preset.requiresApiKey ? (preset.protocol === 'anthropic-api' ? msg('Anthropic API · 需 Key') : msg('OpenAI 兼容 · 需 Key')) : msg('本机免 Key · 11434')}</small>
            </span>
          </button>
        ))}
      </div>
    </section>
    {message && <p role="status">{message}</p>}{error && <p className="error-box" role="alert">{error}</p>}
  </section>
}

function ConnectionEditor({ initial, initialPresetId, existing, references, focusModel, modelsOnly, onCancel, onSave }: {
  initial: ModelConnection; initialPresetId?: string; existing: boolean; references: string; focusModel: string
  modelsOnly: boolean; onCancel: () => void; onSave: Changed
}) {
  const [draft,setDraft] = useState(() => structuredClone(initial))
  const [presetId,setPresetId] = useState<string | undefined>(existing ? undefined : initialPresetId)
  const [presetFocusNonce,setPresetFocusNonce] = useState(() => !existing && initialPresetId ? 1 : 0)
  const [customExe,setCustomExe] = useState(!!initial.executable || !!initial.args?.length || initial.protocol === 'jsonl-cli')
  const [key,setKey] = useState(''), [clearKey,setClearKey] = useState(false)
  const [manual,setManual] = useState(''), [manualEfforts,setManualEfforts] = useState('')
  const [parallelLimit,setParallelLimit] = useState(String(initial.maxParallel ?? ''))
  const [query,setQuery] = useState(focusModel)
  const [busy,setBusy] = useState<'discover'|'save'|null>(null)
  const [status,setStatus] = useState(''), [error,setError] = useState('')
  const [discovered,setDiscovered] = useState<DiscoveredModel[]>()
  const [feedbackSpot,setFeedbackSpot] = useState<'discover'|'manual'|'save'>('discover')
  const feedback=useRef<HTMLParagraphElement>(null)
  const apiKeyInput=useRef<HTMLInputElement>(null), baseUrlInput=useRef<HTMLInputElement>(null)
  const activePreset = !existing && presetId ? findConnectionPreset(presetId) : undefined
  const activePresetRef = useRef(activePreset)
  activePresetRef.current = activePreset
  useEffect(() => { if(error) feedback.current?.scrollIntoView({block:'nearest'}) },[error])
  useEffect(() => {
    if (!presetFocusNonce || !activePresetRef.current) return
    (activePresetRef.current.requiresApiKey ? apiKeyInput.current : baseUrlInput.current)?.focus({preventScroll:true})
  },[presetFocusNonce])
  const api=draft.protocol.endsWith('-api')
  const googleCli=draft.protocol==='gemini-cli' || draft.protocol==='antigravity-cli'
  const selected=groupConnectionModels(draft,true)
  const patch = (change: Partial<ModelConnection>) => setDraft(d => ({...d,...change}))
  const changeEndpoint = (change:Partial<ModelConnection>) => {setDiscovered(undefined);setStatus('');patch(change)}
  function changeProtocol(protocol: ConnectionProtocol) {
    const stayApi = draft.protocol.endsWith('-api') && protocol.endsWith('-api')
    if (!stayApi) {
      setKey('')
      setClearKey(false)
    }
    setDiscovered(undefined)
    setManualEfforts('')
    setStatus(''); setError('')
    setPresetId(undefined)
    setCustomExe(protocol === 'jsonl-cli' || !!draft.executable)
    if (!existing && (protocol === 'gemini-cli' || protocol === 'antigravity-cli')) {
      patch({ protocol, name: draft.name || (protocol === 'gemini-cli' ? 'Gemini' : antigravityPreset.name), provider: draft.provider || 'google' })
    } else patch({ protocol })
  }
  function pickPreset(preset: ConnectionPreset) {
    setKey('')
    setClearKey(false)
    setManualEfforts('')
    setStatus(''); setError('')
    setCustomExe(false)
    setPresetId(preset.id)
    setPresetFocusNonce(n => n + 1)
    setDiscovered(undefined)
    setDraft(d => applyConnectionPreset(d, preset))
  }

  function addManual() {
    const id=manual.trim()
    if (!id) return
    setFeedbackSpot('manual')
    const efforts=manualEfforts.trim().split(/[\s,，、]+/).filter(Boolean)
    const valid=draft.protocol==='codex-cli' ? isCodexEffort : isEffort
    if(efforts.some(e=>!valid(e)) || (efforts.length && draft.protocol==='codex-cli' && id.includes('@'))) {
      setError(msg('请填写基础模型 ID 和该服务支持的推理强度，多个强度用逗号分隔。')); return
    }
    const known=new Map(draft.models.map(m=>[m.id,m]))
    const family=groupConnectionModels(draft).find(g=>g.id===id)
    const literals=draft.models.filter(m=>!modelReasoning(m,draft.protocol)).map(m=>m.id)
    const variants=catalogOptions([{id,label:family?.label ?? id,efforts:efforts.length ? efforts : undefined}],true,literals)
    const added=variants.filter(m=>!known.has(m.id)).map(m=>({...m,source:'manual' as const, enabled:true,
      dispatchable:family ? family.options[0].dispatchable : false, level:family?.options[0].level ?? defaultLevel(draft.tierCount)}))
    if(!added.length){setError(msg('模型或指定的强度已在列表中'));return}
    patch({models:familySettings([...draft.models,...added],draft.protocol)})
    setManual('');setManualEfforts('');setError('');setStatus(msg('已添加并启用 ') + id)
  }
  async function perform(action:'discover'|'save') {
    setBusy(action);setFeedbackSpot(action);setError('');setStatus('')
    try {
      const limit=parallelLimit.trim()
      if(!modelsOnly && action==='save' && limit && (!/^\d+$/.test(limit) || !Number.isSafeInteger(Number(limit)) || Number(limit)<1))
        throw new Error(msg('连接并发上限必须是正整数'))
      const c={...draft,...(!modelsOnly && {maxParallel:limit ? Number(limit) : undefined}),
        ...(!modelsOnly && !api && !customExe && {executable:undefined,args:undefined})}
      const secret = api && !modelsOnly ? clearKey ? '' : key.trim() || undefined : undefined
      if(action==='discover'){
        const rows=await window.baton.discoverModels(c,secret)
        if(!rows.length)throw new Error(msg('服务商返回了空目录。'))
        setDiscovered(rows)
        setStatus(msg('已获取 ') + groupModels(rows,c.protocol).length + msg(' 个模型。保存连接后，可到「模型设置」勾选。'))
        return
      }
      const edit:ConnectionEdit = modelsOnly ? {kind:'models',previous:initial} : {kind:'connection',discovered}
      await onSave(await window.baton.saveConnection(c,secret,edit))
    } catch(e) { setError((action==='discover' ? msg('本次目录未完整更新，已保留原设置。') : '') + cleanError(e)) }
    finally{setBusy(null)}
  }
  const renderFeedback = (spot:'discover'|'manual'|'save') => feedbackSpot === spot ? <>
    {status && <p role="status">{status}</p>}{error && <p ref={feedback} className="error-box" role="alert">{error}</p>}
  </> : null
  return <section className="connection-editor">
    <div className="connections-head"><h3>{modelsOnly ? msg('模型设置 · ') + initial.name : existing ? msg('编辑模型连接') : msg('新增模型连接')}</h3>
      <button className="link" onClick={onCancel} disabled={!!busy}>{modelsOnly ? msg('返回模型列表') : msg('返回连接列表')}</button></div>
    <fieldset disabled={!!busy}>
      {!modelsOnly ? <>
        <details className="connection-details" open>
          <summary>{msg("连接信息")}{existing && ' · ' + initial.name}</summary>
          <div className="connection-fields">
            {references && <p className="muted small-text">{references}</p>}
            {!existing && <div className="connection-preset-bar" role="group" aria-label={msg("快捷预设")}>
              <span>{msg("快捷预设")}</span>
              {API_CONNECTION_PRESETS.map(preset => (
                <button key={preset.id} type="button" className="connection-preset-pill" data-preset-pill={preset.id}
                  aria-pressed={presetId === preset.id} title={preset.hint} onClick={() => pickPreset(preset)}>
                  {preset.label}
                </button>
              ))}
            </div>}
            {activePreset && <p className="connection-preset-tip" role="note">
              <Icon name="info" size={13}/><span>{msg("已套用「")}{activePreset.label}{msg("」预设：")}{activePreset.hint}</span>
            </p>}
            <div className="connection-grid">
              <label>{msg("连接名称")}<input value={draft.name} placeholder={msg("例如：本地推理服务")} onChange={e => patch({ name: e.target.value })}/></label>
              <label>{msg("厂商标识")}<input value={draft.provider} readOnly={existing} placeholder={msg("例如：openai、anthropic、local")} onChange={e => { setPresetId(undefined); patch({ provider: e.target.value }) }}/></label>
            </div>
            <div className="connection-grid"><label>{msg("连接方式")}<select value={api ? 'api' : 'cli'} onChange={e => changeProtocol(e.target.value === 'api' ? 'openai-api' : 'codex-cli')}>
              <option value="cli">{msg("本地 CLI")}</option><option value="api">API</option></select></label>
              <label>{msg("协议")}<select value={draft.protocol} onChange={e => changeProtocol(e.target.value as ConnectionProtocol)}>
                {(Object.entries(protocolNames) as [ConnectionProtocol,string][]).filter(([p]) => p.endsWith('-api') === api).map(([p,n]) => <option key={p} value={p}>{n}</option>)}
              </select></label></div>
            <label>{msg("计费方式")}<select value={draft.billing ?? ''} onChange={e => patch({billing:e.target.value as ModelConnection['billing'] || undefined})}>
              <option value="">{msg("按协议识别")}</option><option value="api">{msg("按用量付费（USD）")}</option><option value="subscription">{msg("订阅额度")}</option>
              <option value="local">{msg("本地推理")}</option><option value="unknown">{msg("未知")}</option></select></label>
            {api ? <>
              <label>{msg("API 基础地址")}<input ref={baseUrlInput} value={draft.baseUrl ?? ''} placeholder={draft.protocol === 'openai-api' ? 'https://api.example.com/v1' : 'https://api.anthropic.com/v1'} onChange={e => { setPresetId(undefined); changeEndpoint({ baseUrl: e.target.value }) }}/></label>
              <label>API Key<input ref={apiKeyInput} type="password" autoComplete="new-password" spellCheck={false} disabled={clearKey} value={key}
                placeholder={initial.hasApiKey ? msg('已保存，留空以保留原密钥') : msg('无认证的本地服务可留空')} onChange={e => setKey(e.target.value)}/></label>
              {initial.hasApiKey && <label className="check"><input type="checkbox" checked={clearKey} onChange={e => { setClearKey(e.target.checked); setKey('') }}/>{msg("清除已保存的密钥")}</label>}
            </> : <>
              {draft.protocol !== 'jsonl-cli' && <label>{msg("启动程序")}<select value={customExe ? 'custom' : 'default'} onChange={e => setCustomExe(e.target.value === 'custom')}>
                <option value="default">{msg("本机默认（PATH）")}</option><option value="custom">{msg("指定程序及参数")}</option></select></label>}
              {customExe && <><label>{msg("CLI 程序")}<input value={draft.executable ?? ''} placeholder={msg("程序名或可执行文件路径")} onChange={e => changeEndpoint({ executable: e.target.value })}/></label>
                <label>{msg("启动参数（每行一个）")}<textarea value={(draft.args ?? []).join('\n')} onChange={e => changeEndpoint({ args: e.target.value ? e.target.value.split('\n') : [] })}/></label></>}
            </>}
          </div>
        </details>

        <ConnectionGuide protocol={draft.protocol}/>
        <label>{msg("此连接并发上限")}<input aria-label={msg("此连接并发上限")} inputMode="numeric" value={parallelLimit}
          placeholder={msg("留空时使用全局上限")} onChange={e => setParallelLimit(e.target.value)}/></label>
        <div className="connections-head"><strong>{msg("模型目录")}</strong>
          <button className="btn" onClick={()=>void perform('discover')}>{busy==='discover' ? msg('正在获取…') : msg('自动获取模型')}</button></div>
        {renderFeedback('discover')}
        <p className="muted small-text">{msg("已保存")} {groupConnectionModels(initial).length} {msg("个模型。启停与推理档请到「模型设置」调整。")}</p>
      </> : <>
        <div className="model-search">
          <input type="search" aria-label={msg("搜索模型")} placeholder={msg("搜索模型 ID 或显示名称")} value={query} onChange={e => setQuery(e.target.value)}/>
          <span role="status">{groupModels(draft.models, draft.protocol).length} {msg("个模型 · 已选")} {selected.length} {msg("个模型")}</span>
        </div>
        <p className="muted small-text">{msg("启用的模型可用于聊天、讨论及手选；只有另开「参与自动派单」的模型才会自动接单。展开可启用具体推理档、设置默认档。")}</p>
        <ConnectionModelList connection={draft} query={query} newIds={new Set()} onChange={setDraft}/>
        <div className="manual-model"><input aria-label={msg("手动模型 ID")} value={manual} placeholder={msg("手动输入模型 ID")} onChange={e => setManual(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); addManual() } }}/><button className="btn" disabled={!manual.trim()} onClick={addManual}>{msg("添加模型")}</button></div>
        {renderFeedback('manual')}
        {!googleCli && <details className="model-effort-entry"><summary>{msg("手动补充推理强度")}</summary>
          <label>{msg("厂商支持的强度")}<input aria-label={msg("手动推理强度")} placeholder={msg("例如 low, high，按服务文档填写")} value={manualEfforts}
            onChange={e => setManualEfforts(e.target.value)}/></label></details>}

        {(billingKind(draft) === 'api' || draft.protocol.endsWith('-cli')) && selected.length > 0 &&
        <details className="connection-details"><summary>{billingKind(draft) === 'api' ? msg('每百万 token 价格（USD）') : msg('每日预算参考单价（美元 / 百万 Token）')}</summary>
          <p className="muted">{msg("优先使用服务商返回的费用。留空的单价表示未知。")}{billingKind(draft) !== 'api' && msg('参考单价用于估算，订阅不会因此改为按量计费。变更单价后，旧任务可能需要重新确认模型。')}</p>
          {selected.map(m => <fieldset key={m.id}><legend>{m.label}</legend><div className="connection-grid">{priceFields.map(field =>
            <label key={field}>{({input:msg('普通输入'),output:msg('输出'),cacheRead:msg('缓存读取'),cacheWrite:msg('缓存写入'),cacheWrite1h:msg('一小时缓存写入')})[field]}
              <input type="number" step="any" min="0" value={draft.prices?.[m.id]?.[field] ?? ''} onChange={e => {
                const rates = {...draft.prices?.[m.id]}
                if (e.target.value === '') delete rates[field]; else rates[field] = e.target.valueAsNumber
                patch({prices:{...draft.prices,[m.id]:rates}})
              }}/></label>)}</div></fieldset>)}</details>}

        <ArcAgi2Chart selections={connectionArcAgi2Choices(draft).filter(c=>c.selected)}/>
      </>}
      {renderFeedback('save')}
      <div className="actions"><button className="btn" onClick={onCancel}>{msg("取消")}</button>
        <button className="btn primary" onClick={()=>void perform('save')}>{busy==='save' ? msg('正在保存…') : modelsOnly ? msg('保存模型') : msg('保存连接')}</button></div>
    </fieldset>
  </section>
}
