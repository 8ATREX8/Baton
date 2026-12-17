import { msg } from '../../shared/locale'
import type { JobInfo } from '../../shared/types'
import { partialDeliveryCandidates } from '../../shared/jobs'
import { Icon } from './icons'
import { useMerge } from './useMerge'

/**
 * The merge control at the top of the panel's 改动 page, next to the changes it publishes. It shares one merge
 * state with the button under the turn, so a merge started from either place shows in both and cannot run twice.
 * The turn keeps the full explanation of a blocked merge; the bar gives its one-line reason.
 */
/** Blocks the project folder causes, which the 改动 page's Git panel helps clear. */
const REPO_BLOCKS = new Set(['staged-changes', 'path-overlap', 'wrong-branch', 'git-in-progress'])

export default function MergeBar({ job: saved, onHandleRepo }: {
  job: JobInfo
  /** Switch the page to the project folder, where its Git panel opens; offered while the project blocks the merge. */
  onHandleRepo?: () => void
}) {
  const merging = useMerge(saved)
  const { job } = merging
  if (job.mode === 'consensus') return null
  if (job.status === 'merged') return <section className="merge-bar done" aria-label={msg("合并")}>
    <Icon name="check" size={14}/><p>{msg("已合并到")} {job.baseBranch}{job.changedFiles?.length ? msg('，合入 ') + job.changedFiles.length + msg(' 个文件') : ''}{msg("。")}</p>
  </section>
  if (!merging.eligible) return null
  const parts = merging.partial ? partialDeliveryCandidates(job) : []
  const checkKind = merging.check?.mode === 'related' ? msg('相关检查') : msg('全量检查')
  const note = merging.checking ? msg("{0}通过后才会写入 {1}，失败或超时时目标分支保持原状。", checkKind, job.baseBranch)
    : merging.blocked ? merging.blocked.summary
    : merging.retryFinal ? merging.check?.detail?.split('\n')[0] ?? ''
    : merging.partial ? msg('整批暂不可合并，可先合并已独立验收的部分：') + parts.map(t => t.title).join(msg("、")) + msg("。")
    : msg('改动已就绪，确认后合并到 ') + job.baseBranch + msg("。")
  const warn = !!merging.blocked || merging.retryFinal || merging.partial
  return <section className={'merge-bar' + (warn ? ' attention' : '')} aria-label={msg("合并")} title={msg('三方预演合并')}>
    <button type="button" data-merge-bar className={merging.partial ? 'turn-action' : 'turn-primary'} disabled={merging.pending || merging.checking}
      title={merging.title} onClick={() => void merging.merge()}><Icon name="merge" size={14}/>{merging.label}</button>
    <p>{note}</p>
    {onHandleRepo && merging.blocked?.blockers.some(group => REPO_BLOCKS.has(group.reason)) && <button type="button" className="turn-action"
      title={msg("切到项目工作目录，在主仓库面板里暂存、取消暂存或储藏，然后重试合并")} onClick={onHandleRepo}><Icon name="folder" size={14}/>{msg("处理主仓库")}</button>}
    {merging.error && <p role="alert" className="turn-failure">{merging.error}</p>}
  </section>
}
