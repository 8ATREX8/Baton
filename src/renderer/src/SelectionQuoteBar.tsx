import { msg } from '../../shared/locale'
import { useEffect, useRef, useState, type RefObject } from 'react'
import { Icon } from './icons'
import './selection-quote.css'

export const MAX_QUOTE_CHARS = 1200

interface SelectionAnchor {
  text: string
  x: number
  y: number
  placement: 'above' | 'below'
}

const IGNORED_INPUT_SELECTOR = 'textarea, input, select, [contenteditable="true"]'
const VIEWPORT_MARGIN_X = 118
const VIEWPORT_MARGIN_Y = 44

/** Format selected transcript text as a clean Markdown blockquote with a trailing blank line. */
export function formatSelectionQuote(raw: string, maxChars = MAX_QUOTE_CHARS): string {
  const normalized = raw.replace(/\r\n?/g, '\n').trim()
  if (!normalized) return ''
  const body = normalized.length > maxChars ? normalized.slice(0, maxChars).trimEnd() + '…' : normalized
  const quoted = body.split('\n').map(line => line.trim() ? '> ' + line : '>').join('\n')
  return quoted + '\n\n'
}

/** Append a formatted Markdown quote to existing draft text without mashing paragraphs together. */
export function appendQuotedText(existing: string, selected: string, maxChars = MAX_QUOTE_CHARS): string {
  const block = formatSelectionQuote(selected, maxChars)
  if (!block) return existing
  if (!existing) return block
  if (existing.endsWith('\n\n')) return existing + block
  if (existing.endsWith('\n')) return existing + '\n' + block
  return existing + '\n\n' + block
}

function toElement(node: Node | null): Element | null {
  if (!node) return null
  return node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement
}

function readTranscriptSelection(container: HTMLElement): SelectionAnchor | null {
  const sel = window.getSelection()
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null
  const text = sel.toString().trim()
  if (!text) return null
  const range = sel.getRangeAt(0)
  const startEl = toElement(range.startContainer)
  const endEl = toElement(range.endContainer)
  const commonEl = toElement(range.commonAncestorContainer)
  if (!startEl || !endEl || !container.contains(startEl) || !container.contains(endEl)) return null
  if (startEl.closest(IGNORED_INPUT_SELECTOR) || endEl.closest(IGNORED_INPUT_SELECTOR)) return null
  if (commonEl?.closest('button, ' + IGNORED_INPUT_SELECTOR)) return null
  const startButton = startEl.closest('button')
  if (startButton && startButton === endEl.closest('button')) return null

  const rect = range.getBoundingClientRect()
  const vw = window.innerWidth || 1024
  const vh = window.innerHeight || 768
  const hasBox = rect.width > 0 || rect.height > 0 || rect.top > 0 || rect.left > 0
  const fallbackRect = !hasBox ? container.getBoundingClientRect() : rect
  const rawCenterX = hasBox ? rect.left + rect.width / 2 : (fallbackRect.left + fallbackRect.width / 2 || vw / 2)
  const x = Math.round(Math.min(Math.max(rawCenterX, VIEWPORT_MARGIN_X), Math.max(VIEWPORT_MARGIN_X, vw - VIEWPORT_MARGIN_X)))
  const rawTop = hasBox ? rect.top : Math.max(80, fallbackRect.top)
  const rawBottom = hasBox ? (rect.bottom || rect.top) : rawTop + 20
  if (rawTop >= 52) {
    return { text, x, y: Math.round(Math.max(VIEWPORT_MARGIN_Y, rawTop - 8)), placement: 'above' }
  }
  return { text, x, y: Math.round(Math.min(Math.max(VIEWPORT_MARGIN_Y, vh - VIEWPORT_MARGIN_Y), rawBottom + 8)), placement: 'below' }
}

/**
 * Floating quick-action toolbar shown above non-empty text selections inside `.chat-transcript`.
 * Lets the user quote into the main composer or pre-fill the right-hand `/btw` side-question panel.
 */
export default function SelectionQuoteBar({
  containerRef,
  scrollRef,
  resetKey,
  disableComposerQuote = false,
  onQuoteToComposer,
  onQuoteToSideQuestion
}: {
  containerRef: RefObject<HTMLElement | null>
  scrollRef?: RefObject<HTMLElement | null>
  resetKey: string
  /** Disable quoting into the main composer while a send is in flight (side-question quote stays available). */
  disableComposerQuote?: boolean
  onQuoteToComposer: (text: string) => void
  onQuoteToSideQuestion: (text: string) => void
}) {
  const [anchor, setAnchor] = useState<SelectionAnchor | null>(null)
  const anchorRef = useRef<SelectionAnchor | null>(null)
  anchorRef.current = anchor
  const barRef = useRef<HTMLDivElement>(null)

  useEffect(() => { setAnchor(null) }, [resetKey])

  useEffect(() => {
    const syncSelection = () => {
      const container = containerRef.current
      if (!container) return setAnchor(null)
      setAnchor(readTranscriptSelection(container))
    }
    const onMouseDown = (e: MouseEvent) => {
      if (barRef.current?.contains(e.target as Node)) return
      setAnchor(null)
    }
    const onMouseUp = (e: MouseEvent) => {
      if (barRef.current?.contains(e.target as Node)) return
      syncSelection()
    }
    const onSelectionChange = () => {
      const sel = window.getSelection()
      if (!sel || sel.isCollapsed || !sel.toString().trim()) setAnchor(null)
    }
    const onScroll = () => setAnchor(null)
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing || e.keyCode === 229 || !anchorRef.current) return
      e.preventDefault()
      e.stopPropagation()
      setAnchor(null)
    }

    document.addEventListener('mousedown', onMouseDown)
    document.addEventListener('mouseup', onMouseUp)
    document.addEventListener('selectionchange', onSelectionChange)
    document.addEventListener('keydown', onKeyDown, true)
    const scroller = scrollRef?.current
    scroller?.addEventListener('scroll', onScroll, { passive: true })
    window.addEventListener('resize', onScroll)
    return () => {
      document.removeEventListener('mousedown', onMouseDown)
      document.removeEventListener('mouseup', onMouseUp)
      document.removeEventListener('selectionchange', onSelectionChange)
      document.removeEventListener('keydown', onKeyDown, true)
      scroller?.removeEventListener('scroll', onScroll)
      window.removeEventListener('resize', onScroll)
    }
  }, [containerRef, scrollRef])

  if (!anchor) return null

  function pick(handler: (text: string) => void) {
    if (!anchor) return
    const text = anchor.text
    setAnchor(null)
    try { window.getSelection()?.removeAllRanges() } catch { /* ignore */ }
    handler(text)
  }

  return <div ref={barRef} className={'selection-quote-bar ' + anchor.placement} role="toolbar" aria-label={msg("划词快捷操作")}
    style={{ left: anchor.x + 'px', top: anchor.y + 'px' }}>
    <button type="button" disabled={disableComposerQuote}
      title={disableComposerQuote ? msg('正在发送当前消息，完成后可引用到输入框') : undefined}
      onMouseDown={e => e.preventDefault()} onClick={() => { if (!disableComposerQuote) pick(onQuoteToComposer) }}>
      <Icon name="edit" size={12}/>{msg("引用到输入框")}</button>
    <span className="selection-quote-sep" aria-hidden="true"/>
    <button type="button" onMouseDown={e => e.preventDefault()} onClick={() => pick(onQuoteToSideQuestion)}>
      <Icon name="chat" size={12}/>{msg("侧边提问")}</button>
  </div>
}
