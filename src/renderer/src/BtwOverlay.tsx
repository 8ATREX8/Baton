import { msg } from '../../shared/locale'
import { useLayoutEffect, useRef, type KeyboardEvent } from 'react'
import Markdown from './Markdown'
import { Icon } from './icons'
import { modelLabel, type Models } from './ui'
import { useCopied } from './useCopied'
import type { SideQuestionsController, SideTurn } from './sideQuestionsStore'
import './btw-overlay.css'

/** Enter typed while an input method is still composing picks a candidate; it must never send. */
const composing = (e: KeyboardEvent) => e.nativeEvent.isComposing || e.keyCode === 229

/** `/btw question` typed in the main box; undefined for any other message. A bare `/btw` gives an empty question. */
export function parseBtw(text: string): { question: string } | undefined {
  const m = /^\/btw(?:\s+([\s\S]*))?$/i.exec(text.trim())
  return m ? { question: (m[1] ?? '').trim() } : undefined
}

function BtwTurn({ turn, busy, onStop, onRetry }: { turn: SideTurn; busy: boolean; onStop: () => void; onRetry: () => void }) {
  const [copied, copy] = useCopied()
  return <article className={'btw-turn ' + turn.status}>
    <p className="btw-q">{turn.question}</p>
    {turn.status === 'pending' && <div className="btw-pending" role="status">
      <span className="btw-pulse" aria-hidden="true"><i/><i/><i/></span>{msg("正在回答…")}<button type="button" className="btw-link" onClick={onStop}><Icon name="stop" size={11}/>{msg("停止")}</button>
    </div>}
    {turn.status === 'done' && <div className="btw-a">
      <Markdown source={turn.answer ?? ''}/>
      <div className="btw-tools">
        <button type="button" className="btw-link" aria-label={msg("复制回答")} onClick={() => copy(turn.answer ?? '')}>
          <Icon name={copied ? 'check' : 'copy'} size={12}/>{copied ? msg('已复制') : msg('复制')}</button>
      </div>
    </div>}
    {turn.status === 'error' && <div className="btw-error" role="alert">
      <Icon name="info" size={13}/><span>{msg("侧问失败：")}{turn.error}</span>
      <button type="button" className="btw-link" disabled={busy} onClick={onRetry}><Icon name="retry" size={12}/>{msg("重试")}</button>
    </div>}
    {turn.status === 'stopped' && <div className="btw-stopped">
      <span>{msg("已停止，这条侧问没有回答")}</span>
      <button type="button" className="btw-link" disabled={busy} onClick={onRetry}><Icon name="retry" size={12}/>{msg("重新提问")}</button>
    </div>}
  </article>
}

/**
 * The `/btw` side-question panel rendered inside the right-hand Workbench `'btw'` tab.
 * State and request lifecycle are owned by `ConversationPane` via `useSideQuestions`, so switching tabs,
 * closing/reopening the workbench, or receiving new main turns never aborts an in-flight question.
 */
export function SideQuestionPanel({ side, models }: {
  side: SideQuestionsController
  models: Models | null
}) {
  const field = useRef<HTMLTextAreaElement>(null)
  const body = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const el = body.current
    if (el) el.scrollTop = el.scrollHeight
  }, [side.turns])

  useLayoutEffect(() => {
    if (!side.consumeFocus()) return
    const el = field.current
    if (!el) return
    el.focus({ preventScroll: true })
    const len = el.value.length
    try { el.setSelectionRange(len, len) } catch { /* ignore */ }
  }, [side.focusNonce, side.consumeFocus])

  function submitDraft() {
    const q = side.draft.trim()
    if (!q || side.busy) return
    side.setDraft('')
    side.ask(q)
  }

  function clearAll() {
    side.clear()
    field.current?.focus({ preventScroll: true })
  }

  const label = side.model ? modelLabel(models, side.model) : msg('自动选择模型')

  return <section className="btw-panel" role="region" aria-label={msg("临时侧问")}>
    <header className="btw-head">
      <span className="btw-title"><Icon name="chat" size={14}/><b>{msg("临时侧问 · /btw")}</b><small>{msg("只读 · 不记入主对话")}</small></span>
      <span className="btw-model" title={msg('侧问使用的模型：') + label}>{label}</span>
      {side.turns.length > 0 && <button type="button" className="btw-icon" aria-label={msg("清空侧问记录")} title={msg("清空侧问记录")} onClick={clearAll}>
        <Icon name="trash" size={13}/></button>}
    </header>
    <div className="btw-body" ref={body}>
      {!side.turns.length && <p className="btw-empty">{msg("问一个与当前对话相关的小问题。模型只读地参考这段对话作答，不会打断正在运行的任务，也不会写进主对话记录。")}</p>}
      {side.turns.map(t => <BtwTurn key={t.id} turn={t} busy={side.busy} onStop={side.stop} onRetry={() => side.ask(t.question, t.id)}/>)}
    </div>
    <form className="btw-input" onSubmit={e => { e.preventDefault(); submitDraft() }}>
      <textarea ref={field} rows={2} aria-label={msg("侧问内容")} value={side.draft} onChange={e => side.setDraft(e.target.value)}
        placeholder={side.busy ? msg('这条回答完成后可以继续追问…') : side.turns.length ? msg('继续追问…（Enter 发送，Shift+Enter 换行）') : msg('顺便问一句…（Enter 发送，Shift+Enter 换行）')}
        onKeyDown={e => {
          if (composing(e) || e.key !== 'Enter' || e.shiftKey || e.altKey || e.ctrlKey || e.metaKey) return
          e.preventDefault()
          submitDraft()
        }}/>
      {side.busy ? <button type="button" className="btw-send stop" aria-label={msg("停止侧问")} title={msg("停止侧问")} onClick={side.stop}><Icon name="stop" size={12}/></button>
        : <button type="submit" className="btw-send" aria-label={msg("发送侧问")} title={msg("发送侧问（Enter）")} disabled={!side.draft.trim()}><Icon name="send" size={14}/></button>}
    </form>
  </section>
}

export default SideQuestionPanel
