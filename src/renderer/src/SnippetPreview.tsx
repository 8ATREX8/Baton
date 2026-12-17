import { msg } from '../../shared/locale'
import { useState, type ReactNode } from 'react'
import type { PreviewSnippetKind } from '../../shared/markdown'
import { highlight } from './codeHighlight'
import { Icon } from './icons'
import Markdown, { CopyButton } from './Markdown'
import { SvgImage } from './MediaImage'
import MermaidDiagram from './MermaidDiagram'

export interface SnippetPreviewData {
  kind: PreviewSnippetKind
  lang: string
  code: string
  nonce: number
}

export const SNIPPET_LABEL: Record<PreviewSnippetKind, string> = {
  get html() { return msg('HTML 预览') },
  get svg() { return msg('SVG 预览') },
  get mermaid() { return msg('Mermaid 预览') },
  get markdown() { return msg('Markdown 预览') }
}

export type Viewport = 'desktop' | 'tablet' | 'mobile'
const VIEWPORTS: { id: Viewport; label: string; width?: string }[] = [
  { id: 'desktop', get label() { return msg('桌面') } },
  { id: 'tablet', get label() { return msg('平板') }, width: '768px' },
  { id: 'mobile', get label() { return msg('手机') }, width: '390px' }
]

/** Desktop, tablet (768px) or phone (390px) width for an HTML preview. */
export function ViewportSwitch({ value, onChange }: { value: Viewport; onChange: (viewport: Viewport) => void }) {
  return <div className="wb-seg" role="group" aria-label={msg("预览视口")}>
    {VIEWPORTS.map(v => <button key={v.id} type="button" aria-pressed={value === v.id} onClick={() => onChange(v.id)}>{v.label}</button>)}
  </div>
}

/** 预览 ⇄ 源码 for a document that has a rendered form. */
export function ViewSwitch({ value, onChange }: { value: 'preview' | 'source'; onChange: (view: 'preview' | 'source') => void }) {
  return <div className="wb-seg" role="group" aria-label={msg("显示方式")}>
    <button type="button" aria-pressed={value === 'preview'} onClick={() => onChange('preview')}>{msg("预览")}</button>
    <button type="button" aria-pressed={value === 'source'} onClick={() => onChange('source')}>{msg("源码")}</button>
  </div>
}

/**
 * HTML rendered in a sandbox that allows scripts but never `allow-same-origin`, so the page gets an opaque origin
 * and cannot reach `window.baton`, Baton's DOM or its storage.
 */
export function HtmlFrame({ html, viewport }: { html: string; viewport: Viewport }) {
  const width = VIEWPORTS.find(v => v.id === viewport)?.width
  return <div className="wb-html-stage" data-viewport={viewport}>
    <iframe className="wb-html-frame" title={msg("HTML 实时预览")} sandbox="allow-scripts"
      referrerPolicy="no-referrer" srcDoc={html} style={width ? { width } : undefined}/>
  </div>
}

/**
 * Right-hand Workbench preview for HTML, SVG, Mermaid and Markdown snippets sent from a conversation turn.
 * It opens as a temporary tab beside the files; the back button closes it.
 */
export default function SnippetPreview({ snippet, onBack, list }: { snippet: SnippetPreviewData; onBack: () => void; list?: ReactNode }) {
  const [view, setView] = useState<'preview' | 'source'>('preview')
  const [viewport, setViewport] = useState<Viewport>('desktop')
  const isHtml = snippet.kind === 'html'
  const isDoc = snippet.kind === 'markdown'
  const showToggle = isHtml || isDoc

  const sourceBlock = <div className="md-code wb-snippet-code">
    <div className="md-code-head">
      <span>{snippet.lang || snippet.kind}</span>
      <CopyButton source={snippet.code}/>
    </div>
    <pre><code>{highlight(snippet.code, snippet.lang || snippet.kind).map((part, i) => typeof part === 'string' ? part
      : <span className={'syntax-' + part.ink} key={i}>{part.text}</span>)}</code></pre>
  </div>

  return <section className="wb-reader wb-snippet" aria-label={msg("代码片段预览")}>
    <div className="wb-reader-head">
      <h3 className="wb-document-title"><Icon name="eye" size={14}/><span>{SNIPPET_LABEL[snippet.kind]}</span></h3>
      <div className="wb-reader-tools">
        {isHtml && view === 'preview' && <ViewportSwitch value={viewport} onChange={setViewport}/>}
        {showToggle && <ViewSwitch value={view} onChange={setView}/>}
        {list}
        <button type="button" className="wb-tool wb-snippet-back" onClick={onBack} title={msg("关闭片段预览")} aria-label={msg("返回文件列表")}>
          <Icon name="arrowLeft" size={14}/>
        </button>
      </div>
    </div>
    <div className={'wb-preview wb-snippet-body' + (isHtml && view === 'preview' ? ' is-html' : '')} tabIndex={0}>
      {view === 'source' ? sourceBlock
        : isHtml ? <HtmlFrame html={snippet.code} viewport={viewport}/>
        : snippet.kind === 'svg' ? <SvgImage code={snippet.code}>{sourceBlock}</SvgImage>
        : snippet.kind === 'mermaid' ? <MermaidDiagram code={snippet.code}>{sourceBlock}</MermaidDiagram>
        : <Markdown source={snippet.code}/>}
    </div>
  </section>
}
