import { isSvgSource } from './media'

export interface MarkdownList {
  kind: 'list'
  ordered: boolean
  start: number
  items: { text: string; checked?: boolean; children?: MarkdownList[] }[]
}

/** Block structure of the Markdown subset models write in answers. Rendering stays in the renderer. */
export type Block =
  | { kind: 'code'; lang: string; text: string }
  | { kind: 'math'; text: string }
  | { kind: 'heading'; level: number; text: string }
  | MarkdownList
  | { kind: 'quote'; text: string }
  | { kind: 'rule' }
  | { kind: 'para'; text: string }
  | { kind: 'table'; header: string[]; align: TableAlign[]; rows: string[][] }

export type TableAlign = 'left' | 'center' | 'right' | undefined
export type PreviewSnippetKind = 'html' | 'svg' | 'mermaid' | 'markdown'

const FENCE = /^\s*(```|~~~)\s*([\w+#.-]*)\s*$/
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/
const ITEM = /^\s*([-*+]|(\d+)[.)])\s+(.*)$/
const RULE = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/
const QUOTE = /^\s{0,3}>\s?(.*)$/
const MATH_FENCE = /^\s*\$\$(.*)$/
const BRACKET_MATH_ONE = /^\s*\\\[(.+?)\\\]\s*$/
const BRACKET_MATH_OPEN = /^\s*\\\[\s*$/
const BRACKET_MATH_CLOSE = /^\s*\\\]\s*$/
const startsBlock = (line: string) => FENCE.test(line) || HEADING.test(line) || ITEM.test(line) || RULE.test(line) || QUOTE.test(line)
const TABLE_RULE = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/

/** Display math blocks: $$ ... $$ (single or multi-line) or standalone \[ ... \]. Unclosed delimiters stay plain text. */
function mathBlockAt(lines: string[], start: number): { text: string; end: number } | undefined {
  const line = lines[start]
  const oneBracket = BRACKET_MATH_ONE.exec(line)
  if (oneBracket) {
    const text = oneBracket[1].trim()
    if (text) return { text, end: start + 1 }
  }
  if (BRACKET_MATH_OPEN.test(line)) {
    for (let j = start + 1; j < lines.length; j++) {
      if (BRACKET_MATH_CLOSE.test(lines[j])) {
        const text = lines.slice(start + 1, j).join('\n').trim()
        return text ? { text, end: j + 1 } : undefined
      }
    }
    return undefined
  }
  const fence = MATH_FENCE.exec(line)
  if (!fence) return undefined
  const rest = fence[1]
  const trimmedRest = rest.trim()
  if (trimmedRest.length > 2 && trimmedRest.endsWith('$$')) {
    const inner = trimmedRest.slice(0, -2).trim()
    if (inner) return { text: inner, end: start + 1 }
  }
  for (let j = start + 1; j < lines.length; j++) {
    const tail = lines[j].trimEnd()
    if (tail.endsWith('$$')) {
      const text = [rest, ...lines.slice(start + 1, j), tail.slice(0, -2)].join('\n').trim()
      return text ? { text, end: j + 1 } : undefined
    }
  }
  return undefined
}

/** The cells of one table row. A backslash keeps a pipe inside a cell; pipes inside `code` stay too. */
export function tableCells(line: string): string[] {
  const cells: string[] = []
  let cell = '', code = false
  const body = line.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '')
  for (let i = 0; i < body.length; i++) {
    const c = body[i]
    if (c === '\\' && body[i + 1] === '|') { cell += '|'; i++ }
    else if (c === '`') { code = !code; cell += c }
    else if (c === '|' && !code) { cells.push(cell.trim()); cell = '' }
    else cell += c
  }
  cells.push(cell.trim())
  return cells
}

/** A GFM table starts with a row holding a pipe, followed by a delimiter row with the same number of columns. */
function tableAt(lines: string[], i: number) {
  const head = lines[i], rule = lines[i + 1]
  if (!head?.includes('|') || rule === undefined || !TABLE_RULE.test(rule) || !rule.includes('-')) return undefined
  const header = tableCells(head), marks = tableCells(rule)
  if (marks.length !== header.length) return undefined
  return { header, align: marks.map((m): TableAlign => m.startsWith(':') && m.endsWith(':') ? 'center' : m.endsWith(':') ? 'right' : m.startsWith(':') ? 'left' : undefined) }
}

/** An indentation stack lets mixed list types nest and return to an earlier item without reparsing. */
function readList(lines: string[], start: number): { list: MarkdownList; end: number } {
  const stack: { indent: number; list: MarkdownList }[] = []
  let root!: MarkdownList, i = start
  for (; i < lines.length; i++) {
    const line = lines[i], m = ITEM.exec(line)
    const indent = (line.match(/^\s*/)?.[0] ?? '').replace(/\t/g, '    ').length
    if (!m) {
      if (!line.trim() || indent <= stack[0].indent) break
      while (stack.length > 1 && indent <= stack.at(-1)!.indent) stack.pop()
      stack.at(-1)!.list.items.at(-1)!.text += '\n' + line.trim()
      continue
    }
    while (stack.length > 1 && indent < stack.at(-1)!.indent) stack.pop()
    const ordered = !!m[2]
    let level = stack.at(-1)
    if (level && (indent < level.indent || (indent === level.indent && ordered !== level.list.ordered))) {
      if (stack.length === 1) break
      stack.pop()
      level = stack.at(-1)
    }
    if (!level || (indent > level.indent && stack.length < 32)) {
      const list: MarkdownList = { kind: 'list', ordered, start: ordered ? Number(m[2]) : 1, items: [] }
      if (level) (level.list.items.at(-1)!.children ??= []).push(list)
      else root = list
      level = { indent, list }
      stack.push(level)
    }
    const task = /^\[([ xX])\](?:\s+|$)(.*)$/.exec(m[3])
    level.list.items.push(task ? { text: task[2], checked: task[1] !== ' ' } : { text: m[3] })
  }
  return { list: root, end: i }
}

export function parseBlocks(source: string): Block[] {
  const lines = source.replace(/\r\n?/g, '\n').split('\n')
  const out: Block[] = []
  for (let i = 0; i < lines.length;) {
    const line = lines[i]
    const fence = FENCE.exec(line)
    if (fence) {
      const body: string[] = []
      for (i++; i < lines.length && !lines[i].trim().startsWith(fence[1]); i++) body.push(lines[i])
      i++
      out.push({ kind: 'code', lang: fence[2], text: body.join('\n') })
      continue
    }
    if (!line.trim()) { i++; continue }
    const math = mathBlockAt(lines, i)
    if (math) { out.push({ kind: 'math', text: math.text }); i = math.end; continue }
    const heading = HEADING.exec(line)
    if (heading) { out.push({ kind: 'heading', level: heading[1].length, text: heading[2] }); i++; continue }
    const table = tableAt(lines, i)
    if (table) {
      const rows: string[][] = []
      for (i += 2; i < lines.length && lines[i].trim() && lines[i].includes('|') && !startsBlock(lines[i]); i++) {
        const cells = tableCells(lines[i])
        rows.push(table.header.map((_, c) => cells[c] ?? ''))
      }
      out.push({ kind: 'table', ...table, rows })
      continue
    }
    if (RULE.test(line)) { out.push({ kind: 'rule' }); i++; continue }
    if (ITEM.test(line)) {
      const { list, end } = readList(lines, i)
      out.push(list)
      i = end
      continue
    }
    if (QUOTE.test(line)) {
      const body: string[] = []
      for (let m; i < lines.length && (m = QUOTE.exec(lines[i])); i++) body.push(m[1])
      out.push({ kind: 'quote', text: body.join('\n') })
      continue
    }
    const para = [line]
    for (i++; i < lines.length && lines[i].trim() && !startsBlock(lines[i]) && !tableAt(lines, i) && !mathBlockAt(lines, i); i++) para.push(lines[i])
    out.push({ kind: 'para', text: para.join('\n') })
  }
  return out
}

export type Inline = string | { code: string } | { math: string } | { bold: Inline[] } | { italic: Inline[] } | { strike: Inline[] } | { link: Inline[]; url: string } | { image: string; url: string }

// A link target may be wrapped in <…> so it can hold spaces, as Windows paths often do. An image is a link
// with a leading "!" and may carry a quoted title, which Baton ignores. Inline math rejects currency pairs
// such as "$20 and $100" by forbidding whitespace inside the delimiters and a digit immediately after closing "$".
const INLINE = /(`+)([\s\S]+?)\1|\\\$|\\\(([^\n]+?)\\\)|(?<![\\\d$])\$(?![\s$])((?:\\.|[^$\\\n])+?)(?<!\s)\$(?!\d)|!\[([^\]\n]*)\]\((?:<([^>\n]+)>|([^)\s]+))(?:\s+"[^"\n]*")?\)|\*\*([\s\S]+?)\*\*|\[([^\]\n]+)\]\((?:<([^>\n]+)>|([^)\s]+))\)|\*(?![\s*])([^*\n]*?[^\s*])\*|~~(?!\s)([^\n]+?)~~/g

function pushText(out: Inline[], text: string) {
  if (!text) return
  if (typeof out.at(-1) === 'string') out[out.length - 1] = (out.at(-1) as string) + text
  else out.push(text)
}

export function parseInline(text: string): Inline[] {
  const out: Inline[] = []
  let last = 0
  for (const m of text.matchAll(INLINE)) {
    if (m.index > last) pushText(out, text.slice(last, m.index))
    if (m[1]) out.push({ code: m[2].trim() })
    else if (m[0] === '\\$') pushText(out, '$')
    else if (m[3] !== undefined) {
      const expr = m[3].trim()
      if (expr) out.push({ math: expr })
      else pushText(out, m[0])
    } else if (m[4] !== undefined) out.push({ math: m[4] })
    else if (m[6] ?? m[7]) out.push({ image: m[5], url: m[6] ?? m[7] })
    else if (m[8]) out.push({ bold: parseInline(m[8]) })
    else if (m[12]) out.push({ italic: parseInline(m[12]) })
    else if (m[13]) out.push({ strike: parseInline(m[13]) })
    else out.push({ link: parseInline(m[9]), url: m[10] ?? m[11] })
    last = m.index + m[0].length
  }
  if (last < text.length) pushText(out, text.slice(last))
  return out
}

/**
 * Where a model-written image address points. Only `local` paths and inline `data` images are ever shown,
 * and only after Baton reads the bytes itself. Nothing is fetched from the network.
 */
export type ImageSource =
  | { kind: 'local'; path: string }
  | { kind: 'data'; mimeType: string; base64: string }
  | { kind: 'remote'; url: string }
  | { kind: 'unsaved'; url: string }

const DATA_IMAGE = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/\s]+={0,2})$/i

export function imageSource(raw: string): ImageSource {
  const url = raw.trim()
  const data = DATA_IMAGE.exec(url)
  if (data) return { kind: 'data', mimeType: data[1].toLowerCase(), base64: data[2].replace(/\s+/g, '') }
  if (/^https?:\/\//i.test(url)) return { kind: 'remote', url }
  // sandbox:, file:, attachment:, baton:, drive letters, UNC and rooted paths name nothing Baton saved.
  if (/^[a-z][a-z\d+.-]*:/i.test(url) || /^[\\/]/.test(url) || /[?#]/.test(url)) return { kind: 'unsaved', url }
  let path: string
  try { path = decodeURI(url) } catch { return { kind: 'unsaved', url } }
  const parts = path.split(/[\\/]/).filter(part => part && part !== '.')
  if (!parts.length || parts.includes('..') || /[\0-\x1f]/.test(path)) return { kind: 'unsaved', url }
  return { kind: 'local', path: parts.join('/') }
}

/** A fenced block whose content is an SVG document, labelled svg or xml or not labelled at all. */
export function isSvgBlock(lang: string, text: string) {
  return ['svg', 'xml', 'image/svg+xml', ''].includes(lang.toLowerCase()) && isSvgSource(text)
}

/** A fenced Mermaid diagram block. */
export function isMermaidBlock(lang: string) {
  return lang.trim().toLowerCase() === 'mermaid'
}

/** A fenced LaTeX / math block. */
export function isMathBlock(lang: string) {
  return ['math', 'latex', 'tex'].includes(lang.trim().toLowerCase())
}

/** Whether a fenced code block can be sent to the right-hand preview pane. */
export function previewKindForBlock(lang: string, text: string): PreviewSnippetKind | undefined {
  if (!text.trim()) return undefined
  const lower = lang.trim().toLowerCase()
  if (isSvgBlock(lang, text)) return 'svg'
  if (isMermaidBlock(lang)) return 'mermaid'
  if (lower === 'html' || lower === 'htm') return 'html'
  if (lower === 'markdown' || lower === 'md') return 'markdown'
  return undefined
}
