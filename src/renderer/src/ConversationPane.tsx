import { msg } from '../../shared/locale'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { dispatchCatalog, NO_DISPATCH_MODELS } from '../../shared/dispatchPresets'
import { captainConnection, captainProvider, conversationConnection, savedDispatchBounds, strategyConnection } from '../../shared/dispatchSoul'
import type { Settings, ApprovalRequest, ChatWebSearchMode, JobInfo, JobMode, MergeFailure, ModelConnection, ModelOption, ModelRef, PermissionMode, PromptTemplate, RepoContextMode, Strategy, FollowUpExtras, TurnSetup } from '../../shared/types'
import { familyRepresentative, groupModels, modelReasoning } from '../../shared/modelReasoning'
import { buildMergeCheckFixPrompt } from '../../shared/checkDiagnostics'
import { canMerge, needsWorkbenchReview, inheritedPermission, turnStartedAt } from '../../shared/jobs'
import { fmtDuration, useNow } from './activity'
import ConversationTurn from './ConversationTurn'
import { CodePreview, type CodePreviewRequest } from './Markdown'
import type { SnippetPreviewData } from './SnippetPreview'
import type { ProjectFileLink } from '../../shared/projectFileLink'
import { isChatReply } from './ManualChatReply'
import QuestionRail from './QuestionRail'
import Workbench, { panelTabs, type FileView, type WorkbenchTab } from './Workbench'
import { useConversationFiles } from './ConversationFiles'
import Chip from './ui/Chip'
import { JOB_STATUS_LABEL, cleanError, effortLabel, type Models } from './ui'
import { Icon, MODE_META, ModeIcon } from './icons'
import ModelPicker from './ModelPicker'
import { manualChoice } from '../../shared/manualGrant'
import { useBudgetNotice } from './AvailabilityBar'
import DiscussionModels from './DiscussionModels'
import { PermissionHint, permissionNote } from './PermissionModePicker'
import { useDiscussionUrls, type SnapshotAction } from './DiscussionUrlSnapshots'
import ComposerCore from './ComposerCore'
import { ModePicker } from './ComposerPickers'
import StatusStrip from './StatusStrip'
import SendDraftsBox from './SendDraftsBox'
import ParticipantPicker from './ParticipantPicker'
import { conclusionPrompt } from './conclusion'
import { useComposerCommands } from './composerCommands'
import type { HistoryRow } from '../../shared/jobSync'
import { parseBtw } from './BtwOverlay'
import { goalModeSupported, parseGoalCommand, type GoalAction } from '../../shared/goal'
import GoalBar from './GoalBar'
import { useSideQuestions } from './sideQuestionsStore'
import SelectionQuoteBar, { appendQuotedText } from './SelectionQuoteBar'
import PlanBar, { showsPlanBar } from './PlanBar'
import { useConversationMemory } from './ConversationMemoryPanel'
import { RepoContextAttachedChip } from './RepoContextDrawer'
import { resolveChatWebSearch, useChatWebSearchPref } from './WebSearchChip'
import { referencePrefix, useConversationReferences } from './conversationMentions'
import { useSkills } from './skillsStore'
import { chatDraftKey, clearDraft, useDraftText } from './composerDrafts'

export interface TurnLocation { id: string; align: 'question' | 'end' }

/** The model a families-only picker offers for this one: its family's default. */
function familyOf(options: ModelOption[], ref: ModelRef): ModelRef {
  const group = groupModels(options).find(g => g.options.some(m => m.id === ref.model))
  return group ? { agent: ref.agent, model: familyRepresentative(group.options).id } : ref
}

export default function ConversationPane({ settings, templates, turns, location, models, strategies, workbenchTab, onWorkbenchTab, onSent, onJump, onModelSettings, onProjectSettings, approvals = [], connections = [], conversations = [], defaultRepoContext = 'off' }: {
  turns: JobInfo[]; location: TurnLocation | null; models: Models | null; strategies: Strategy[]
  settings?: Settings
  templates?: PromptTemplate[]
  approvals?: ApprovalRequest[]
  connections?: ModelConnection[]
  /** Conversations that `@` may reference in a follow-up. */
  conversations?: readonly HistoryRow[][]
  /** Project default for attaching host repository context when not overridden for this turn. */
  defaultRepoContext?: RepoContextMode
  workbenchTab: WorkbenchTab | null; onWorkbenchTab: (tab: WorkbenchTab | null) => void
  onSent: (job: JobInfo) => void; onJump: (job: JobInfo) => void
  onModelSettings?: () => void
  onProjectSettings?: () => void
}) {
  const first = turns[0], latest = turns[turns.length - 1]
  // The next message may switch the way of working while nothing runs. Until it is sent, the pickers below hold
  // that way's models here; sending saves them as the conversation's selection. Earlier turns keep their own.
  const [switchTo, setSwitchTo] = useState<JobMode>()
  /** 聊天: the model. 派单 and 讨论: the leader, undefined to follow the dispatch rule. */
  const [switchModel, setSwitchModel] = useState<ModelRef>()
  // Set only when the reader picks 自动 for the leader of a switch: the rule's planner then leads instead of the model in use.
  const [leaderAuto, setLeaderAuto] = useState(false)
  const [switchParticipants, setSwitchParticipants] = useState<ModelRef[]>()
  const mode = switchTo ?? latest.mode
  const switching = mode !== latest.mode
  const manual = mode === 'manual'
  const workbenchJob = turns.find(job => job.id === location?.id) ?? latest
  // The panel shows only a page this turn has: a chat reply has no 进度 page, whatever page was open before.
  const tabs = panelTabs(workbenchJob)
  const panelTab = workbenchTab ? (tabs.some(tab => tab.id === workbenchTab) ? workbenchTab : tabs[0].id) : null
  const lastPanelTab = useRef<WorkbenchTab | null>(null)
  useEffect(() => { if (panelTab) lastPanelTab.current = panelTab }, [panelTab])
  // Requests from this conversation's turns; each is answered inside its own turn.
  const asking = approvals.filter(a => turns.some(turn => turn.id === a.jobId))
  const [scopeChoice, setScopeChoice] = useState<{ jobId: string; value: string } | null>(null)
  // A discussion read one committed snapshot; its files open there unless the reader picks the project folder.
  const scopeValue = scopeChoice?.jobId === workbenchJob.id ? scopeChoice.value
    : workbenchJob.mode === 'consensus' && workbenchJob.consensus?.snapshotCommit ? 'job' : 'project'
  const [opinionFocus, setOpinionFocus] = useState<{ jobId: string; streamId: string; nonce: number }>()
  const [compareRequest, setCompareRequest] = useState<{ jobId: string; nonce: number }>()
  const [taskFocus, setTaskFocus] = useState<{ jobId: string; subtaskId: string; nonce: number }>()
  const workbenchToggle = useRef<HTMLButtonElement>(null)
  // Start with conversation attachments; links to repository files explicitly choose the project view.
  const [fileView, setFileView] = useState<FileView>('conversation')
  const [linkedFile, setLinkedFile] = useState<ProjectFileLink & {jobId:string; nonce:number}>()
  const [previewSnippet, setPreviewSnippet] = useState<SnippetPreviewData>()
  const openPreview = useCallback((request: CodePreviewRequest) => {
    setPreviewSnippet({ ...request, nonce: Date.now() })
    onWorkbenchTab('files')
  }, [onWorkbenchTab])
  function showFile(job: JobInfo, file: ProjectFileLink) {
    if (job.id !== workbenchJob.id) onJump(job)
    setPreviewSnippet(undefined)
    setScopeChoice({jobId:job.id, value:'project'})
    setFileView('project')
    setLinkedFile(prev => ({...file, jobId:job.id, nonce:(prev?.nonce ?? 0) + 1}))
    onWorkbenchTab('files')
  }
  // Delivered files of unmerged rounds need a Git read: done once the 文件 page has been opened.
  const [filesLoaded, setFilesLoaded] = useState(false)
  useEffect(() => { if (panelTab === 'files') setFilesLoaded(true) }, [panelTab])
  const files = useConversationFiles(turns, filesLoaded)
  function showConversationFiles() {
    setPreviewSnippet(undefined)
    setLinkedFile(undefined)
    setFileView('conversation')
    onWorkbenchTab('files')
  }
  function inspectChanges(job: JobInfo, value = 'project') {
    if (job.id !== workbenchJob.id) onJump(job)
    setScopeChoice({ jobId: job.id, value })
    onWorkbenchTab('changes')
  }
  function showTasks(job: JobInfo) {
    if (job.id !== workbenchJob.id) onJump(job)
    onWorkbenchTab('tasks')
  }
  /** From the plan bar: open the 进度 page on one subtask, unfolded, in view and briefly highlighted. */
  function focusTask(job: JobInfo, subtaskId: string) {
    if (job.id !== workbenchJob.id) onJump(job)
    setTaskFocus({ jobId: job.id, subtaskId, nonce: Date.now() })
    onWorkbenchTab('tasks')
  }
  function showRecords(job: JobInfo) {
    if (job.id !== workbenchJob.id) onJump(job)
    onWorkbenchTab('records')
  }
  /** From the workbench: open one participant's answer in the conversation and bring it into view. */
  function locateOpinion(job: JobInfo, streamId: string) {
    atEnd.current = false
    setOpinionFocus({ jobId: job.id, streamId, nonce: Date.now() })
  }
  /** From the conversation: show every answer side by side on the workbench's 结论 page. */
  function compareOpinions(job: JobInfo) {
    if (job.id !== workbenchJob.id) onJump(job)
    onWorkbenchTab('changes')
    setCompareRequest({ jobId: job.id, nonce: Date.now() })
  }
  function closeWorkbench() {
    onWorkbenchTab(null)
    workbenchToggle.current?.focus({ preventScroll: true })
  }
  const conversationKey = first.conversationId ?? first.id
  const memoryBrief = useConversationMemory(first.id, turns.length + ':' + latest.status)
  // Unsent input stays with this conversation while the user looks elsewhere; text and picks survive a restart.
  const draftKey = chatDraftKey(conversationKey)
  const [message, setMessage] = useDraftText(draftKey)
  const skills = useSkills(latest.repoPath)
  const [sending, setSending] = useState(false)
  const [sendLabel, setSendLabel] = useState('')
  // While a stop is in flight, nothing new may be sent: it would queue behind the turn being cancelled.
  const [stopping, setStopping] = useState(false)
  const [error, setError] = useState('')
  // Conversation-scoped `/btw` controller lives here (not in Workbench) so tab/round switches never cancel requests.
  const sideModel = first.conversationModel ?? (latest.mode === 'manual' ? latest.manual : latest.leader)
  const sideQuestions = useSideQuestions(conversationKey, first.id, sideModel)
  function openBtw(question?: string) {
    onWorkbenchTab('btw')
    if (question) {
      if (sideQuestions.busy) sideQuestions.setDraft(question)
      else sideQuestions.ask(question)
    }
    sideQuestions.focusInput()
  }
  function quoteToComposer(selected: string) {
    if (sending || pending.current) return
    const next = appendQuotedText(message, selected)
    setMessage(next)
    const el = input.current
    if (el) {
      el.focus({ preventScroll: true })
      queueMicrotask(() => {
        if (document.activeElement === el) el.setSelectionRange(el.value.length, el.value.length)
      })
    }
  }
  function quoteToSideQuestion(selected: string) {
    sideQuestions.prefillQuote(selected)
    onWorkbenchTab('btw')
  }
  // Earlier conversations picked with `@`; their digests go in front of the next message.
  const references = useConversationReferences(draftKey, conversations)
  // A chat saved before chat permissions took effect stays read-only until the user picks another mode.
  const savedPermission = first.conversationPermissionMode ?? inheritedPermission(latest)
  const [permission, setPermission] = useState<PermissionMode>(savedPermission)
  const [permissionBusy, setPermissionBusy] = useState(false)
  useEffect(() => { setPermission(savedPermission) }, [savedPermission])
  const [modelChoice, setModelChoice] = useState<ModelRef>()
  const [allowEffortFallback, setAllowEffortFallback] = useState(false)
  const [webSearch, setWebSearch] = useChatWebSearchPref()
  const [repoContextOverride, setRepoContextOverride] = useState<RepoContextMode>()
  const repoContext: RepoContextMode = repoContextOverride ?? defaultRepoContext
  const canAttachRepoContext = mode !== 'consensus'
  const effectiveRepoContext: RepoContextMode = canAttachRepoContext ? repoContext : 'off'
  const repoContextDisabledReason = !canAttachRepoContext ? msg('讨论模式暂不支持自动附带仓库现场，可复制下方摘要粘贴到问题中。') : undefined
  // The dispatch rule for the next auto-mode message: the one picked in the header, else the latest turn's.
  const strategyId = latest.mode === 'auto' ? latest.dispatchSoul ? latest.strategyId : first.conversationStrategyId ?? latest.strategyId : undefined
  const strategy = latest.mode === 'auto'
    ? strategies.find(s => s.id === strategyId) ?? (strategyId === latest.strategyId ? latest.strategy : undefined) : undefined
  const strategyPending = !!strategy && strategy.id !== latest.strategyId
  const prior = strategyPending ? strategy : savedDispatchBounds(latest) ?? strategy
  const allowed = prior?.allowedProvider
  const connection = mode === 'auto' ? strategyConnection(prior) : conversationConnection(latest)
  const currentProvider = mode === 'auto' && settings ? captainProvider(settings) : undefined
  const currentConnection = mode === 'auto' ? captainConnection(settings) : undefined
  const pool = mode === 'auto' && models ? dispatchCatalog(models) : models
  const modelOptions = pool && (allowed || connection || currentProvider || currentConnection)
    ? Object.fromEntries(Object.entries(pool).filter(([agent, options]) => {
        const provider = options[0]?.provider ?? agent
        return (!allowed || provider === allowed) && (!currentProvider || provider === currentProvider) &&
          (!connection || agent === connection) && (!currentConnection || agent === currentConnection)
      })) : pool
  const selectedModel = modelChoice ?? first.conversationModel ?? (latest.mode === 'manual' ? latest.manual
    : strategyPending ? strategy!.planner : latest.leader ?? latest.strategy?.planner)
  const originalGrant = latest.mode==='auto' ? first.conversationLeaderGrant ??
    (strategyPending ? first.conversationStrategyPlannerGrant : latest.leaderGrant) : first.conversationManualGrant ?? latest.manualGrant
  const originalModel = originalGrant?.selected
  const savedChoice = latest.mode !== 'consensus' && originalGrant && modelOptions ?
    manualChoice(originalGrant,modelOptions[originalGrant.selected.connection] ?? [],
      connections.find(c=>c.id === originalGrant.selected.connection)) : undefined
  const pickerValue = !modelChoice && savedChoice ? savedChoice.ref : selectedModel
  const replacement = modelChoice && modelOptions?.[modelChoice.agent]?.find(m=>m.id === modelChoice.model)
  // The notes under the composer share one box, drawn only when at least one of them applies.
  const permissionHint = mode !== 'consensus' && !!permissionNote(permission)
  const savedNote = savedChoice?.note
  const reselecting = !switching && latest.mode !== 'consensus' && !!modelChoice
  const originalRef = savedChoice?.ref ?? first.conversationModel ?? (latest.mode === 'manual' ? latest.manual :
    strategyPending ? strategy?.planner : latest.leader ?? latest.strategy?.planner)
  const originalOption = originalRef && modelOptions?.[originalRef.agent]?.find(option => option.id === originalRef.model)
  const originalEffort = originalOption && modelReasoning(originalOption, originalOption.protocol)
  const replacementEffort = replacement && modelReasoning(replacement, replacement.protocol)
  const justEffort = reselecting && originalRef?.agent === modelChoice?.agent && originalEffort?.model &&
    originalEffort.model === replacementEffort?.model && originalEffort.effort !== replacementEffort?.effort
  // Defaults for a switch come from this conversation: the model it uses now, the participants of its last
  // discussion, the rule it dispatched with; otherwise the first models on offer.
  const offered = Object.entries(modelOptions ?? {}).flatMap(([agent, options]) => options.map(o => ({ agent, model: o.id })))
  const has = (ref?: ModelRef) => !!ref && offered.some(r => r.agent === ref.agent && r.model === ref.model)
  const inUse = [first.conversationModel, latest.manual, latest.leader].find(has)
  const chatModel = switchModel ?? inUse ?? offered[0]
  const activeManualRef = manual ? (switching ? chatModel : pickerValue) : undefined
  const budgetNotice = useBudgetNotice(activeManualRef?.agent)
  const goalAction = budgetNotice && parseGoalCommand(message)?.action
  const budgetPaused = !!budgetNotice && !parseBtw(message) && (!goalAction || goalAction === 'start')
  const activeManualConnection = activeManualRef ? connections.find(c => c.id === activeManualRef.agent) : undefined
  const activeManualProtocol = activeManualRef ? modelOptions?.[activeManualRef.agent]?.[0]?.protocol : undefined
  const webSearchState = resolveChatWebSearch(webSearch, activeManualConnection, activeManualProtocol)
  const activeWebSearch: ChatWebSearchMode = manual ? webSearchState.effective : 'off'
  const web = useDiscussionUrls(mode, message, first.id, sending, draftKey, activeWebSearch)
  const attachments = web.draft
  const hasContent = !!message.trim() || attachments.items.length > 0
  const lastDiscussion = turns.findLast(t => t.consensus)
  const pair = [...new Map(offered.map(r => [r.agent, r])).values()]
  const defaultParticipants = (pair.length >= 2 ? pair : offered).slice(0, 2)
  const participants = (switchParticipants ?? [first.conversationParticipants, lastDiscussion?.consensus?.opinions.map(o => o.ref)]
    .find(refs => refs?.length && refs.every(has)) ?? defaultParticipants).slice(0, 3)
  // A switch to 讨论 or 派单 keeps the model this conversation uses as its leader, when the target rule offers it.
  // 派单 picks among families, so a model with a chosen reasoning effort maps to its family's default.
  const leaderOptions = modelOptions
  const noDispatch = mode === 'auto' && !!leaderOptions && !Object.values(switching ? leaderOptions : modelOptions ?? {}).some(list=>list.length)
  const inLeaderOptions = (ref?: ModelRef) => !!ref && !!leaderOptions?.[ref.agent]?.some(m => m.id === ref.model)
  const keptLeader = [first.conversationModel, latest.manual, latest.leader].find(inLeaderOptions)
  const stickyLeader = keptLeader && mode === 'auto' ? familyOf(leaderOptions![keptLeader.agent], keptLeader) : keptLeader
  const switchLeader = switchModel ?? (leaderAuto ? undefined : stickyLeader)
  const effortModels = switching && mode === 'auto' ? leaderOptions : modelOptions
  const effortRef = manual ? activeManualRef : mode === 'auto' ? (switching ? switchLeader : pickerValue) : undefined

  function selectNextModel(ref: ModelRef | undefined) {
    if (switching) {
      setSwitchModel(ref)
      if (!manual) setLeaderAuto(!ref)
    } else setModelChoice(ref)
    setAllowEffortFallback(false)
    setError('')
  }
  const switchReady = !switching || (mode === 'manual' ? !!chatModel : mode === 'consensus' ? participants.length >= 2 : true)
  const scroller = useRef<HTMLDivElement>(null)
  const transcript = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const pending = useRef(false)
  const mounted = useRef(true)
  const atEnd = useRef(true)
  const nearEnd = (viewport: HTMLElement) => viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop < 40
  const [showLatest, setShowLatest] = useState(false)
  function jumpToLatest() {
    const viewport = scroller.current!
    atEnd.current = true
    viewport.scrollTop = viewport.scrollHeight
    setShowLatest(false)
    input.current?.focus({ preventScroll: true })
  }

  useEffect(() => {
    mounted.current = true
    const viewport = scroller.current!
    const observer = new ResizeObserver(() => {
      if (atEnd.current) viewport.scrollTop = viewport.scrollHeight
      setShowLatest(!atEnd.current && !nearEnd(viewport))
    })
    observer.observe(transcript.current!)
    observer.observe(viewport)
    return () => { mounted.current = false; observer.disconnect() }
  }, [])

  useLayoutEffect(() => {
    const viewport = scroller.current!
    const anchor = location?.align === 'question' && document.getElementById('turn-' + location.id)
    atEnd.current = !anchor
    if (anchor) {
      anchor.dataset.jumpTarget = ''
      anchor.focus({ preventScroll: true })
      anchor.scrollIntoView({ block: 'start' })
      return () => { delete anchor.dataset.jumpTarget }
    }
    jumpToLatest()
  }, [location])

  async function choosePermission(next: PermissionMode) {
    // The permission of a switched turn travels with it; the saved one belongs to the current way of working.
    if (switching) return setPermission(next)
    setPermissionBusy(true)
    setError('')
    try {
      await window.baton.updateConversationPermissionMode(first.id, next)
      if (mounted.current) setPermission(next)
    } catch (err) { if (mounted.current) setError(cleanError(err)) }
    finally { if (mounted.current) setPermissionBusy(false) }
  }

  /** Picks the way of working for the next message; picking the current one cancels a switch. */
  function pickMode(next: JobMode) {
    const leaving = next === latest.mode
    setSwitchTo(leaving ? undefined : next)
    setSwitchModel(undefined)
    setLeaderAuto(false)
    setSwitchParticipants(undefined)
    setModelChoice(undefined)
    // A discussion is read-only; work after one starts from the default a new conversation uses.
    setPermission(leaving ? savedPermission : latest.mode === 'consensus' && next !== 'consensus' ? 'auto' : permission)
    setError('')
  }
  /** 按结论执行: the next message dispatches the discussion's conclusion, in this conversation. */
  function executeConclusion(job: JobInfo, custom?: string) {
    const text = custom ?? conclusionPrompt(job)
    if (working || sending || !text) return
    pickMode('auto')
    setMessage(text)
    atEnd.current = true
    requestAnimationFrame(() => input.current?.focus({ preventScroll: true }))
  }
  /** Pre-fills the composer with a concise merge-check failure report so the user can hand it to AI with one click. */
  function fixMergeCheck(job: JobInfo, failure?: MergeFailure) {
    if (working || sending) return
    const text = buildMergeCheckFixPrompt({
      job,
      summary: failure?.summary ?? job.finalCheck?.detail?.split('\n', 1)[0] ?? msg('合并前全量检查未通过'),
      rawDetail: failure?.rawDetail ?? job.finalCheck?.detail
    })
    if (!text) return
    if (mode === 'consensus') pickMode('auto')
    setMessage(text)
    atEnd.current = true
    requestAnimationFrame(() => input.current?.focus({ preventScroll: true }))
  }

  const goalJob = turns.findLast(turn => !!turn.goal)
  const [goalBusy, setGoalBusy] = useState(false)
  const goalPending = useRef(false)
  async function controlGoal(action: GoalAction, fromDraft = false) {
    if (goalPending.current || pending.current) return
    goalPending.current = true
    setGoalBusy(true)
    setError('')
    try {
      const updated = await window.baton.controlGoal(first.id, action)
      if (!mounted.current) return
      if (fromDraft) setMessage(value => value === message ? '' : value)
      if (action === 'status') document.getElementById('active-dispatch-goal')?.focus({ preventScroll: true })
      // Updates arrive through job sync; explicit resume also focuses the original turn.
      if (action === 'resume') onSent(updated)
    } catch (err) {
      if (mounted.current) setError(cleanError(err))
    } finally {
      goalPending.current = false
      if (mounted.current) setGoalBusy(false)
    }
  }

  async function send(retry = false, action: SnapshotAction = 'send') {
    // `/btw question` is a side question: it opens the card and never becomes a turn or joins the queue.
    const side = !retry && action === 'send' ? parseBtw(message) : undefined
    if (side) {
      setMessage('')
      openBtw(side.question || undefined)
      return
    }
    if (pending.current || goalPending.current || stopping || permissionBusy || attachments.reading || (!retry && !hasContent)) return
    const goalCommand = !retry && action !== 'attach' ? parseGoalCommand(message) : undefined
    if (goalCommand && goalCommand.action !== 'start') { await controlGoal(goalCommand.action, true); return }
    if (!retry && action !== 'attach' && budgetPaused) return
    if (goalCommand && !goalModeSupported(mode, permission)) return setError(msg('用「聊天」，或在「派单」中选择执行权限后开启 /goal。不会自动切换设置。'))
    if (goalCommand && working) return setError(msg('先结束当前步骤或处理排队消息，再启动 /goal。'))
    const switchNow = switching && !retry
    if (!retry && action !== 'attach' && noDispatch) return setError(msg(NO_DISPATCH_MODELS))
    if (action !== 'attach' && switchNow && !switchReady) return setError(mode === 'manual' ? msg('请选择已启用的模型') : msg('请选择 2–3 个参与模型'))
    pending.current = true
    setSendLabel(action === 'attach' ? msg('正在准备网页附件…') : msg('正在准备发送…'))
    setSending(true)
    setError('')
    try {
      const files = retry ? await Promise.all((latest.attachments ?? []).map(async ({ id, name, mimeType }) =>
        ({ name, mimeType, data: await window.baton.readAttachment(latest.id, id) }))) : await web.prepare(action)
      if (!files || action === 'attach' || !mounted.current) return
      // Read the picked conversations first: if one cannot be read, nothing has been changed or sent yet.
      const prefix = retry ? '' : await referencePrefix(references.items)
      if (!mounted.current) return
      // The next turn takes its model from the saved conversation selection.
      if (modelChoice && !switchNow) {
        if (latest.mode === 'manual' && allowEffortFallback)
          await window.baton.updateConversationModel(first.id, modelChoice, undefined, true)
        else await window.baton.updateConversationModel(first.id, modelChoice)
        setModelChoice(current=>current === modelChoice ? undefined : current)
      }
      const permissionMode = retry ? inheritedPermission(latest) : permission
      const prompt = retry ? latest.prompt : prefix + (goalCommand?.objective ?? message.trim())
      const attachmentsInput = files.length ? files : undefined
      const setup: TurnSetup | undefined = !switchNow ? undefined : manual
        ? { mode: 'manual', manual: chatModel!, ...(allowEffortFallback && { allowEffortFallback: true }) }
        : { mode: switchTo!, ...(switchLeader && { leader: switchLeader }),
          ...(switchTo === 'consensus' && { participants }) }
      let extras: FollowUpExtras | undefined
      if (retry) {
        const retryWebSearch = latest.mode === 'manual' ? latest.webSearch : undefined
        const retryRepoContext = latest.mode !== 'consensus' ? latest.repoContext : (defaultRepoContext !== 'off' ? 'off' : undefined)
        if (retryWebSearch !== undefined || retryRepoContext !== undefined) {
          extras = {
            ...(retryWebSearch !== undefined && { webSearch: retryWebSearch }),
            ...(retryRepoContext !== undefined && { repoContext: retryRepoContext })
          }
        }
      } else {
        const sendWebSearch = manual ? webSearchState.effective : 'off'
        const sendRepoContext = canAttachRepoContext
          ? (repoContext !== 'off' || defaultRepoContext !== 'off' ? repoContext : undefined)
          : (defaultRepoContext !== 'off' ? 'off' : undefined)
        if (sendWebSearch !== 'off' || sendRepoContext !== undefined) {
          extras = {
            ...(sendWebSearch !== 'off' && { webSearch: sendWebSearch }),
            ...(sendRepoContext !== undefined && { repoContext: sendRepoContext })
          }
        }
      }
      if (goalCommand) extras = { ...extras, goal: true }
      setSendLabel(msg('正在等待确认是否入队…'))
      const job = setup
        ? (extras
            ? await window.baton.followUp(latest.id, prompt, attachmentsInput, setup.mode === 'consensus' ? undefined : permission,
                setup.mode === 'manual' || undefined, setup, extras)
            : await window.baton.followUp(latest.id, prompt, attachmentsInput, setup.mode === 'consensus' ? undefined : permission,
                setup.mode === 'manual' || undefined, setup))
        : latest.mode === 'manual'
          ? (extras
              ? await window.baton.followUp(latest.id, prompt, attachmentsInput, permissionMode, true, undefined, extras)
              : await window.baton.followUp(latest.id, prompt, attachmentsInput, permissionMode, true))
          : (extras
              ? await window.baton.followUp(latest.id, prompt, attachmentsInput, latest.mode === 'consensus' ? undefined : permissionMode, undefined, undefined, extras)
              : await window.baton.followUp(latest.id, prompt, attachmentsInput, latest.mode === 'consensus' ? undefined : permissionMode))
      // Sent: the draft is gone even if the user left this conversation while it was sending.
      if (!retry) clearDraft(draftKey)
      if (mounted.current) {
        if (!retry) {
          setMessage('')
          attachments.clear()
          references.clear()
          setRepoContextOverride(undefined)
        }
        if (switchNow) {
          setSwitchTo(undefined)
          setSwitchModel(undefined)
          setLeaderAuto(false)
          setSwitchParticipants(undefined)
          setAllowEffortFallback(false)
        }
        onSent(job)
        input.current?.focus()
      }
    } catch (err) {
      if (mounted.current) setError(cleanError(err))
    } finally {
      pending.current = false
      if (mounted.current) { setSending(false); setSendLabel('') }
    }
  }

  const live = turns.filter(job => ['queued', 'planning', 'running'].includes(job.status))
  const working = live.length > 0
  const current = live.find(job => job.status !== 'queued')
  const queued = live.length - (current ? 1 : 0)
  const drafts = turns.filter(job => job.status === 'queued')
  const queueMode = first.conversationQueueMode === 'manual' ? 'manual' : 'auto'
  // 手动 with nothing running: the drafts wait for the user, so there is no reply to stop and Esc must not clear them.
  const held = queueMode === 'manual' && !current && drafts.length > 0
  const now = useNow(!!current)
  const started = current && turnStartedAt(current)
  useEffect(() => { if (!working) setStopping(false) }, [working])
  // The command palette switches the way of working the same way the chip does.
  useComposerCommands(command => {
    if (!('mode' in command) || working || sending) return
    pickMode(command.mode)
    input.current?.focus({ preventScroll: true })
  })

  async function stop() {
    if (stopping) return
    setStopping(true)
    setError('')
    try {
      // Cancel waiting messages first, so none of them starts when the running turn ends.
      for (const job of [...live].reverse()) await window.baton.cancel(job.id)
    } catch (err) {
      if (mounted.current) {
        setError(cleanError(err))
        setStopping(false)
      }
    }
  }

  // Only the newest turn can be retried, so a retry never jumps ahead of a later message.
  const retryable = !latest.goal && !working && ['failed', 'cancelled'].includes(latest.status)

  // Subtasks of the running turn that are executing or under review right now; in a discussion, the models answering.
  const discussing = current?.mode === 'consensus'
  const runningTasks = discussing ? current.consensus?.opinions.filter(o => o.status === 'running').length ?? 0
    : current?.subtasks.filter(s => s.status === 'running' || s.status === 'verifying').length ?? 0
  const followingUp = discussing && !!current.consensus?.opinions.some(o => o.followUps?.some(f => f.status === 'running'))
  const summarizing = discussing && current.status === 'running' && !runningTasks && !followingUp
  const liveLabel = discussing ? (runningTasks ? runningTasks + msg(' 个模型正在作答') : followingUp ? msg('1 个模型正在回答点名追问')
    : summarizing ? msg('主导模型正在汇总') : '')
    : runningTasks ? runningTasks + msg(' 个子任务正在运行') : ''
  function toggleWorkbench() {
    if (panelTab) return closeWorkbench()
    const last = lastPanelTab.current
    if (last && tabs.some(tab => tab.id === last)) return onWorkbenchTab(last)
    // First visit follows the visible work. Reopening keeps the reader's own choice.
    if (liveLabel && current?.id === workbenchJob.id && tabs.some(tab => tab.id === 'tasks')) return onWorkbenchTab('tasks')
    if (sideQuestions.busy) return onWorkbenchTab('btw')
    if (memoryBrief.refreshing || memoryBrief.behind) return onWorkbenchTab('memory')
    if (workbenchJob.mode === 'consensus' && workbenchJob.consensus?.synthesis) return onWorkbenchTab('changes')
    if (!files.length && workbenchJob.status === 'review' && tabs.some(tab => tab.id === 'changes')) return inspectChanges(workbenchJob, 'job')
    onWorkbenchTab('files')
  }
  const workbenchStatus = [liveLabel, sideQuestions.busy ? msg('侧问正在回答') : '',
    memoryBrief.refreshing ? msg('记忆正在提炼') : memoryBrief.behind ? msg('有新的对话尚未提炼') : ''].filter(Boolean).join(msg("；"))

  /** Esc in an empty box stops the running turn; with a draft it does nothing, so a half-typed message is never lost to a stray key. */
  function escape() {
    if (!working || hasContent || stopping || held) return false
    void stop()
    return true
  }

  const stopLabel =queued ? msg('停止当前回复，并取消排队中的 ') + queued + msg(' 条消息') : msg('停止当前回复')
  const pendingMerges = turns.filter(canMerge)
  const unmerged = pendingMerges.at(-1)
  // Closing the note hides it for this turn's changes; a later turn with unmerged changes shows it again.
  const noteKey = 'baton.pendingNote.' + first.id
  const [dismissed, setDismissed] = useState(() => { try { return localStorage.getItem(noteKey) } catch { return null } })
  const hasPendingChanges = !!unmerged && dismissed !== unmerged.id
  function dismissNote() {
    if (!unmerged) return
    setDismissed(unmerged.id)
    try { localStorage.setItem(noteKey, unmerged.id) } catch { /* the note simply returns next time */ }
    input.current?.focus({ preventScroll: true })
  }
  /** An approval card can be far up the transcript: bring the first one into view and onto the keyboard. */
  function showApproval() {
    const card = transcript.current?.querySelector<HTMLElement>('.approval-card')
    if (!card) return
    atEnd.current = false
    card.scrollIntoView?.({ block: 'center', behavior: 'smooth' })
    card.focus({ preventScroll: true })
  }
  /** The merge buttons sit under the turn that made the changes, often far up the transcript. */
  function showPending() {
    const turn = unmerged && document.getElementById('turn-' + unmerged.id)
    const button = turn?.querySelector<HTMLButtonElement>('[data-merge-action]')
    if (!button) return
    atEnd.current = false
    button.scrollIntoView?.({ block: 'center', behavior: 'smooth' })
    button.focus({ preventScroll: true })
  }
  return <div className="chat-with-workbench"><section className="chat-pane" aria-label={msg("对话")}>
    <header className="chat-header">
      <ModeIcon mode={latest.mode}/>
      <h1 title={first.prompt}>{first.title}</h1>
      {!isChatReply(latest) && !(latest.status === 'review' && unmerged === latest) && <span className={'badge status ' + latest.status}>{latest.status==='review' && needsWorkbenchReview(latest) ? msg('待验证') : JOB_STATUS_LABEL[latest.status]}</span>}
      {unmerged && <button type="button" className="badge status review pending-merge"
        title={msg('定位到待合并回合「') + unmerged.title + msg("」")} onClick={showPending}>{msg("待合并")}{pendingMerges.length > 1 && ' · ' + pendingMerges.length + msg(' 轮')}</button>}
      <span className="chat-crumbs" title={first.repoPath}><Icon name="folder" size={13}/>
        <span>{first.repoPath.split(/[\\/]/).filter(Boolean).pop()}</span>{first.baseBranch && <span className="chat-branch">{first.baseBranch}</span>}</span>
      <div className="panel-toggles" role="group" aria-label={msg("右侧工作台")}>
        {!panelTab && tabs.some(tab => tab.id === 'changes') && (workbenchJob.status === 'review' || !!workbenchJob.changedFiles?.length) &&
          <Chip className="panel-shortcut" icon="diff" label={msg("改动")} aria-label={msg("查看当前轮次改动")}
            onClick={() => inspectChanges(workbenchJob, 'job')}/>}
        {!panelTab && files.length > 0 && <Chip className="panel-shortcut" icon="folder" label={msg("文件")} value={String(files.length)}
          aria-label={msg("查看对话文件")} onClick={showConversationFiles}/>}
        <Chip ref={workbenchToggle} className="panel-toggle" icon="panel" label={msg("工作台")}
          tone={liveLabel || sideQuestions.busy || memoryBrief.refreshing ? 'running' : 'default'}
          value={liveLabel || sideQuestions.busy || memoryBrief.refreshing ? msg('进行中') : memoryBrief.behind ? msg('待更新') : undefined}
          aria-expanded={!!panelTab} aria-controls="conversation-workbench"
          aria-label={(panelTab ? msg('收起') : msg('打开')) + msg('工作台') + (workbenchStatus ? msg("，") + workbenchStatus : '')}
          title={workbenchStatus || msg('文件、侧问、仓库现场与记忆简报')} onClick={toggleWorkbench}/>
      </div>
    </header>
    <div className="chat-body">
      <div className="chat-scroll" ref={scroller} onScroll={e => {
        atEnd.current = nearEnd(e.currentTarget)
        setShowLatest(!atEnd.current)
      }}>
        {/* Opening a turn's panel means reading there: stop pinning the view to the newest output. */}
        <div className="chat-transcript" ref={transcript} onClickCapture={e => {
          if ((e.target as Element).closest?.('.turn-controls, .merge-actions, .op-strip, .op-reader-tools')) atEnd.current = false
        }}>
          <CodePreview.Provider value={openPreview}>
            {turns.map(job => <ConversationTurn key={job.id} job={job} models={models} strategies={strategies} conversationBusy={working}
              onProjectSettings={onProjectSettings} onModelSettings={onModelSettings}
              onOpenFile={file => showFile(job, file)} onEdit={sending ? undefined : () => { setMessage(job.prompt); input.current?.focus() }}
              onInspectTask={id => inspectChanges(job, id)} onInspectProjectChanges={inspectChanges}
              onFixMergeCheck={working || sending ? undefined : fixMergeCheck} onShowTasks={() => showTasks(job)}
              onShowChanges={() => inspectChanges(job, 'job')} onShowRecords={() => showRecords(job)}
              approvals={asking.filter(a => a.jobId === job.id)}
              opinionFocus={opinionFocus?.jobId === job.id ? opinionFocus : undefined} onCompare={() => compareOpinions(job)}
              onExecute={() => executeConclusion(job)} onExecuteCustom={text => executeConclusion(job, text)} onStarted={onSent} onRetry={job === latest && retryable ? () => void send(true) : undefined}/>)}
          </CodePreview.Provider>
        </div>
      </div>
      {turns.length > 1 && <QuestionRail turns={turns} scroller={scroller} onJump={onJump}/>}
      {showLatest && <button type="button" className="jump-latest" title={msg("回到最新消息")} aria-label={msg("回到最新消息")}
        onClick={jumpToLatest}><Icon name="send" size={17}/></button>}
      <SelectionQuoteBar containerRef={transcript} scrollRef={scroller} resetKey={conversationKey}
        disableComposerQuote={sending} onQuoteToComposer={quoteToComposer} onQuoteToSideQuestion={quoteToSideQuestion}/>
    </div>
    <div className="chat-footer">
      {error && <p className="error-box" role="alert">{error}</p>}
      {goalJob && <GoalBar job={goalJob} busy={goalBusy || sending} canResume={!working}
        pendingApproval={asking.some(request => request.jobId === goalJob.id)} onAction={action => void controlGoal(action)}/>}
      {showsPlanBar(current) && <PlanBar job={current} models={models} onOpenTasks={() => showTasks(current)}
        onFocusTask={id => focusTask(current, id)}/>}
      <SendDraftsBox conversationId={first.id} drafts={drafts} mode={queueMode} running={!!current}/>
      <ComposerCore repo={latest.repoPath} templates={templates} skills={skills} variant="followup" inputRef={input} value={message} onValueChange={setMessage} readOnly={sending}
        ariaLabel={msg("继续对话")} attachments={attachments} onSubmit={() => void send()} onEscape={escape}
        submitStatus={sendLabel}
        allowBtw conversations={conversations} currentConversationId={conversationKey} references={references}
        repoContextChip={<RepoContextAttachedChip mode={effectiveRepoContext} disabled={sending} onRemove={() => setRepoContextOverride('off')}/>}
        placeholder={manual ? msg('给选定的模型发消息…') : mode === 'consensus' ? (switching ? msg('提出一个问题，多个模型各自作答后汇总结论（不改代码）')
          : msg('继续提问，或描述下一步想做什么…')) : permission === 'plan' ? msg('描述要做的事，先出计划，不改代码…') : msg('继续提问，或描述下一步想做什么…')}
        reasoningEffort={mode === 'consensus' ? undefined : { models: effortModels, value: effortRef, onChange: selectNextModel, disabled: stopping || sending || permissionBusy }}
        permission={{ mode: permission, jobMode: mode, disabled: sending || permissionBusy,
          webSearch: manual ? { ...webSearchState, onChange: setWebSearch } : undefined,
          onChange: next => void choosePermission(next) }}
        strip={<StatusStrip working={working} stopping={stopping} running={!!current} queued={queued} hasDraft={hasContent} queueMode={queueMode}
          elapsed={started ? fmtDuration(now - started) : undefined}
          pendingMerge={hasPendingChanges ? { onShow: showPending, onDismiss: dismissNote,
            continuesChat: unmerged.manualChat && mode === 'manual' && permission !== 'plan' } : undefined}
          approvals={asking.length ? { count: asking.length, onShow: showApproval } : undefined}
          onSideQuestion={() => openBtw()}/>}
        leading={<>
          <ModePicker mode={mode} locked={working} disabled={sending} onChange={pickMode}/>
          {switching ? mode === 'manual'
            ? <ModelPicker models={modelOptions} familiesOnly label={msg("模型")} value={chatModel} onChange={selectNextModel}/>
            : <>
              <ModelPicker models={leaderOptions} familiesOnly={mode === 'auto'} label={mode === 'auto' ? msg('SOUL 队长') : msg('主导')} value={switchLeader}
                onChange={selectNextModel}
                auto={{title:msg('自动'),detail:mode==='auto' ? msg('按派单手册选择可用队长') : msg('按默认设置选择主导')}}/>
            </>
          : latest.mode === 'consensus' ? <DiscussionModels key={first.id} jobId={first.id} models={modelOptions}
            leader={selectedModel} participants={first.conversationParticipants ?? latest.consensus?.opinions.map(o => o.ref) ?? []}
            locked={working || sending}/> :
            <ModelPicker models={modelOptions} labels={models} familiesOnly label={latest.mode === 'manual' ? msg('模型') : latest.dispatchSoul ? msg('SOUL 队长') : msg('主导')} value={pickerValue}
              onChange={selectNextModel}/>}
        </>}
        trailing={<>
          {working && !held && <button type="button" className={'send-turn stop' + (hasContent ? ' small' : '')} aria-label={stopLabel}
            title={stopLabel + msg('（输入框为空时按 Esc）')} disabled={stopping} onClick={() => void stop()}>
            <span className="stop-ring" aria-hidden="true"/><span className="stop-square" aria-hidden="true"/>
          </button>}
          {(!working || hasContent || held) && <button type="submit" className="send-turn" aria-label={msg("发送")}
            title={held ? msg('加入草稿箱，手动模式下不会自动发送（Enter）') : working ? msg('发送，排在当前回复之后（Enter）') : msg('发送（Enter）')}
            disabled={!hasContent || stopping || attachments.disabled || permissionBusy || !switchReady || noDispatch || budgetPaused}>
            <Icon name="send" size={16}/>
          </button>}
        </>}
        notes={[
          budgetNotice,
          web.note(action => void send(false, action)),
          noDispatch && <p key="dispatch-pool" role="status">{msg(NO_DISPATCH_MODELS)} {onModelSettings && <button type="button" className="link" onClick={onModelSettings}>{msg("打开模型设置")}</button>}</p>,
          switching && <p key="switch">{msg("从这条消息起改用「")}{MODE_META[mode].label}{msg("」，之前的回合不变。")}</p>,
          permissionHint && <PermissionHint key="permission" mode={permission}/>,
          savedNote && <p key="saved">{savedNote}</p>,
          justEffort && <p key="effort-next">{msg("下一条消息起，推理强度：")}{effortLabel(originalEffort?.effort)} → {effortLabel(replacementEffort?.effort)}{msg("。")}</p>,
          reselecting && modelChoice && !justEffort && <p key="reselect">{msg("原选择")} {originalModel ? [originalModel.connection, originalModel.modelId, originalModel.effort].filter(Boolean).join(' · ') :
            (first.conversationModel ?? latest.manual ?? latest.leader)?.model ?? msg('未知')} → {modelChoice.agent} · {replacement?.label ?? modelChoice.model}{msg("。 发送追问时确认更换，适用于本次及后续追问")}{(!manual || turns.some(t => t.planProposal)) && msg('，以及之后从本对话点击「按计划执行」的回合')}{msg("。")}</p>,
          ((reselecting && latest.mode === 'manual') || (switching && manual)) && (switching ? chatModel && modelOptions?.[chatModel.agent]
            ?.find(m => m.id === chatModel.model)?.reasoning : replacement?.reasoning) && <label key="effort" className="composer-note-check"><input type="checkbox"
            checked={allowEffortFallback} onChange={e=>setAllowEffortFallback(e.target.checked)}/><span>{msg("允许在同一模型当前已勾选的推理档内调整")}</span></label>
        ]}>
        {switching && mode === 'consensus' && <div className="model-controls">
          <ParticipantPicker models={modelOptions} value={participants} onChange={setSwitchParticipants}/>
        </div>}
      </ComposerCore>
    </div>
  </section>
    {panelTab && <Workbench key={workbenchJob.id} job={workbenchJob} turns={turns} models={models} strategies={strategies} tab={panelTab}
      files={files} fileView={fileView} onFileView={setFileView}
      linkedFile={linkedFile?.jobId === workbenchJob.id ? linkedFile : undefined}
      previewSnippet={previewSnippet} onClearPreview={() => setPreviewSnippet(undefined)}
      value={scopeValue} onScope={value => setScopeChoice({ jobId: workbenchJob.id, value })} onJump={onJump}
      onTab={next => { if (next !== 'files') setPreviewSnippet(undefined); onWorkbenchTab(next) }}
      onInspectTask={id => inspectChanges(workbenchJob, id)} onClose={closeWorkbench}
      conversationBusy={working} onExecute={() => executeConclusion(workbenchJob)} onLocateOpinion={id => locateOpinion(workbenchJob, id)}
      compareRequest={compareRequest?.jobId === workbenchJob.id ? compareRequest.nonce : undefined} onCompareHandled={() => setCompareRequest(undefined)}
      focusTask={taskFocus?.jobId === workbenchJob.id ? taskFocus : undefined} onFocusHandled={() => setTaskFocus(undefined)}
      sideQuestions={sideQuestions} memoryBrief={memoryBrief}
      repoContext={{ repoPath: latest.repoPath, conversationId: conversationKey, mode: effectiveRepoContext,
        onModeChange: setRepoContextOverride, attachDisabledReason: repoContextDisabledReason }}
    />}
  </div>
}
