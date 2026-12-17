import { msg } from '../../shared/locale'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Icon } from './icons'

type KatexModule = typeof import('katex').default

let katexReady: KatexModule | undefined
let katexLoading: Promise<KatexModule> | undefined

function loadKatex(): Promise<KatexModule> {
  if (katexReady) return Promise.resolve(katexReady)
  return (katexLoading ??= Promise.all([
    import('katex'),
    import('katex/dist/katex.min.css')
  ]).then(([mod]) => {
    katexReady = mod.default
    return mod.default
  }))
}

const KATEX_OPTIONS = {
  throwOnError: false,
  strict: false,
  trust: false,
  maxExpand: 200,
  maxSize: 40
} as const

function renderInto(katex: KatexModule, el: HTMLElement, expr: string, display: boolean) {
  try {
    if (document.compatMode === 'CSS1Compat') {
      katex.render(expr, el, { ...KATEX_OPTIONS, displayMode: display })
    } else {
      const html = katex.renderToString(expr, { ...KATEX_OPTIONS, displayMode: display })
      const doc = new DOMParser().parseFromString(html, 'text/html')
      el.replaceChildren(...doc.body.childNodes)
    }
  } catch {
    el.textContent = expr
  }
}

/**
 * Lazily loads KaTeX + its stylesheet on first math formula and renders with `trust: false`
 * (blocking raw HTML, links, or style injection). Wide display formulas scroll horizontally.
 */
export function MathView({ expr, display = false }: { expr: string; display?: boolean }) {
  const ref = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    if (katexReady) {
      renderInto(katexReady, el, expr, display)
      return
    }
    let alive = true
    void loadKatex().then(katex => {
      if (alive && ref.current) renderInto(katex, ref.current, expr, display)
    }, () => {
      if (alive && ref.current) ref.current.textContent = expr
    })
    return () => { alive = false }
  }, [expr, display])

  if (display) {
    return <div className="md-math-block" role="figure" aria-label={msg("数学公式")}>
      <span ref={ref}>{expr}</span>
    </div>
  }
  return <span className="md-math-inline" ref={ref}>{expr}</span>
}

/** A fenced ```math / ```latex block rendered via KaTeX with a source toggle. */
export function MathBlock({ code, children }: { code: string; children: ReactNode }) {
  const [source, setSource] = useState(false)
  return <div className="md-math-card">
    <div className="md-code-head">
      <span>{msg("数学公式")}</span>
      <span className="md-svg-tools">
        <button type="button" aria-pressed={source} onClick={() => setSource(s => !s)}>
          <Icon name="file" size={12}/>{source ? msg('收起源码') : msg('查看源码')}
        </button>
      </span>
    </div>
    <MathView expr={code} display/>
    {source && children}
  </div>
}
