import { msg } from '../../shared/locale'
import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react'
import type { ConversationMemory, ConversationMemoryPatch } from '../../shared/types'
import { Icon } from './icons'
import { cleanError } from './ui'
import './memory.css'

const SOURCE_LABEL: Record<ConversationMemory['source'], string> = { get auto() { return msg('自动派生') }, get ai() { return msg('AI 提炼') }, get user() { return msg('已手工编辑') } }

type ListField = 'decisions' | 'constraints' | 'openQuestions' | 'keyFiles'
const LISTS: { field: ListField; title: string; empty: string }[] = [
  { field: 'decisions', get title() { return msg('已定决策') }, get empty() { return msg('还没有确定的决策。') } },
  { field: 'constraints', get title() { return msg('约束与红线') }, get empty() { return msg('还没有记下约束。') } },
  { field: 'openQuestions', get title() { return msg('待定问题与下一步') }, get empty() { return msg('没有待定问题。') } },
  { field: 'keyFiles', get title() { return msg('关键文件') }, get empty() { return msg('还没有涉及的文件。') } }
]
type Draft = { goal: string } & Record<ListField, string>
const lines = (text: string) => text.split('\n').map(line => line.trim()).filter(Boolean)

/** Conversation-owned state keeps edits and AI refreshes alive across workbench pages, rounds and closing. */
export function useConversationMemory(conversationId: string, revision?: string) {
  const supported = typeof window !== 'undefined' && typeof window.baton?.getConversationMemory === 'function'
  const [memory, setMemory] = useState<ConversationMemory>()
  const [loadError, setLoadError] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [note, setNote] = useState('')
  const live = useRef(true)
  useEffect(() => { live.current = true; return () => { live.current = false } }, [])

  const load = useCallback(async () => {
    if (!supported) return
    try {
      const next = await window.baton.getConversationMemory(conversationId)
      if (live.current) { setMemory(next); setLoadError('') }
    } catch (err) {
      if (live.current) setLoadError(cleanError(err))
    }
  }, [conversationId, supported])
  // A new turn changes what the brief covers.
  useEffect(() => { void load() }, [load, revision])

  async function save(patch: ConversationMemoryPatch) {
    if (busy) return false
    setBusy(true)
    setError('')
    try {
      const next = await window.baton.updateConversationMemory(conversationId, patch)
      if (live.current) setMemory(next)
      return true
    } catch (err) {
      if (live.current) setError(cleanError(err))
      return false
    } finally {
      if (live.current) setBusy(false)
    }
  }
  /** The leader distills the brief from the whole conversation; the panel and the composer stay usable meanwhile. */
  async function refresh() {
    if (refreshing) return
    setRefreshing(true)
    setError('')
    try {
      const next = await window.baton.refreshConversationMemory(conversationId)
      if (live.current) { setMemory(next); setDraft(null) }
    } catch (err) {
      if (live.current) setError(cleanError(err))
    } finally {
      if (live.current) setRefreshing(false)
    }
  }
  async function addNote() {
    const text = note.trim()
    if (!text || !memory) return
    if (await save({ pinnedNotes: [...memory.pinnedNotes, text] })) setNote('')
  }
  function edit() {
    if (!memory) return
    setDraft({ goal: memory.goal, ...Object.fromEntries(LISTS.map(l => [l.field, memory[l.field].join('\n')])) as Record<ListField, string> })
  }
  async function saveDraft() {
    if (!draft) return
    if (await save({ goal: draft.goal.trim(), ...Object.fromEntries(LISTS.map(l => [l.field, lines(draft[l.field])])) })) setDraft(null)
  }
  async function reset() {
    if (!confirm(msg('重置为自动派生？手工编辑和 AI 提炼的内容会被替换，固定约束保留。'))) return
    if (await save({ resetToAuto: true })) setDraft(null)
  }
  const keys = (e: KeyboardEvent) => {
    if (e.key !== 'Escape' || e.nativeEvent.isComposing || !draft) return
    e.preventDefault()
    e.stopPropagation()
    setDraft(null)
  }

  const pinned = memory?.pinnedNotes.length ?? 0
  const total = memory?.totalTurns ?? memory?.coveredTurns ?? 0
  const behind = !!memory && total > memory.coveredTurns
  return { supported, memory, loadError, error, busy, refreshing, draft, setDraft, note, setNote,
    save, refresh, addNote, edit, saveDraft, reset, keys, pinned, total, behind }
}

export type MemoryBriefController = ReturnType<typeof useConversationMemory>

export default function ConversationMemoryPanel({ brief }: { brief: MemoryBriefController }) {
  const { supported, memory, loadError, error, busy, refreshing, draft, setDraft, note, setNote,
    save, refresh, addNote, edit, saveDraft, reset, keys, pinned, total, behind } = brief
  if (!supported) return <p className="wb-notice">{msg("当前环境暂不支持记忆简报。")}</p>
  return <section className="memory-panel" aria-label={msg("对话记忆简报")} onKeyDown={keys}>
    <header className="memory-head">
      <b>{msg("对话记忆简报")}</b>
      {memory && <>
        <span className={'memory-tag ' + memory.source}>{SOURCE_LABEL[memory.source]}</span>
        <span className="memory-cover" title={msg("提炼或编辑时已覆盖的对话轮次")}>{msg("已覆盖")} {memory.coveredTurns}/{total} {msg("轮")}</span>
      </>}
    </header>
    <div className="memory-body">
      {behind && !refreshing && <p className="memory-note" role="status">{msg("之后又有")} {total - memory!.coveredTurns} {msg("轮对话尚未提炼进简报，可以点「AI 提炼记忆」更新。")}</p>}
      {refreshing && <p className="memory-note live" role="status">{msg("主导模型正在提炼记忆，可以继续在下方输入框里对话。")}</p>}
      {error && <p className="memory-error" role="alert">{error}</p>}
      {!memory ? <p className={'wb-notice' + (loadError ? ' wb-error' : '')} role="status">{loadError || msg('正在读取记忆简报…')}</p> : <>
        <section className="memory-pinned" aria-label={msg("固定约束")}>
          <h4><Icon name="pin" size={12}/>{msg("固定约束")}<small>{msg("始终发给模型，自动派生和 AI 提炼都不会覆盖")}</small></h4>
          {pinned > 0 && <ul>{memory.pinnedNotes.map((text, i) => <li key={i}><span>{text}</span>
            <button type="button" className="wb-tool" aria-label={msg('删除固定约束：') + text} disabled={busy}
              onClick={() => void save({ pinnedNotes: memory.pinnedNotes.filter((_, j) => j !== i) })}><Icon name="close" size={12}/></button></li>)}</ul>}
          <div className="memory-add">
            <input aria-label={msg("新增固定约束")} placeholder={msg("例如：不要改动公共 API")} maxLength={400} value={note} disabled={busy}
              onChange={e => setNote(e.target.value)} onKeyDown={e => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); void addNote() }
              }}/>
            <button type="button" className="wb-btn" disabled={busy || !note.trim()} onClick={() => void addNote()}><Icon name="plus" size={12}/>{msg("添加")}</button>
          </div>
        </section>
        {draft ? <div className="memory-edit">
          <label><span>{msg("核心目标")}</span><textarea aria-label={msg("核心目标")} rows={3} value={draft.goal} onChange={e => setDraft({ ...draft, goal: e.target.value })}/></label>
          {LISTS.map(l => <label key={l.field}><span>{l.title}<small>{msg("每行一条")}</small></span>
            <textarea aria-label={l.title} rows={3} value={draft[l.field]} onChange={e => setDraft({ ...draft, [l.field]: e.target.value })}/></label>)}
        </div> : <>
          <section className="memory-section" aria-label={msg("核心目标")}><h4>{msg("核心目标")}</h4>
            {memory.goal ? <p>{memory.goal}</p> : <p className="memory-empty">{msg("还没有提炼出目标。")}</p>}</section>
          {LISTS.map(l => <section key={l.field} className="memory-section" aria-label={l.title}><h4>{l.title}</h4>
            {memory[l.field].length ? <ul className={l.field === 'keyFiles' ? 'memory-files' : undefined}>
              {memory[l.field].map((item, i) => <li key={i}>{l.field === 'keyFiles' ? <code>{item}</code> : item}</li>)}</ul>
              : <p className="memory-empty">{l.empty}</p>}</section>)}
          {memory.archivedSummary && <details className="memory-archive"><summary>{msg("早期归档摘要")}</summary><p>{memory.archivedSummary}</p></details>}
        </>}
      </>}
    </div>
    {memory && <footer className="memory-foot">
      {draft ? <>
        <button type="button" className="turn-action" disabled={busy} onClick={() => setDraft(null)}>{msg("取消")}</button>
        <button type="button" className="turn-primary" disabled={busy} onClick={() => void saveDraft()}>{busy ? msg('正在保存…') : msg('保存')}</button>
      </> : <>
        {memory.source !== 'auto' && <button type="button" className="turn-action" disabled={busy || refreshing}
          title={msg("回到根据对话自动整理的简报，固定约束保留")} onClick={() => void reset()}><Icon name="retry" size={13}/>{msg("重置为自动")}</button>}
        <button type="button" className="turn-action" disabled={busy || refreshing} onClick={edit}><Icon name="edit" size={13}/>{msg("编辑")}</button>
        <button type="button" className="turn-primary" disabled={refreshing} title={msg("让主导模型重读整段对话，提炼结构化简报（只读，不改代码）")}
          onClick={() => void refresh()}><Icon name="sparkles" size={13}/>{refreshing ? msg('正在提炼…') : msg('AI 提炼记忆')}</button>
      </>}
    </footer>}
  </section>
}
