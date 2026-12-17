import { msg } from '../../shared/locale'
import { useId, useRef, useState, type ComponentProps, type PointerEvent, type ReactNode, type RefObject } from 'react'
import './chat-input.css'

const HEIGHT_LIMIT = 320, VIEWPORT_PERCENT = 30

/**
 * A textarea with a grip that sets its height. The grip sits on the edge that moves as the box grows:
 * at the bottom for the home composer, which grows downward, and at the top for the follow-up bar,
 * which is pinned to the window's bottom and grows upward. Either way the grip follows the pointer.
 */
export default function ChatInput({ ref, minHeight, grip = 'bottom', shortcuts, ...props }: Omit<ComponentProps<'textarea'>, 'ref'> & {
  ref: RefObject<HTMLTextAreaElement | null>; minHeight: number; grip?: 'top' | 'bottom'; shortcuts?: ReactNode
}) {
  const sign = grip === 'top' ? -1 : 1
  const id = useId()
  const [height, setHeight] = useState<number>()
  const drag = useRef<{ pointer: number; y: number; height: number } | null>(null)

  const currentHeight = () => ref.current?.getBoundingClientRect().height || height || minHeight
  function resize(value: number) {
    const max = Math.min(HEIGHT_LIMIT, window.innerHeight * VIEWPORT_PERCENT / 100)
    setHeight(Math.max(minHeight, Math.min(Math.round(value), Math.floor(max))))
  }
  function endDrag(e: PointerEvent<HTMLDivElement>) {
    if (drag.current?.pointer === e.pointerId) drag.current = null
  }

  return <div className={'chat-input grip-' + grip}>
    <textarea {...props} id={id} ref={ref} style={{ height, minHeight, maxHeight: `min(${HEIGHT_LIMIT}px, ${VIEWPORT_PERCENT}vh)` }}/>
    {shortcuts}
    <div className="chat-input-resize" role="separator" tabIndex={0} aria-orientation="horizontal"
      aria-label={msg("调整输入框高度")} aria-controls={id} aria-valuemin={minHeight} aria-valuemax={HEIGHT_LIMIT} aria-valuenow={height ?? minHeight}
      title={msg("拖动或按上下方向键调整输入框高度")}
      onPointerDown={e => {
        if (e.button !== 0 || drag.current) return
        e.preventDefault()
        drag.current = { pointer: e.pointerId, y: e.clientY, height: currentHeight() }
        e.currentTarget.focus({ preventScroll: true })
        e.currentTarget.setPointerCapture(e.pointerId)
      }}
      onPointerMove={e => {
        const start = drag.current
        // The footer can move as the textarea grows, so use the pointer delta in the viewport.
        if (start && start.pointer === e.pointerId) resize(start.height + sign * (e.clientY - start.y))
      }}
      onPointerUp={endDrag} onPointerCancel={endDrag} onLostPointerCapture={endDrag}
      onKeyDown={e => {
        if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return
        e.preventDefault()
        resize(currentHeight() + sign * (e.key === 'ArrowDown' ? 24 : -24))
      }}/>
  </div>
}
