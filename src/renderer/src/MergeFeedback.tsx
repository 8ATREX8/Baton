import { msg } from '../../shared/locale'
import type { ReactNode } from 'react'
import { stripAnsi } from '../../shared/checkDiagnostics'
import type { LocalFileState, MergeBlockReason, MergeBlockerGroup, MergeFailure, MergeOutcome } from '../../shared/types'

const reasons: Record<MergeBlockReason, string> = {
  get 'wrong-branch'() { return msg('当前分支与目标分支不符') },
  get 'git-in-progress'() { return msg('仓库有未完成的 Git 操作') },
  get 'staged-changes'() { return msg('暂存区有改动') },
  get 'path-overlap'() { return msg('本地文件与本轮改动重叠') },
  get 'merge-conflict'() { return msg('分支之间存在合并冲突') },
  get 'git-unsupported'() { return msg('Git 版本不支持安全预检') },
  get 'check-failed'() { return msg('合并前检查未通过') },
  get 'merge-error'() { return msg('合并过程出错') }
}
const localStates: Record<LocalFileState['status'], string> = {
  get modified() { return msg('修改') }, get deleted() { return msg('本地删除') }, get 'type-changed'() { return msg('类型变化') }, get renamed() { return msg('重命名') }, get copied() { return msg('复制') },
  get added() { return msg('新增') }, get untracked() { return msg('未跟踪') }, get ignored() { return msg('被忽略') }, get unmerged() { return msg('冲突未解决') }, get tracked() { return msg('已跟踪') }
}
const actions = { get A() { return msg('新增') }, get M() { return msg('修改') }, get D() { return msg('删除') }, get R() { return msg('重命名') }, get T() { return msg('类型变化') } }

function FileGroup({ group }: { group: MergeBlockerGroup }) {
  function rows(items: MergeBlockerGroup['items']) {
    return <ul>{items.map((item, i) => {
      const local = item.local
      return <li key={i}><code>{item.path}</code>
        {item.relatedPath && item.relatedPath !== item.path && <> {msg("· 关联路径")} <code>{item.relatedPath}</code></>}
        {local && <> · {local.staged ? msg('已暂存') : local.status === 'modified' ? msg('未暂存') : ''}{localStates[local.status]}
          {local.path !== item.path && local.path !== item.relatedPath && <> <code>{local.path}</code></>}
          {local.originalPath && <>{msg("（原路径")} <code>{local.originalPath}</code>{msg("）")}</>}</>}
        {item.action && <> {msg("· 本轮")} {item.action}{msg("（")}{actions[item.action]}{msg("）")}</>}
      </li>
    })}</ul>
  }
  return <section className="merge-file-group"><h4>{reasons[group.reason]}</h4>
    {group.items.length > 0 && rows(group.items.slice(0, 8))}
    {group.items.length > 8 && <details><summary>{msg("其余")} {group.items.length - 8} {msg("项")}</summary>{rows(group.items.slice(8))}</details>}
    {group.detail && <p className="merge-group-detail">{stripAnsi(group.detail)}</p>}
    <p>{group.guidance}</p>
  </section>
}

export function MergeBlocked({ result, children }: { result: MergeFailure; children: ReactNode }) {
  const rawDetail = result.rawDetail ? stripAnsi(result.rawDetail) : undefined
  return <section className="merge-feedback blocked" aria-label={msg("合并受阻")}>
    <h3 role="alert">{result.untouched ? msg('未合并到 ') + result.baseBranch + msg('（主仓库文件未被修改）')
      : msg('合并到 ') + result.baseBranch + msg(' 的结果待核对，请检查主仓库状态')}</h3>
    <p>{stripAnsi(result.summary)}</p>
    {result.blockers.some(group => group.reason === 'wrong-branch') &&
      <p>{msg("当前分支为")} {result.currentBranch || msg('分离 HEAD')}{msg("，目标分支为")} {result.baseBranch}{msg("。")}</p>}
    {result.blockers.map(group => <FileGroup key={group.reason} group={group}/>)}
    {!!result.preservedFiles.length && <p>{result.untouched
      ? msg('另有 ') + result.preservedFiles.length + msg(' 个无关本地改动未受影响，无需处理。')
      : msg('另有 ') + result.preservedFiles.length + msg(' 个本地改动位于本轮涉及的路径之外。')}</p>}
    <div className="merge-actions">{children}</div>
    {rawDetail && <details><summary>{msg("原始诊断")}</summary><pre>{rawDetail}</pre></details>}
  </section>
}

export function MergeSuccess({ branch, count, outcome }: { branch: string; count?: number; outcome?: MergeOutcome }) {
  return <section className="merge-feedback success" aria-label={msg("合并结果")}>
    <h3 role="status">{msg("已合并到")} {branch}{count != null && msg('，合入 ') + count + msg(' 个文件')}{msg("。")}</h3>
    {!!outcome?.preservedFiles.length && <><p>{msg("以下无关本地改动保持原样")}</p>
      <ul>{outcome.preservedFiles.map(file => <li key={file.path}><code>{file.path}</code></li>)}</ul></>}
    {outcome?.cleanupWarning && <p className="merge-cleanup-note">{msg("清理提示 ·")} {outcome.cleanupWarning}</p>}
  </section>
}
