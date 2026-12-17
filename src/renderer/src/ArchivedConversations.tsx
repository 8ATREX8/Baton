import { msg } from '../../shared/locale'
import { useRef, useState } from 'react'
import type { HistoryRow } from '../../shared/jobSync'
import { projectName } from './projects'
import { cleanError } from './ui'

export default function ArchivedConversations({ conversations }: { conversations: HistoryRow[][] }) {
  const restoring = useRef(new Set<string>())
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set())
  const [error, setError] = useState('')

  async function restore(row: HistoryRow) {
    const id = row.conversationId ?? row.id
    if (restoring.current.has(id)) return
    restoring.current.add(id)
    setPending(new Set(restoring.current))
    setError('')
    try {
      await window.baton.setConversationArchived(id, false)
    } catch (err) { setError(msg('恢复失败：') + cleanError(err)) }
    finally {
      restoring.current.delete(id)
      setPending(new Set(restoring.current))
    }
  }

  return <>
    {error && <div className="error-box" role="alert">{error}</div>}
    {!conversations.length ? <p className="muted" role="status">{msg("暂无已存档对话。")}</p> :
      <ul className="archive-list">
        {conversations.map(turns => {
          const row = turns.find(turn => !turn.conversationId) ?? turns[0]
          const id = row.conversationId ?? row.id
          return <li className="settings-card archive-row" key={id}>
            <div className="archive-row-label">
              <strong>{row.title}</strong>
              <div className="muted small-text" title={row.repoPath}>{projectName(row.repoPath) || msg('无项目')}</div>
            </div>
            <button className="btn" disabled={pending.has(id)} aria-label={msg('恢复：') + row.title}
              onClick={() => void restore(row)}>{pending.has(id) ? msg('正在恢复…') : msg('恢复')}</button>
          </li>
        })}
      </ul>}
  </>
}
