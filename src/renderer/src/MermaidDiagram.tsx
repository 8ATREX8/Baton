import { msg } from '../../shared/locale'
import { useEffect, useId, useState, type ReactNode } from 'react'
import { Icon } from './icons'
import { ZoomableImage } from './MediaImage'
import { cleanError } from './ui'

type MermaidRender = (id: string, code: string, dark: boolean) => Promise<string>

let mermaidPromise: Promise<typeof import('mermaid').default> | undefined
let lastTheme: 'dark' | 'default' | undefined
let renderQueue: Promise<unknown> = Promise.resolve()

async function defaultRender(id: string, code: string, dark: boolean): Promise<string> {
  const mermaid = await (mermaidPromise ??= import('mermaid').then(m => m.default))
  const theme = dark ? 'dark' : 'default'
  // Serialize initialize + render so concurrent diagrams never race over Mermaid's global theme config.
  const task = renderQueue.then(async () => {
    if (lastTheme !== theme) {
      mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme, suppressErrorRendering: true })
      lastTheme = theme
    }
    const { svg } = await mermaid.render(id, code)
    return svg
  })
  renderQueue = task.catch(() => undefined)
  return task
}

let activeRenderer: MermaidRender = defaultRender

/** Test hook so DOM tests can exercise loading, rendering, theme updates and syntax fallbacks deterministically. */
export function setMermaidRendererForTest(renderer?: MermaidRender) {
  activeRenderer = renderer ?? defaultRender
}

function readResolvedDark(): boolean {
  if (typeof document === 'undefined') return false
  const explicit = document.documentElement.dataset.theme
  if (explicit === 'dark') return true
  if (explicit === 'light') return false
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-color-scheme: dark)').matches
    : false
}

function useResolvedDark(): boolean {
  const [dark, setDark] = useState(readResolvedDark)
  useEffect(() => {
    const sync = () => setDark(readResolvedDark())
    sync()
    const observer = typeof MutationObserver !== 'undefined'
      ? new MutationObserver(sync)
      : undefined
    observer?.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
    const mq = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: dark)') : undefined
    mq?.addEventListener?.('change', sync)
    return () => {
      observer?.disconnect()
      mq?.removeEventListener?.('change', sync)
    }
  }, [])
  return dark
}

/**
 * Lazily renders a ```mermaid block to SVG and displays it as a blob: <img> URL (identical to SvgImage),
 * keeping scripts/event handlers inert while enabling Lightbox zoom and SVG download.
 */
export default function MermaidDiagram({ code, onPreview, children }: {
  code: string; onPreview?: () => void; children: ReactNode
}) {
  const rawId = useId()
  const dark = useResolvedDark()
  const [source, setSource] = useState(false)
  const [state, setState] = useState<{ url?: string; error?: string; loading: boolean }>({ loading: true })

  useEffect(() => {
    let alive = true
    let blobUrl: string | undefined
    const safeId = 'baton-mmd-' + rawId.replace(/[^a-zA-Z0-9_-]/g, '') + '-' + (dark ? 'd' : 'l')
    setState({ loading: true })
    activeRenderer(safeId, code, dark).then(svg => {
      if (!alive) return
      blobUrl = URL.createObjectURL(new Blob([new TextEncoder().encode(svg)], { type: 'image/svg+xml' }))
      setState({ url: blobUrl, loading: false })
    }, err => {
      if (!alive) return
      setState({ error: cleanError(err), loading: false })
    })
    return () => {
      alive = false
      if (blobUrl) URL.revokeObjectURL(blobUrl)
    }
  }, [code, dark, rawId])

  const showSource = source || !!state.error
  return <div className="md-svg md-mermaid" data-theme-mode={dark ? 'dark' : 'light'}>
    <div className="md-code-head">
      <span>{msg("Mermaid 图表")}</span>
      <span className="md-svg-tools">
        {onPreview && <button type="button" onClick={onPreview} title={msg("在右侧工作台预览")}>
          <Icon name="eye" size={12}/>{msg("预览")}</button>}
        <button type="button" aria-pressed={showSource} onClick={() => setSource(s => !s)}>
          <Icon name="file" size={12}/>{showSource ? msg('收起源码') : msg('查看源码')}
        </button>
        {state.url && <a href={state.url} download="diagram.svg" className="md-svg-save">
          <Icon name="download" size={12}/>{msg("另存为 SVG")}</a>}
      </span>
    </div>
    {state.loading ? <p className="md-mermaid-status" role="status">{msg("正在渲染 Mermaid 图表…")}</p>
      : state.url ? <ZoomableImage src={state.url} alt={msg("Mermaid 图表")} className="md-svg-image"/>
      : <p className="md-mermaid-error" role="note">{msg("Mermaid 语法暂无法渲染：")}{state.error || msg('未知错误')}</p>}
    {showSource && children}
  </div>
}
