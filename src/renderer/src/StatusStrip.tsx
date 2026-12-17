import { msg } from '../../shared/locale'
import type { QueueMode } from '../../shared/types'
import { Icon } from './icons'
import Kbd from './ui/Kbd'

/**
 * The line on top of the follow-up box: what the conversation is doing now and what waits on the user.
 * It replaces the run note that used to share the button row and the pending-merge note above the box.
 * Nothing is drawn when there is nothing to say.
 */
export default function StatusStrip({ working, stopping, running, elapsed, queued, hasDraft, queueMode = 'auto', pendingMerge, approvals, onSideQuestion }: {
  working: boolean
  stopping: boolean
  /** A turn is running rather than only waiting in the queue. */
  running: boolean
  /** How long the running turn has taken, e.g. 「1 分 05 秒」. */
  elapsed?: string
  /** Messages waiting behind the running turn. */
  queued: number
  /** The box holds text or files, so sending now joins the queue and Esc does not stop. */
  hasDraft: boolean
  /** 手动: queued messages wait in the drafts box until the user sends one; nothing runs on its own. */
  queueMode?: QueueMode
  pendingMerge?: { continuesChat?: boolean; onShow: () => void; onDismiss: () => void }
  /** Approval requests waiting in this conversation's turns. */
  approvals?: { count: number; onShow: () => void }
  /** Opens the `/btw` side question. Offered only while a turn runs, since that is when asking in the box would queue. */
  onSideQuestion?: () => void
}) {
  if (!working && !stopping && !pendingMerge && !approvals) return null
  // Held drafts with nothing running: the conversation is idle, so there is nothing to stop with Esc.
  const held = queueMode === 'manual' && working && !running && !stopping
  return <div className="status-strip" aria-label={msg("对话状态")}>
    {stopping ? <span className="run-note" role="status"><i className="run-dot"/>{msg("正在停止…")}</span>
      : held ? <span className="queue-note" role="status"><Icon name="clock" size={13}/>{queued} {msg("条消息暂存在草稿箱，点「立即发送」开始")}</span>
      : working && hasDraft ? <span className="queue-note" role="status"><Icon name="clock" size={13}/>{msg("正在处理中，发送后排队，轮到这条消息时开始")}</span>
      : working ? <span className="run-note" role="status"><i className="run-dot"/>{running ? msg('正在运行') : msg('排队中')}
          {elapsed && ' · ' + elapsed}{queued > 0 && running && (queueMode === 'manual' ? ' · ' + queued + msg(' 条暂存，不会自动发送') : msg(' · 还有 ') + queued + msg(' 条排队'))}</span>
      : null}
    {approvals && <button type="button" className="strip-approvals" onClick={approvals.onShow}
      title={msg("跳到等待授权的请求。卡片获得焦点后可按 Enter 允许一次、A 本轮同类允许、Esc 拒绝")}>
      <Icon name="shield" size={13}/>{approvals.count} {msg("项待授权")}<span aria-hidden="true">{msg("· 查看")}</span></button>}
    {working && !stopping && !hasDraft && !held && <span className="strip-hint"><Kbd keys="Esc"/>{msg("停止")}</span>}
    {onSideQuestion && running && !stopping && <button type="button" className="strip-btw" onClick={onSideQuestion}
      title={msg("临时侧问：只读、不打断当前任务，也不记入主对话（也可输入 /btw 问题）")}>
      <Icon name="chat" size={12}/>{msg("顺便问一句")}</button>}
    {pendingMerge && <p className="followup-note">
      <Icon name="info" size={14}/><span>{pendingMerge.continuesChat ? msg('继续聊天会在本会话的待合并代码上修改。满意后可以一次合并累计改动。')
        : msg('对话中有待合并改动。追问会参考改动内容，新任务从项目已提交的版本开始。')}</span>
      <button type="button" className="followup-note-action" onClick={pendingMerge.onShow}>{msg("去合并")}</button>
      <button type="button" className="followup-note-close" aria-label={msg("关闭提示")} title={msg("关闭提示。之后有新的待合并改动时会再出现")}
        onClick={pendingMerge.onDismiss}><Icon name="close" size={13}/></button>
    </p>}
  </div>
}
