import { msg, formatLocale } from '../../shared/locale'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { DiffFile, TaskEvent } from '../../shared/types'
import { stripAnsi } from '../../shared/checkDiagnostics'
import { toolSummary } from '../../shared/streamSummary'
import { useEvents } from './hooks/useEvents'
import { Icon } from './icons'
import WindowedRows from './WindowedRows'
export { useEvents }
export { PATH_TOOLS, toolSummary } from '../../shared/streamSummary'

/**
 * Frames a run log as its own box under the conversation. It scrolls inside a fixed height,
 * hands the wheel back to the page at its ends, and can be opened to full length.
 */
export function LogBox({ children }: { children: ReactNode }) {
  const [tall, setTall] = useState(false)
  const [clipped, setClipped] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => {
    // The toggle only lifts the height cap, so offer it only when the cap actually hides part of the record.
    const log = box.current?.querySelector<HTMLElement>('.log')
    if (!log || typeof ResizeObserver === 'undefined') return
    const measure = () => setClipped(log.scrollHeight - log.clientHeight > 1)
    const watch = new ResizeObserver(measure)
    watch.observe(log)
    const content = log.querySelector('.log-content')
    if (content) watch.observe(content)
    // A caller can also supply its own log element without the standard content wrapper.
    const added = content ? undefined : new MutationObserver(measure)
    added?.observe(log, { childList: true })
    measure()
    return () => { watch.disconnect(); added?.disconnect() }
  }, [])
  return <div ref={box} className={'log-box' + (tall ? ' tall' : '')}>
    {children}
    {(tall || clipped) && <button type="button" className="log-box-toggle" aria-expanded={tall} onClick={() => setTall(t => !t)}>
      {tall ? msg('收起记录') : msg('展开全部记录')}</button>}
  </div>
}

export function StreamLog({ id, running }: { id: string; running: boolean }) {
  return <LogView events={useEvents(id)} running={running}/>
}

/**
 * Keep a failure to a headline and two lines in the timeline, with the rest one click away.
 * A reviewer's feedback can run to a paragraph, which used to fill the turn with red.
 */
export function TurnError({ message, summary, detail, pending }: { message: string; summary?: string; detail?: string; pending?: boolean }) {
  const [open, setOpen] = useState(false)
  if (detail !== undefined) {
    const cleanDetail = stripAnsi(detail)
    return <div className={'turn-failure compact' + (pending ? ' pending' : '')}>
      <b className="turn-failure-head">{summary}</b>
      <p className={'turn-failure-detail' + (open ? ' open' : '')}>{cleanDetail}</p>
      {cleanDetail.length > 80 && <button type="button" className="turn-failure-more" aria-expanded={open} onClick={() => setOpen(o => !o)}>
        {open ? msg('收起') : msg('展开全文')}</button>}
    </div>
  }
  const cleanMessage = stripAnsi(message)
  const firstLine = cleanMessage.trim().split('\n', 1)[0].trim()
  const excerpt = summary ?? (firstLine.length > 240 ? firstLine.slice(0, 240) + '…' : firstLine)
  return <div className="turn-failure"><span className="turn-failure-text">{excerpt}</span>
    {cleanMessage.trim() !== excerpt && <details><summary>{msg("错误详情")}</summary><pre>{cleanMessage}</pre></details>}
  </div>
}

export function LogView({ events, running }: { events: TaskEvent[]; running: boolean }) {
  const [showRaw, setShowRaw] = useState(false)
  const logRef = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  const expandedResults = useRef(new Set<number>())
  function followTail() {
    if (follow.current && logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight
  }
  useEffect(followTail, [events.length])
  const { visible, rawCount } = useMemo(() => {
    let rawCount = 0
    const visible: number[] = []
    events.forEach(({event}, i) => {
      if (event.kind === 'timing') return
      if (event.kind === 'raw') { rawCount++; if (!showRaw) return }
      if (event.kind === 'limit' && event.status !== 'rejected' && !event.overage) return
      visible.push(i)
    })
    return { visible, rawCount }
  }, [events, showRaw])

  return (
    <div className="log" ref={logRef} onScroll={e => {
      const log = e.currentTarget
      follow.current = log.scrollHeight - log.clientHeight - log.scrollTop < 40
    }}>
      <div className="log-content">
      <WindowedRows rows={visible} estimate={40} rowKey={i => i} keepTail renderRow={i => {
        const e = events[i].event
        switch (e.kind) {
          case 'timing': return null
          case 'limit':
            return <div key={i} className="ev err">{msg("额度提醒 ·")} {e.overage ? msg('付费额度中') : msg('额度受限')}{e.resetsAt && ' · ' + new Date(e.resetsAt).toLocaleString(formatLocale()) + msg(' 恢复')}</div>
          case 'phase':
            return (
              <div key={i} className="ev phase">
                {e.text}
              </div>
            )
          case 'text':
            return (
              <div key={i} className="msg agent">
                {e.text}
              </div>
            )
          case 'tool':
            return (
              <div key={i} className="ev tool">
                <span className="ev-icon"><Icon name="settings" size={13}/></span>
                <b>{e.name}</b> <span className="mono">{toolSummary(e.detail, e.name)}</span>
              </div>
            )
          case 'tool_result':
            return (
              <details key={i} className={`ev result ${e.ok === false ? 'bad' : ''}`}
                open={expandedResults.current.has(i)} onToggle={ev => {
                  if (ev.currentTarget.open) expandedResults.current.add(i)
                  else expandedResults.current.delete(i)
                }}>
                <summary>{e.ok === false ? msg('✗ 结果（失败）') : msg('↳ 结果')}</summary>
                <pre>{stripAnsi(e.detail)}</pre>
              </details>
            )
          case 'usage':
            return (
              <div key={i} className="ev usage">{msg("tokens：输入")} {e.inputTokens ?? '?'} {msg("/ 输出")} {e.outputTokens ?? '?'}
                {e.costUsd != null && msg(" · 约 ${0}", e.costUsd.toFixed(4))}
              </div>
            )
          case 'error':
            return (
              <div key={i} className="ev err">
                <Icon name="info" size={13}/><span>{e.message}</span>
              </div>
            )
          case 'raw':
            return (
              <div key={i} className="ev raw mono">
                {stripAnsi(e.line)}
              </div>
            )
          case 'done':
            return (
              <div key={i} className={`ev done ${e.ok ? 'ok' : 'bad'}`}>
                {e.ok ? msg('✓ 模型运行结束') : msg('✗ 模型运行失败')}
                {e.summary && ` · ${e.summary}`}
              </div>
            )
        }
      }}/>
      {running && <div className="ev running">{msg("● 运行中…")}</div>}
      {!events.length && !running && <div className="empty small">{msg("还没有日志")}</div>}
      {rawCount > 0 && (
        <button className="link small" onClick={() => setShowRaw(!showRaw)}>
          {showRaw ? msg('隐藏') : msg('显示')}{msg("原始输出（")}{rawCount} {msg("行）")}</button>
      )}
      </div>
    </div>
  )
}

export function DiffView({ diff, pending }: { diff: DiffFile[] | null; pending: boolean }) {
  const [open, setOpen] = useState(0)
  if (pending) return <div className="empty">{msg("作业结束后显示全部改动")}</div>
  if (!diff) return <div className="empty">{msg("加载中…")}</div>
  if (!diff.length) return <div className="empty">{msg("没有改动")}</div>
  const f = diff[Math.min(open, diff.length - 1)]
  return (
    <div className="diff">
      <div className="diff-files">
        {diff.map((d, i) => (
          <button key={d.path} className={i === open ? 'on' : ''} onClick={() => setOpen(i)}>
            <span className={`fstatus s${d.status}`}>{d.status}</span>
            <span className="fpath">{d.path}</span>
            <span className="add">+{d.additions}</span>
            <span className="del">-{d.deletions}</span>
          </button>
        ))}
      </div>
      <pre className="patch">
        {f.patch.split('\n').map((line, i) => {
          const cls =
            line.startsWith('+') && !line.startsWith('+++')
              ? 'add'
              : line.startsWith('-') && !line.startsWith('---')
                ? 'del'
                : line.startsWith('@@')
                  ? 'hunk'
                  : ''
          return (
            <div key={i} className={cls}>
              {line || ' '}
            </div>
          )
        })}
      </pre>
    </div>
  )
}
