import { Fragment, useLayoutEffect, useRef, useState, type ReactNode } from 'react'

const PAGE = 24

interface Props<T> {
  rows: readonly T[]
  rowKey: (row: T) => string | number
  renderRow: (row: T, index: number) => ReactNode
  estimate: number
  ordered?: boolean
  reveal?: number
  keepTail?: boolean
}

/** Pages retain their measured height off screen. The browser intersects the actual clipped
 * viewport, including the outer conversation scroller when a log is expanded to full height. */
export default function WindowedRows<T>(props: Props<T>) {
  if (props.rows.length <= PAGE * 4) return <>{props.rows.map(props.renderRow)}</>
  return <Pages {...props}/>
}

function Pages<T>({ rows, rowKey, renderRow, estimate, ordered, reveal, keepTail }: Props<T>) {
  const root = useRef<HTMLDivElement & HTMLLIElement>(null)
  const [visible, setVisible] = useState<number[]>([0])
  const [focused, setFocused] = useState<number>()
  const [unmeasured, setUnmeasured] = useState(false)
  const sizes = useRef(new Map<string | number, number>())
  const pages = Math.ceil(rows.length / PAGE)
  // React keeps the observed page elements by ordinal, even if search or sorting replaces the rows.
  useLayoutEffect(() => {
    const el = root.current!
    if (!document.documentElement.getBoundingClientRect().width || typeof IntersectionObserver === 'undefined') {
      setUnmeasured(true)
      return
    }
    const intersecting = new Set<number>()
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        const page = Number((entry.target as HTMLElement).dataset.page)
        if (entry.isIntersecting) intersecting.add(page)
        else intersecting.delete(page)
      }
      const next = [...intersecting].sort((a, b) => a - b)
      setVisible(old => old.length === next.length && old.every((p, i) => p === next[i]) ? old : next)
    })
    for (const child of el.children) observer.observe(child)
    return () => observer.disconnect()
  }, [pages])

  // Measure the mounted pages synchronously while their rows still exist. A tool result can
  // expand, and wrapping changes with the window width. One observer watches only these pages.
  useLayoutEffect(() => {
    if (unmeasured || !root.current || !document.documentElement.getBoundingClientRect().width) return
    function remember(el: Element) {
      const index = Number((el as HTMLElement).dataset.page) * PAGE
      const height = el.getBoundingClientRect().height
      if (height > 0) sizes.current.set(rowKey(rows[index]), height)
    }
    const watch = new ResizeObserver(entries => {
      for (const { target } of entries) if (target.isConnected && target.hasChildNodes()) remember(target)
    })
    for (const page of root.current.children) if (page.hasChildNodes()) {
      remember(page)
      watch.observe(page)
    }
    return () => watch.disconnect()
  })

  const mounted = new Set<number>()
  for (const p of visible) for (let i = p - 1; i <= p + 1; i++) mounted.add(i)
  // The log opens at its tail. Give scroll-to-bottom the real last page height on the first paint.
  if (keepTail) { mounted.add(pages - 1); mounted.add(pages - 2) }
  if (focused !== undefined) mounted.add(focused)
  if (reveal !== undefined) mounted.add(Math.floor(reveal / PAGE))
  const Root = ordered ? 'li' : 'div'
  const Group = ordered ? 'ol' : 'div'
  return <Root ref={root} className="windowed-rows" role={ordered ? 'presentation' : undefined}
    onFocusCapture={e => setFocused(Number((e.target as HTMLElement).closest<HTMLElement>('[data-page]')?.dataset.page))}
    onBlurCapture={e => { if (!e.currentTarget.contains(e.relatedTarget)) setFocused(undefined) }}>
    {Array.from({ length: pages }, (_, p) => {
      const start = p * PAGE, end = Math.min(rows.length, start + PAGE)
      const show = unmeasured || mounted.has(p)
      return <Group key={p} data-page={p} className="windowed-page" aria-hidden={show ? undefined : true}
        style={show ? undefined : {height: sizes.current.get(rowKey(rows[start])) ?? (end - start) * estimate}}>
        {show && rows.slice(start, end).map((row, j) =>
          <Fragment key={rowKey(row)}>{renderRow(row, start + j)}</Fragment>)}
      </Group>
    })}
  </Root>
}
