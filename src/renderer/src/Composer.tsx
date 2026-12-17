import { msg } from '../../shared/locale'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import SoulTeamModal from './SoulTeamModal'
import { captainConnection, captainProvider } from '../../shared/dispatchSoul'
import { dispatchCatalog, NO_DISPATCH_MODELS } from '../../shared/dispatchPresets'
import { GOAL_HELP, goalModeSupported, parseGoalCommand } from '../../shared/goal'
import type { ChatWebSearchMode, JobInfo, JobMode, ModelConnection, ModelRef, RepoContextMode, Settings, Strategy } from '../../shared/types'
import { cleanError, modelLabel, type Models } from './ui'
import type { SettingsSection } from './SettingsDialog'
import { useFolderCheck } from './hooks/useProject'
import ModelPicker from './ModelPicker'
import ParticipantPicker from './ParticipantPicker'
import ArcAgi2Chart from './ArcAgi2Chart'
import { connectionArcAgi2Choices } from '../../shared/arcAgi2'
import { defaultModels } from '../../shared/modelReasoning'
import NewProjectButton from './NewProjectButton'
import { Icon, type IconName } from './icons'
import { folderKey } from './projects'
import { PermissionHint, permissionNote } from './PermissionModePicker'
import type { PermissionMode } from '../../shared/permissionMode'
import { useBudgetNotice } from './AvailabilityBar'
import { useDiscussionUrls, type SnapshotAction } from './DiscussionUrlSnapshots'
import ComposerCore from './ComposerCore'
import { useComposerCommands } from './composerCommands'
import { ModePicker } from './ComposerPickers'
import type { HistoryRow } from '../../shared/jobSync'
import { referencePrefix, useConversationReferences } from './conversationMentions'
import { useSkills } from './skillsStore'
import { clearDraft, newDraftKey, useDraftText } from './composerDrafts'
import { resolveChatWebSearch, useChatWebSearchPref } from './WebSearchChip'
import RepoContextDrawer, { RepoContextAttachedChip } from './RepoContextDrawer'


/** Tells a new user what a project is, and fixes a folder that cannot be used yet, before they type. */
function ProjectGate({ repo, folder, mode, onPick, onCreated }: {
  repo: string; folder: ReturnType<typeof useFolderCheck>; mode: JobMode; onPick: () => void; onCreated: (path: string) => void
}) {
  const readOnlyContext = mode !== 'auto'
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const name = repo.split(/[\\/]/).filter(Boolean).pop() ?? repo
  const check = folder.check
  async function init() {
    setBusy(true)
    setError('')
    try {
      await window.baton.initRepo(repo)
      folder.recheck()
    } catch (err) { setError(cleanError(err)) }
    finally { setBusy(false) }
  }
  const gate = (title: string, text: string, actions: ReactNode) => <div className="project-gate" role="note">
    <span className="project-gate-icon"><Icon name="folder" size={18}/></span>
    <div className="project-gate-text"><b>{title}</b><p>{text}</p>{error && <p className="bad-text">{error}</p>}</div>
    <div className="project-gate-actions">{actions}</div>
  </div>
  if (!repo) return gate(msg('先选一个项目文件夹'), mode === 'consensus' ? msg('所有参与者会读取同一份项目快照，讨论不会修改文件。')
    : mode === 'manual' ? msg('对话可以参考项目中已提交的文件。') : msg('Baton 会在单独的副本里修改代码，你确认后才会合并。'),
    <><button className="btn primary" onClick={onPick}>{msg("选择文件夹")}</button><NewProjectButton onCreated={onCreated}/></>)
  if (!check) return null
  if (!check.exists) return gate(msg('找不到「') + name + msg("」"), msg('这个文件夹可能被移动或删除了：') + repo,
    <button className="btn primary" onClick={onPick}>{msg("换一个文件夹")}</button>)
  if (!check.git) return gate(msg("「") + name + msg('」还不是 Git 仓库'), (readOnlyContext ? msg('对话需要一份可供查阅的项目快照。') : msg('Baton 用 Git 记录模型的每次改动，方便你检查后再合并。')) + msg('初始化会在这个文件夹里创建 .git，并把现有文件做成第一个提交。'),
    <><button className="btn primary" disabled={busy} onClick={() => void init()}>{busy ? msg('初始化中…') : msg('初始化为 Git 仓库')}</button>
      <button className="btn" disabled={busy} onClick={onPick}>{msg("换一个文件夹")}</button></>)
  if (check.root && folderKey(check.root) !== folderKey(repo)) return <p className="project-note"><Icon name="info" size={14}/>{msg("\n    「")}{name}{msg("」在仓库「")}{check.root.split(/[\\/]/).filter(Boolean).pop()}{msg("」里面，")}{readOnlyContext ? msg('对话可以查阅整个仓库已提交的内容。') : msg('Baton 会以整个仓库为单位工作，改动可能涉及这个文件夹以外的文件。')}</p>
  return null
}

const legacyParticipants =['codex:gpt-6.2-astra@max', 'claude:sonnet']
const modelKey = (ref: ModelRef) => ref.agent + ':' + ref.model

const suggestions = (): Record<JobMode, [IconName, string][]> => ({
  auto: [
    ['check', msg('给核心功能补上单元测试')],
    ['file', msg('在 README 里补充安装和运行步骤')],
    ['columns', msg('整理重复代码，保持现有功能不变')]
  ],
  manual: [
    ['folder', msg('介绍这个项目和入口文件')],
    ['diff', msg('检查最近一次提交的改动')],
    ['terminal', msg('帮我分析这条报错，给出修复建议')]
  ],
  consensus: [
    ['columns', msg('比较两种测试方案的利弊')],
    ['shield', msg('评估项目风险，列出修复优先级')],
    ['users', msg('讨论新功能适合放在哪个模块')]
  ]
})

export default function Composer(props: {
  repo: string
  models: Models | null
  connections: ModelConnection[]
  savingSettings?: boolean
  onConnections?: (list: ModelConnection[], models?: Models) => Promise<void>
  strategies: Strategy[]
  settings: Settings | null
  onPickRepo: () => void
  onCreatedProject: (path: string) => void
  onStarted: (j: JobInfo) => void
  onOpenSettings: (section: SettingsSection) => void
  /** Earlier conversations that `@` may reference; their digests go in front of the first message. */
  conversations?: readonly HistoryRow[][]
}) {
  const { strategies, settings } = props
  const folder = useFolderCheck(props.repo)
  const [permissionMode, setPermissionMode] = useState<PermissionMode>('auto')
  const projectReady = !!props.repo && !!folder.check?.git
  const [mode, setMode] = useState<JobMode>(() => {
    const saved = localStorage.getItem('baton.mode')
    return saved === 'manual' || saved === 'consensus' ? saved : 'auto'
  })
  // The default rule from settings applies until the user picks another rule for this conversation in the composer.
  const [leaderKey, setLeaderKey] = useState('')
  const [participants, setParticipants] = useState<string[] | null>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem('baton.participants') ?? 'null')
      if (Array.isArray(saved) && saved.length >= 2 && saved.length <= 3 && saved.every(x => typeof x === 'string')) return saved
    } catch { /* fall back to the default pair */ }
    return null
  })
  const [manualKey, setManualKey] = useState(() => localStorage.getItem('baton.manual') ?? '')
  const [allowEffortFallback, setAllowEffortFallback] = useState(false)
  const [webSearch, setWebSearch] = useChatWebSearchPref()
  const [repoContextOverride, setRepoContextOverride] = useState<RepoContextMode>()
  const [showChart, setShowChart] = useState(false)
  const skills = useSkills(props.repo)
  // What is typed, attached and referenced here is kept per project, so it is still here after a detour.
  const draftKey = newDraftKey(props.repo)
  const [prompt, setPrompt] = useDraftText(draftKey)
  const references = useConversationReferences(draftKey, props.conversations)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const submitting = useRef(false)
  const mounted = useRef(true)
  const textarea = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  useEffect(() => { setRepoContextOverride(undefined) }, [props.repo])

  const defaultRepoContext: RepoContextMode = (props.repo ? settings?.repos?.[props.repo]?.defaultRepoContext : undefined) ?? 'off'
  const repoContext: RepoContextMode = repoContextOverride ?? defaultRepoContext
  const canAttachRepoContext = mode !== 'consensus'
  const effectiveRepoContext: RepoContextMode = canAttachRepoContext ? repoContext : 'off'
  const repoContextDisabledReason = !canAttachRepoContext ? msg('讨论模式暂不支持自动附带仓库现场，可复制下方摘要粘贴到问题中。') : undefined
  const strategyId = settings?.activeStrategyId || ''

  const strategy = strategies.find((s) => s.id === strategyId)
  const allowed = (settings && captainProvider(settings)) ?? strategy?.allowedProvider
  const pool = mode === 'auto' && props.models ? dispatchCatalog(props.models) : props.models
  const connection = mode === 'auto' ? captainConnection(settings) : undefined
  const models = (allowed || connection) && pool ? Object.fromEntries(Object.entries(pool).filter(([id,rows]) =>
    (!connection || connection === id) && (!allowed || (rows[0]?.provider ?? id) === allowed))) : pool
  const agents = Object.keys(models ?? {}).filter(a => models?.[a]?.length)
  const available = agents.flatMap(agent => models![agent].map(o => ({ agent, model: o.id })))
  const noDispatch = mode === 'auto' && !!models && !available.length
  const familyDefaults = agents.flatMap(agent => defaultModels(models![agent]).map(o => ({ agent, model:o.id })))
  const chosenLeader = available.find(r => modelKey(r) === leaderKey)
  // Manual mode: the last model used, else the first connection the user previously picked, else the first model.
  const preferredAgent = localStorage.getItem('baton.agent')
  const manual = available.find(r => modelKey(r) === manualKey) ?? familyDefaults.find(r => r.agent === preferredAgent) ?? familyDefaults[0]
  const manualConnection = manual ? props.connections.find(c => c.id === manual.agent) : undefined
  const budgetNotice = useBudgetNotice(mode === 'manual' ? manual?.agent : undefined)
  const manualFallbackProtocol = manual ? models?.[manual.agent]?.[0]?.protocol : undefined
  const webSearchState = resolveChatWebSearch(webSearch, manualConnection, manualFallbackProtocol)
  const activeWebSearch: ChatWebSearchMode = mode === 'manual' ? webSearchState.effective : 'off'
  const web = useDiscussionUrls(mode, prompt, props.repo, busy, draftKey, activeWebSearch)
  const attachments = web.draft
  const hasContent = !!prompt.trim() || attachments.items.length > 0
  const graphChoices = showChart && mode === 'manual' ? props.connections.flatMap(connectionArcAgi2Choices).filter(c => c.selected && agents.includes(c.connection))
    .map(c => ({ ...c, selected:manual?.agent === c.connection && manual.model === c.id })) : []
  const defaults = familyDefaults.filter(r => legacyParticipants.includes(modelKey(r)))
  if (defaults.length < 2) {
    for (const r of familyDefaults) {
      if (!defaults.some(d => d.agent === r.agent)) defaults.push(r)
      if (defaults.length >= 2) break
    }
    if (defaults.length < 2) defaults.push(...familyDefaults.filter(r => !defaults.includes(r)).slice(0, 2 - defaults.length))
    if (defaults.length < 2) defaults.push(...available.filter(r => !defaults.some(d => modelKey(d) === modelKey(r))).slice(0, 2 - defaults.length))
  }
  const retained = [...new Set(participants ?? [])].map(key => available.find(r => modelKey(r) === key))
    .filter((r): r is ModelRef => r !== undefined)
  const chosenParticipants = participants === null || (participants.length && !retained.length) ? defaults : retained
  const participantsValid = chosenParticipants.length >= 2 && chosenParticipants.length <= 3
  const configured = available.find(r=>settings?.captainRef && modelKey(r)===modelKey(settings.captainRef))
  const lead = chosenLeader ?? (mode === 'auto' ? configured : strategy?.planner)
  function chooseChatModel(ref: ModelRef | undefined) {
    if (ref) setManualKey(modelKey(ref))
    setAllowEffortFallback(false)
  }
  function chooseLeader(ref: ModelRef | undefined) {
    setLeaderKey(ref ? modelKey(ref) : '')
  }
  const compared = [mode === 'manual' ? manual : lead, ...(mode === 'consensus' ? chosenParticipants : [])]
    .filter((ref): ref is ModelRef => !!ref)
  function changeMode(next: JobMode) {
    if (mode === next) return
    setError('')
    setShowChart(false)
    setMode(next)
    localStorage.setItem('baton.mode', next)
  }
  // The command palette picks a mode the same way the mode chip does.
  useComposerCommands(command => {
    if (!('mode' in command) || busy) return
    changeMode(command.mode)
    textarea.current?.focus({ preventScroll: true })
  })

  const [sendLabel, setSendLabel] = useState('')
  const submit = async (action: SnapshotAction = 'send') => {
    if (!hasContent || attachments.reading || submitting.current) return
    if (action !== 'attach' && budgetNotice) return
    const goalCommand = action === 'attach' ? undefined : parseGoalCommand(prompt)
    if (goalCommand && goalCommand.action !== 'start') return setError(msg(GOAL_HELP))
    if (goalCommand && !goalModeSupported(mode, permissionMode)) return setError(msg('用「聊天」，或在「派单」中选择执行权限后开启 /goal。不会自动切换设置。'))
    if (action !== 'attach' && !projectReady) return setError(props.repo ? msg('这个项目文件夹还不能用，请先按上方提示处理') : msg('请先选择项目文件夹或新建项目'))
    if (action !== 'attach' && !available.length) return setError(noDispatch ? msg(NO_DISPATCH_MODELS) : msg('请先在模型设置中启用模型'))
    if (action !== 'attach' && mode === 'manual' && !manual) return setError(msg('请选择已启用的模型'))
    if (action !== 'attach' && mode === 'consensus' && !participantsValid) return setError(msg('请选择 2–3 个参与模型'))
    submitting.current = true
    setSendLabel(action === 'attach' ? msg('正在准备网页附件…') : msg('正在准备发送…'))
    setBusy(true)
    setError('')
    try {
      const prepared = await web.prepare(action)
      if (action === 'attach' || !prepared || !mounted.current) return
      const prefix = await referencePrefix(references.items)
      if (!mounted.current) return
      localStorage.setItem('baton.mode', mode)
      if (mode === 'manual' && manual) {
        localStorage.setItem('baton.agent', manual.agent)
        localStorage.setItem('baton.manual', modelKey(manual))
      }
      const files = prepared.length ? prepared : undefined
      const sendRepoContext = canAttachRepoContext
        ? (repoContext !== 'off' || defaultRepoContext !== 'off' ? repoContext : undefined)
        : (defaultRepoContext !== 'off' ? 'off' : undefined)
      const sentFrom = draftKey
      setSendLabel(msg('正在等待建立工作区…'))
      const j = await window.baton.run(
        mode === 'manual'
          ? { repoPath: props.repo, prompt: prefix + (goalCommand?.objective ?? prompt), mode, strategyId, manual: manual!, attachments: files, manualChat:true, permissionMode,
            ...(goalCommand && { goal: true as const }),
            ...(allowEffortFallback && {allowEffortFallback:true}),
            ...(activeWebSearch !== 'off' && { webSearch: activeWebSearch }),
            ...(sendRepoContext !== undefined && { repoContext: sendRepoContext }) }
          : { repoPath: props.repo, prompt: prefix + (goalCommand?.objective ?? prompt), mode, ...(mode==='consensus' && {strategyId}), leader: chosenLeader, attachments: files,
              ...(goalCommand && { goal: true as const }),
              permissionMode: mode === 'consensus' ? undefined : permissionMode,
              participants: mode === 'consensus' ? chosenParticipants : undefined,
              ...(sendRepoContext !== undefined && { repoContext: sendRepoContext }) }
      )
      // Sent: the draft is gone even if this page was left while sending.
      clearDraft(sentFrom)
      if (mounted.current) {
        setPrompt('')
        attachments.clear()
        references.clear()
        setRepoContextOverride(undefined)
        props.onStarted(j)
      }
    } catch (err) {
      if (mounted.current) setError(cleanError(err))
    } finally {
      submitting.current = false
      if (mounted.current) { setBusy(false); setSendLabel('') }
    }
  }
  const permissionHint = mode !== 'consensus' && !!permissionNote(permissionMode)
  const effortChoice = mode === 'manual' && !!manual && !!models?.[manual.agent]?.find(m=>m.id === manual.model)?.reasoning

  const repoName = props.repo.split(/[\\/]/).filter(Boolean).pop()
  const missingModels = !!models && !available.length
  const setupConnection = !props.connections.length && !Object.values(props.models ?? {}).some(options => options.length)
  const needsParticipants = mode === 'consensus' && !participantsValid

  return (
    <div className="composer-wrap">
      <h1 className="composer-title">{mode === 'manual' ? msg('想聊点什么？') : mode === 'consensus' ? msg('想让大家讨论什么？') : msg('今天想完成什么？')}</h1>
      <div className="composer-context-row">
        <p className="composer-context">
          <button className="project-link link" onClick={props.onPickRepo} title={props.repo ? props.repo + msg('\n点击切换项目') : msg('选择项目')}>
            <Icon name="folder" size={15}/><span>{props.repo ? (mode === 'manual' ? msg('参考项目 · ') : mode === 'consensus' ? msg('只读项目 · ') : msg('在项目中工作 · ')) + repoName : msg('选择一个项目开始')}</span><Icon name="chevron" size={13}/>
          </button>
          {/* The cost chart opens from the model menu; once open it can be folded away here. */}
          {showChart && <button type="button" className="link oct-home-toggle" aria-expanded onClick={() => setShowChart(false)}>{msg("收起模型成本对比")}</button>}
        </p>
        {projectReady && <RepoContextDrawer repoPath={props.repo} mode={effectiveRepoContext} onModeChange={setRepoContextOverride}
          attachDisabledReason={repoContextDisabledReason}/>}
      </div>
      <ProjectGate repo={props.repo} folder={folder} mode={mode} onPick={props.onPickRepo} onCreated={props.onCreatedProject}/>
      <ComposerCore repo={props.repo} templates={settings?.promptTemplates} skills={skills} variant="home" inputRef={textarea} value={prompt} onValueChange={setPrompt} readOnly={busy} autoFocus
        ariaLabel={msg("新消息")} attachments={attachments} onSubmit={() => void submit()}
        submitStatus={sendLabel}
        conversations={props.conversations} references={references}
        repoContextChip={projectReady && <RepoContextAttachedChip mode={effectiveRepoContext} disabled={busy} onRemove={() => setRepoContextOverride('off')}/>}
        placeholder={mode === 'consensus' ? msg('提出一个问题，多个模型各自作答后汇总结论（不改代码）') : mode === 'manual' ? msg('给选定的模型发消息…')
          : permissionMode === 'plan' ? msg('描述要做的事，先出计划，不改代码…') : msg('提一个问题，或描述想要修改的内容…')}
        reasoningEffort={mode === 'consensus' ? undefined : { models, value: mode === 'manual' ? manual : lead,
          onChange: mode === 'manual' ? chooseChatModel : chooseLeader, disabled: busy }}
        permission={{ mode: permissionMode, jobMode: mode, disabled: busy,
          webSearch: mode === 'manual' ? { ...webSearchState, onChange: setWebSearch } : undefined,
          onChange: setPermissionMode }}
        leading={<>
          <ModePicker mode={mode} disabled={busy} placement="bottom-start" onChange={changeMode}/>
          {mode !== 'manual'
            ? <ModelPicker models={models} familiesOnly={mode === 'auto'} label={mode === 'auto' ? msg('SOUL 队长') : msg('主导')} value={chosenLeader}
                onChange={chooseLeader}
                onCompare={() => setShowChart(true)}
                auto={{title:mode==='auto' && configured ? modelLabel(models,configured) : msg('自动'),detail: mode==='auto' ? msg('按派单手册选择可用队长') : msg('按默认设置选择主导')}}
                onManage={() => props.onOpenSettings('models')}/>
            : <ModelPicker models={models} familiesOnly label={msg("模型")} value={manual}
                onChange={chooseChatModel}
                onCompare={() => setShowChart(true)}
                onManage={() => props.onOpenSettings('models')}/>}
          {mode === 'auto' && settings && props.onConnections && <SoulTeamModal shortcut settingsRevision={settings.settingsRevision} blocked={props.savingSettings}
            connections={props.connections} onConnections={props.onConnections} captainRef={lead}
            dispatchSoul={settings.dispatchSoul} allowedProvider={allowed} allowedConnection={connection}/>}
        </>}
        trailing={<button type="button" className="send-turn" aria-label={mode === 'manual' ? msg('发送') : msg('运行')}
          title={!projectReady ? msg('先选择项目文件夹') : mode === 'manual' ? msg('发送（Enter）') : busy ? msg('启动中…') : msg('运行（Enter）')}
          disabled={!hasContent || attachments.disabled || !projectReady || missingModels || needsParticipants || !!budgetNotice} onClick={() => void submit()}>
          <Icon name="send" size={16}/>
        </button>}
        notes={[
          budgetNotice,
          web.note(action => void submit(action)),
          missingModels && <p key="model-pool" role="status">
            {setupConnection ? msg('还没有连接模型。') : noDispatch ? msg(NO_DISPATCH_MODELS) : msg('尚未启用可用模型。')}{' '}
            <button type="button" className="link" onClick={() => props.onOpenSettings(setupConnection ? 'connections' : 'models')}>
              {setupConnection ? msg('添加模型连接') : msg('打开模型设置')}
            </button>
          </p>,
          !missingModels && needsParticipants && <p key="participants" role="status">{msg("请选择 2–3 个参与讨论的模型。")}</p>,
          permissionHint && <PermissionHint key="permission" mode={permissionMode}/>,
          effortChoice && <label key="effort" className="composer-note-check"><input type="checkbox" checked={allowEffortFallback}
            onChange={e=>setAllowEffortFallback(e.target.checked)}/><span>{msg("允许在同一模型当前已勾选的推理档内调整")}</span></label>
        ]}>
        {mode === 'consensus' && <div className="model-controls">
          <ParticipantPicker models={models} value={chosenParticipants} onManage={() => props.onOpenSettings('models')}
            onChange={refs => {
              const next = refs.map(modelKey)
              setParticipants(next)
              localStorage.setItem('baton.participants', JSON.stringify(next))
            }}/>
        </div>}
      </ComposerCore>
      {error && <div className="error-box" role="alert">{error}</div>}
      {showChart && <ArcAgi2Chart action={mode === 'manual' ? { mode:'manual', choices:graphChoices,
        choose:c => { setManualKey(modelKey({agent:c.connection,model:c.id})); setAllowEffortFallback(false) } } : undefined}
        selections={mode === 'manual' ? graphChoices : compared.map(r => {
        const connection = props.connections.find(c => c.id === r.agent)
        const option = connection && connectionArcAgi2Choices(connection).find(c => c.id === r.model)
        const model = models?.[r.agent]?.find(m => m.id === r.model)
        return option ?? { id:r.model, connection:r.agent, provider:model?.provider ?? r.agent, reasoning:model?.reasoning, protocol:connection?.protocol }
      })}/>}
      {!prompt && !attachments.items.length && !showChart && <section className="suggestions" aria-label={msg("试试这些指令")}>
        {suggestions()[mode].map(([icon, text]) => <button key={text} type="button" className="suggestion" onClick={() => { setPrompt(text); textarea.current?.focus() }}>
          <Icon name={icon} size={15}/>{text}
        </button>)}
      </section>}
    </div>
  )
}
