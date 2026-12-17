import { useLocale } from './LocaleProvider'
import { msg } from '../../shared/locale'
import { createContext, memo, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { projectFileLink, type ProjectFileLink } from '../../shared/projectFileLink'
import { isMathBlock, isMermaidBlock, isSvgBlock, parseBlocks, parseInline, previewKindForBlock, type Inline, type MarkdownList, type PreviewSnippetKind } from '../../shared/markdown'
import { highlight } from './codeHighlight'
import { Icon } from './icons'
import { MathBlock, MathView } from './MathView'
import { MarkdownImage, SvgImage } from './MediaImage'
import MermaidDiagram from './MermaidDiagram'

export const RepoFileLinks = createContext<((file: ProjectFileLink) => void) | undefined>(undefined)

export interface CodePreviewRequest { kind: PreviewSnippetKind; lang: string; code: string }
export const CodePreview = createContext<((request: CodePreviewRequest) => void) | undefined>(undefined)

function MarkdownLink({url, children}: {url:string; children:ReactNode}) {
  const open = useContext(RepoFileLinks)
  const file = open && projectFileLink(url)
  return open && file ? <button type="button" className="md-link repo-link" title={url} onClick={() => open(file)}>{children}</button>
    : <span className="md-link" title={url}>{children}</span>
}

/** Renders model answers as React text, never as HTML. */
function inline(parts: Inline[]): ReactNode[] {
  return parts.map((part, i) => typeof part === 'string' ? part
    : 'code' in part ? <code key={i}>{part.code}</code>
    : 'math' in part ? <MathView key={i} expr={part.math}/>
    : 'bold' in part ? <strong key={i}>{inline(part.bold)}</strong>
    : 'italic' in part ? <em key={i}>{inline(part.italic)}</em>
    : 'strike' in part ? <del key={i}>{inline(part.strike)}</del>
    // Images load only from Baton's own stores. See MediaImage.
    : 'image' in part ? <MarkdownImage key={i} alt={part.image} url={part.url}/>
    : <MarkdownLink key={i} url={part.url}>{inline(part.link)}</MarkdownLink>)
}
const text = (s: string) => inline(parseInline(s))

function List({ list }: { list: MarkdownList }) {
  const items = list.items.map((item, i) => <li key={i} className={item.checked === undefined ? undefined : 'md-task'}>
    {item.checked !== undefined && <input aria-label={item.text} type="checkbox" checked={item.checked} disabled/>}
    {text(item.text)}{item.children?.map((child, j) => <List key={j} list={child}/>)}
  </li>)
  return list.ordered ? <ol start={list.start}>{items}</ol> : <ul>{items}</ul>
}

export function CopyButton({ source, label = msg('复制'), iconOnly = false }: { source: string; label?: string; iconOnly?: boolean }) {
  const [feedback, setFeedback] = useState('')
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])
  async function copy() {
    try {
      await navigator.clipboard.writeText(source)
      setFeedback(msg('已复制'))
    } catch {
      setFeedback(msg('复制失败'))
    }
    clearTimeout(timer.current)
    timer.current = setTimeout(() => setFeedback(''), 1500)
  }
  const hint = feedback || label
  return <button type="button" onClick={copy} title={iconOnly ? hint : undefined} aria-label={iconOnly ? hint : undefined}>
    <Icon name={feedback === msg('已复制') ? 'check' : 'copy'} size={iconOnly ? 14 : 12}/>
    {iconOnly ? feedback && <span role="status">{feedback}</span> : hint}
  </button>
}

const CodeBlock = memo(function CodeBlock({ lang, code, onPreview }: { lang: string; code: string; onPreview?: () => void }) {
  useLocale()
  return <div className="md-code">
    <div className="md-code-head">
      <span>{lang || msg('代码')}</span>
      <span className="md-code-tools">
        {onPreview && <button type="button" onClick={onPreview} title={msg("在右侧工作台预览")}><Icon name="eye" size={12}/>{msg("预览")}</button>}
        <CopyButton source={code}/>
      </span>
    </div>
    <pre><code>{highlight(code, lang).map((part, i) => typeof part === 'string' ? part
      : <span className={'syntax-' + part.ink} key={i}>{part.text}</span>)}</code></pre>
  </div>
})

/** Reply text stays stable while the composer changes; streamed text still renders as it arrives. */
export default memo(function Markdown({ source, className }: { source: string; className?: string }) {
  useLocale()
  const preview = useContext(CodePreview)
  return <div className={'md' + (className ? ' ' + className : '')}>{parseBlocks(source).map((b, i) => {
    switch (b.kind) {
      case 'code': {
        const previewKind = preview ? previewKindForBlock(b.lang, b.text) : undefined
        const openPreview = preview && previewKind ? () => preview({ kind: previewKind, lang: b.lang, code: b.text }) : undefined
        if (isSvgBlock(b.lang, b.text)) {
          return <SvgImage key={i} code={b.text} onPreview={openPreview}><CodeBlock lang={b.lang || 'svg'} code={b.text}/></SvgImage>
        }
        if (isMermaidBlock(b.lang)) {
          return <MermaidDiagram key={i} code={b.text} onPreview={openPreview}><CodeBlock lang="mermaid" code={b.text}/></MermaidDiagram>
        }
        if (isMathBlock(b.lang)) {
          return <MathBlock key={i} code={b.text}><CodeBlock lang={b.lang} code={b.text}/></MathBlock>
        }
        return <CodeBlock key={i} lang={b.lang} code={b.text} onPreview={openPreview}/>
      }
      case 'math': return <MathView key={i} expr={b.text} display/>
      case 'heading': return <p key={i} className={'md-h md-h' + Math.min(b.level, 3)}>{text(b.text)}</p>
      case 'rule': return <hr key={i}/>
      case 'quote': return <blockquote key={i}>{text(b.text)}</blockquote>
      case 'para': return <p key={i}>{text(b.text)}</p>
      case 'table': return <div key={i} className="md-table" role="region" aria-label={msg("表格")} tabIndex={0}><table>
        <thead><tr>{b.header.map((cell, c) => <th key={c} style={{ textAlign: b.align[c] }}>{text(cell)}</th>)}</tr></thead>
        <tbody>{b.rows.map((row, r) => <tr key={r}>{row.map((cell, c) => <td key={c} style={{ textAlign: b.align[c] }}>{text(cell)}</td>)}</tr>)}</tbody>
      </table></div>
      case 'list': return <List key={i} list={b}/>
    }
  })}</div>
})
