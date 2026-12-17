import { msg } from '../../shared/locale'
import { useEffect, useRef, useState } from 'react'
import type { JobInfo, QueueMode } from '../../shared/types'
import { Icon } from './icons'
import { cleanError } from './ui'

const MODE_HINT: Record<QueueMode, string> = {
  get auto() { return msg('自动：当前回合结束后，按顺序依次发送') },
  get manual() { return msg('手动：暂存在这里，不会自动发送；点某一条的「立即发送」才发') }
}

/**
 * Messages waiting to be sent in this conversation, above the follow-up box. Each one can be sent now, edited,
 * removed or moved; the whole queue can run on its own (自动) or wait for the user (手动), or be cleared.
 * Everything acts through the main process; the list redraws from the turns it pushes back.
 */
export default function SendDraftsBox({ conversationId, drafts, mode, running }: {
  /** The conversation's first turn: queue mode and order are kept per conversation. */
  conversationId: string
  /** The queued turns, in the order they will be sent. */
  drafts: JobInfo[]
  mode: QueueMode
  /** A turn is running now, so 立即发送 stops it first. */
  running: boolean
}) {
  const [collapsed, setCollapsed] = useState(false)
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null)
  const [confirmClear, setConfirmClear] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [drag, setDrag] = useState<{ id: string; over: number } | null>(null)
  const list = useRef<HTMLOListElement>(null)
  const editor = useRef<HTMLTextAreaElement>(null)
  const mounted = useRef(true)
  useEffect(() => () => { mounted.current = false }, [])
  useEffect(() => { if (editing) editor.current?.focus() }, [editing?.id])
  // A draft that left the queue (sent, removed) can no longer be edited.
  useEffect(() => {
    if (editing && !drafts.some(d => d.id === editing.id)) setEditing(null)
    if (!drafts.length) setConfirmClear(false)
  }, [drafts, editing])

  async function act(work: () => Promise<unknown>) {
    if (busy) return
    setBusy(true)
    setError('')
    try { await work() }
    catch (err) { if (mounted.current) setError(cleanError(err)) }
    finally { if (mounted.current) setBusy(false) }
  }
  const ids = drafts.map(d => d.id)
  function reorder(next: string[]) {
    if (next.join('\n') === ids.join('\n')) return
    void act(() => window.baton.reorderQueuedJobs(conversationId, next))
  }
  function move(from: number, to: number, refocus = false) {
    if (to < 0 || to >= ids.length || from === to) return
    const next = [...ids]
    const [id] = next.splice(from, 1)
    next.splice(to, 0, id)
    reorder(next)
    // Keep the keyboard on the moved draft once the new order arrives.
    if (refocus) requestAnimationFrame(() => list.current?.querySelector<HTMLElement>('[data-draft="' + CSS.escape(id) + '"]')?.focus())
  }
  async function saveEdit() {
    if (!editing) return
    const { id, text } = editing
    await act(async () => {
      await window.baton.updateQueuedJob(id, text)
      if (mounted.current) setEditing(null)
    })
  }
  function clearAll() {
    void act(async () => {
      // Newest first, so none of them is next in line while the others are being removed.
      for (const id of [...ids].reverse()) await window.baton.cancel(id)
      if (mounted.current) setConfirmClear(false)
    })
  }

  if (!drafts.length) return null
  const sendTitle = running ? msg('立即发送：停止正在运行的回合，改为先发这一条') : msg('立即发送这一条')
  return <section className={'send-drafts' + (collapsed ? ' collapsed' : '')} aria-label={msg("待发送草稿箱")}>
    <header className="drafts-head">
      <button type="button" className="drafts-toggle" aria-expanded={!collapsed} onClick={() => setCollapsed(c => !c)}
        title={collapsed ? msg('展开草稿箱') : msg('收起草稿箱')}>
        <Icon name="chevron" size={13} className="drafts-fold"/>
        <Icon name="clock" size={14}/>
        <span className="drafts-title">{msg("待发送草稿箱（")}{drafts.length}{msg("）")}</span>
        {collapsed && <span className="drafts-peek">{drafts[0].prompt || drafts[0].title}</span>}
      </button>
      {!collapsed && <div className="drafts-controls">
        <div className="drafts-mode" role="radiogroup" aria-label={msg("排队发送方式")}>
          {(['auto', 'manual'] as const).map(m => <button key={m} type="button" role="radio" aria-checked={mode === m}
            className={mode === m ? 'on' : undefined} title={MODE_HINT[m]} disabled={busy}
            onClick={() => { if (mode !== m) void act(() => window.baton.setQueueMode(conversationId, m)) }}>
            {m === 'auto' ? msg('自动') : msg('手动')}
          </button>)}
        </div>
        {confirmClear
          ? <span className="drafts-confirm" role="group" aria-label={msg("确认清空")}>
              <span>{msg("清空全部")} {drafts.length} {msg("条？")}</span>
              <button type="button" className="danger" disabled={busy} onClick={clearAll}>{msg("确认清空")}</button>
              <button type="button" disabled={busy} onClick={() => setConfirmClear(false)}>{msg("取消")}</button>
            </span>
          : <button type="button" className="drafts-clear" disabled={busy} onClick={() => setConfirmClear(true)}
              title={msg("删除全部待发送的消息")}>{msg("清空全部")}</button>}
      </div>}
    </header>
    {!collapsed && <>
      <p className="drafts-hint">{MODE_HINT[mode]}</p>
      <ol className="drafts-list" ref={list}>
        {drafts.map((d, i) => {
          const files = d.attachments?.length ?? 0
          const isEditing = editing?.id === d.id
          const over = drag && drag.id !== d.id && drag.over === i
          return <li key={d.id} className={'draft' + (drag?.id === d.id ? ' dragging' : '') + (over ? ' drop-target' : '')}
            data-draft={d.id} tabIndex={-1} draggable={!isEditing && !busy}
            onDragStart={e => { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', d.id); setDrag({ id: d.id, over: i }) }}
            onDragOver={e => { if (!drag) return; e.preventDefault(); e.dataTransfer.dropEffect = 'move'; if (drag.over !== i) setDrag({ ...drag, over: i }) }}
            onDrop={e => { e.preventDefault(); if (drag) move(ids.indexOf(drag.id), i); setDrag(null) }}
            onDragEnd={() => setDrag(null)}
            onKeyDown={e => {
              // Alt+↑/↓ moves the focused draft, like reordering lines in an editor.
              if (!e.altKey || isEditing || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return
              e.preventDefault()
              move(i, i + (e.key === 'ArrowUp' ? -1 : 1), true)
            }}>
            <span className="draft-grip" aria-hidden="true" title={msg("拖动调整顺序")}>⋮⋮</span>
            <span className="draft-n" aria-label={msg('第 {0} 条', i + 1)}>{i + 1}</span>
            {isEditing ? <div className="draft-edit">
              <textarea ref={editor} aria-label={msg('编辑第 ') + (i + 1) + msg(' 条')} value={editing.text} rows={3} disabled={busy}
                onChange={e => setEditing({ id: d.id, text: e.target.value })}
                onKeyDown={e => {
                  if (e.nativeEvent.isComposing) return
                  if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setEditing(null) }
                  else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void saveEdit() }
                }}/>
              <div className="draft-edit-actions">
                <small>{msg("Ctrl+Enter 保存 · Esc 取消")}</small>
                <button type="button" onClick={() => setEditing(null)} disabled={busy}>{msg("取消")}</button>
                <button type="button" className="primary" onClick={() => void saveEdit()}
                  disabled={busy || (!editing.text.trim() && !files)}>{msg("保存")}</button>
              </div>
            </div> : <p className="draft-text" title={d.prompt}>{d.prompt || <i>{msg("（只有附件）")}</i>}</p>}
            {files > 0 && !isEditing && <span className="draft-files" title={d.attachments!.map(a => a.name).join('\n')}>
              <Icon name="paperclip" size={12}/>{files}</span>}
            {!isEditing && <span className="draft-actions">
              <button type="button" className="draft-move up" aria-label={msg('上移第 ') + (i + 1) + msg(' 条')} title={msg("上移（Alt+↑）")}
                disabled={busy || i === 0} onClick={() => move(i, i - 1, true)}><Icon name="chevron" size={12}/></button>
              <button type="button" className="draft-move down" aria-label={msg('下移第 ') + (i + 1) + msg(' 条')} title={msg("下移（Alt+↓）")}
                disabled={busy || i === drafts.length - 1} onClick={() => move(i, i + 1, true)}><Icon name="chevron" size={12}/></button>
              <button type="button" aria-label={msg('立即发送第 ') + (i + 1) + msg(' 条')} title={sendTitle} disabled={busy}
                onClick={() => void act(() => window.baton.sendQueuedNow(d.id))}><Icon name="send" size={14}/></button>
              <button type="button" aria-label={msg('编辑第 ') + (i + 1) + msg(' 条')} title={msg("编辑这一条")} disabled={busy}
                onClick={() => setEditing({ id: d.id, text: d.prompt })}><Icon name="edit" size={14}/></button>
              <button type="button" className="danger" aria-label={msg('删除第 ') + (i + 1) + msg(' 条')} title={msg("删除这一条")} disabled={busy}
                onClick={() => void act(() => window.baton.cancel(d.id))}><Icon name="trash" size={14}/></button>
            </span>}
          </li>
        })}
      </ol>
      {error && <p className="drafts-error" role="alert">{error}</p>}
    </>}
  </section>
}
