import { msg } from '../../shared/locale'
import type { ApprovalRequest, JobInfo, MergeFailure, Strategy } from '../../shared/types'
import ApprovalBanner from './ApprovalBanner'
import ConsensusView, { type OpinionFocus } from './ConsensusView'
import JobView from './JobView'
import ManualChatReply, { isChatReply } from './ManualChatReply'
import { connectionLabel, modelName, type Models } from './ui'
import { AgentAvatar, Icon, MODE_META } from './icons'
import { TurnClock } from './activity'
import { SentAttachments } from './ChatAttachments'
import { MediaProvider } from './MediaImage'
import { CopyButton, RepoFileLinks } from './Markdown'
import type { ProjectFileLink } from '../../shared/projectFileLink'
import TurnOutputs from './TurnOutputs'
import { turnPermissionLabel } from './PermissionModePicker'
import './conversation-turn.css'

export default function ConversationTurn({ job, models, strategies, conversationBusy, onExecute, onExecuteCustom, onStarted, onRetry, onInspectTask, onInspectProjectChanges, onFixMergeCheck, onShowTasks,
  onShowChanges, onShowRecords, onModelSettings, onProjectSettings, opinionFocus, onCompare, onOpenFile, onEdit, approvals = [] }: {
  job: JobInfo; models: Models | null; strategies: Strategy[]; conversationBusy: boolean; onExecute: () => void; onRetry?: () => void
  /** Discussion only: dispatch an edited version of the conclusion. */
  onExecuteCustom?: (prompt: string) => void
  onInspectTask: (id: string) => void; onInspectProjectChanges: (job: JobInfo) => void; onFixMergeCheck?: (job: JobInfo, failure?: MergeFailure) => void; onShowTasks?: () => void
  /** Open this turn on the panel's 改动 or 记录 page. */
  onShowChanges?: () => void; onShowRecords?: () => void
  onModelSettings?: () => void; onProjectSettings?: () => void
  /** Approval requests raised by this turn, answered right here. */
  approvals?: ApprovalRequest[]
  /** Discussion only: open this participant's answer, or compare all answers in the workbench. */
  opinionFocus?: OpinionFocus; onCompare?: () => void
  onStarted?: (job: JobInfo) => void
  onOpenFile?: (file: ProjectFileLink) => void; onEdit?: () => void
}) {
  const ref = job.mode === 'manual' ? job.manual : job.planRef ?? job.leader
  const chat = job.manualChat || isChatReply(job)
  const asks = <ApprovalBanner requests={approvals} turns={[job]} models={models}/>
  return <article id={'turn-' + job.id} data-turn-id={job.id} className="conversation-turn" aria-label={job.title} tabIndex={-1}>
    <div className="turn-question-wrap">
      <div className="turn-question">
        {job.consensus?.continuation && <b>{msg("继续讨论第")} {job.consensus.continuation.sourceRound} {msg("轮")}</b>}
        {job.prompt && <div>{job.prompt}</div>}
        {!!job.attachments?.length && <SentAttachments jobId={job.id} attachments={job.attachments}/>}
      </div>
      {job.mode === 'manual' && job.prompt && <div className="chat-actions question-actions">
        <CopyButton source={job.prompt} label={msg("复制提问")}/>
        {onEdit && <button type="button" onClick={onEdit}>{msg("编辑重发")}</button>}
      </div>}
    </div>
    <div className="turn-body">
      <span className={'turn-avatar ' + job.mode} aria-hidden="true">{chat && ref
        ? <AgentAvatar agent={ref.agent} models={models} snapshot={job.connectionSnapshot} size={18}/>
        : <Icon name={MODE_META[job.mode].icon} size={16}/>}</span>
      <MediaProvider job={job}><div className="turn-response">
        <div className="turn-head">
          {chat && ref ? <>
            <b>{connectionLabel(models, ref.agent, job.connectionSnapshot)} {modelName(models, ref, job.connectionSnapshot)}</b>
            {job.webSearch && job.webSearch !== 'off' && <span className="turn-meta-badge web-search"
              title={job.webSearch === 'cached' ? msg('本轮已开启索引搜索（查服务商缓存索引）') : msg('本轮已开启实时联网搜索')}>
              <Icon name="globe" size={11}/>{job.webSearch === 'cached' ? msg('索引搜索') : msg('已联网')}
            </span>}
            {job.repoContext && job.repoContext !== 'off' && <span className="turn-meta-badge repo-context"
              title={job.repoContext === 'remote' ? msg('本轮已附带本地与远端仓库现场摘要') : msg('本轮已附带本地仓库现场摘要')}>
              <Icon name="merge" size={11}/>{job.repoContext === 'remote' ? msg('仓库现场 · 含远端') : msg('仓库现场')}
            </span>}
          </> : <>
            <b>{MODE_META[job.mode].label}</b>
            {ref && <>· <AgentAvatar agent={ref.agent} models={models} snapshot={job.connectionSnapshot} size={15}/>
              {connectionLabel(models, ref.agent, job.connectionSnapshot)} {modelName(models, ref, job.connectionSnapshot)}
              {job.mode !== 'manual' && msg('（主导）')}</>}
            <span className="turn-permission">{msg("权限 ·")} {turnPermissionLabel(job)}</span>
            {job.mode !== 'consensus' && job.repoContext && job.repoContext !== 'off' && <span className="turn-meta-badge repo-context"
              title={job.repoContext === 'remote' ? msg('本轮已附带本地与远端仓库现场摘要') : msg('本轮已附带本地仓库现场摘要')}>
              <Icon name="merge" size={11}/>{job.repoContext === 'remote' ? msg('仓库现场 · 含远端') : msg('仓库现场')}
            </span>}
          </>}
          <TurnClock job={job}/>
        </div>
        <RepoFileLinks.Provider value={chat || job.manualChat ? onOpenFile : undefined}>
        {chat ? <ManualChatReply job={job} onRetry={onRetry} onChanges={onShowChanges} onInspectProjectChanges={onInspectProjectChanges}
          onFixMergeCheck={onFixMergeCheck} busy={conversationBusy} approvals={asks}/> : job.mode === 'consensus'
          ? <ConsensusView job={job} models={models} conversationBusy={conversationBusy} onExecute={onExecute} onExecuteCustom={onExecuteCustom} onRetry={onRetry}
            onStarted={onStarted} focus={opinionFocus} onCompare={onCompare} onShowRecords={onShowRecords} approvals={asks}/>
          : <JobView job={job} conversationBusy={conversationBusy} models={models} strategies={strategies} onRetry={onRetry} onPlanStarted={onStarted}
            onProjectSettings={onProjectSettings} onModelSettings={onModelSettings}
            onInspectTask={onInspectTask} onInspectProjectChanges={onInspectProjectChanges} onFixMergeCheck={onFixMergeCheck} onShowTasks={onShowTasks}
            onShowChanges={onShowChanges} onShowRecords={onShowRecords} approvals={asks}/>}
        </RepoFileLinks.Provider>
        <TurnOutputs job={job}/>
      </div></MediaProvider>
    </div>
  </article>
}
