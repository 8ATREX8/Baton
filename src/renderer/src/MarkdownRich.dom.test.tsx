// @vitest-environment happy-dom
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { JobInfo } from '../../shared/types'
import { AvailabilityContext } from './AvailabilityBar'
import ConversationPane from './ConversationPane'
import type { WorkbenchTab } from './Workbench'
import Markdown, { CodePreview, type CodePreviewRequest } from './Markdown'
import { setMermaidRendererForTest } from './MermaidDiagram'

let host: HTMLDivElement, root: Root, blobs: Blob[]

beforeEach(() => {
  blobs = []
  // Match src/renderer/index.html (`<!doctype html>`) so KaTeX runs in standards mode without quirks warnings.
  Object.defineProperty(document, 'compatMode', { value: 'CSS1Compat', configurable: true })
  vi.spyOn(URL, 'createObjectURL').mockImplementation(blob => {
    blobs.push(blob as Blob)
    return 'blob:baton-rich/' + blobs.length
  })
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  delete document.documentElement.dataset.theme
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})

afterEach(async () => {
  await act(async () => root.unmount())
  setMermaidRendererForTest()
  host.remove()
  document.body.innerHTML = ''
  delete document.documentElement.dataset.theme
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const render = async (node: ReactNode) => {
  await act(async () => root.render(node))
  await act(async () => {})
}

it('renders inline, display and fenced KaTeX math with trust disabled (no javascript links)', async () => {
  const md = [
    '速度公式 $E = mc^2$ 与 \\(\\alpha + \\beta\\)，价格 $20 到 $100。',
    '',
    '$$\\frac{1}{2} + \\href{javascript:alert(1)}{evil}$$',
    '',
    '```math',
    '\\sum_{i=1}^n i = \\frac{n(n+1)}{2}',
    '```'
  ].join('\n')
  await render(<Markdown source={md}/>)
  await vi.waitFor(() => {
    expect(host.querySelectorAll('.md-math-inline .katex')).toHaveLength(2)
    expect(host.querySelectorAll('.md-math-block .katex')).toHaveLength(2)
  })
  expect(host.textContent).toContain('价格 $20 到 $100')
  // KaTeX runs with trust: false so \href{javascript:...} never becomes an anchor.
  expect(host.querySelector('a[href^="javascript:"]')).toBeNull()

  const card = host.querySelector('.md-math-card')!
  expect(card.querySelector('pre')).toBeNull()
  const toggle = [...card.querySelectorAll('button')].find(b => b.textContent?.includes('查看源码'))!
  await act(async () => toggle.click())
  expect(card.querySelector('pre')?.textContent).toContain('\\sum_{i=1}^n')
  expect(toggle.textContent).toContain('收起源码')
})

it('renders Mermaid diagrams via inert SVG blob images, re-renders on theme change, and falls back to source on error', async () => {
  const calls: { code: string; dark: boolean }[] = []
  setMermaidRendererForTest(async (_id, code, dark) => {
    calls.push({ code, dark })
    if (code.includes('BROKEN')) throw new Error('syntax error near line 1')
    return `<svg xmlns="http://www.w3.org/2000/svg" data-dark="${dark}"><script>alert(1)</script><rect width="10" height="10"/></svg>`
  })
  const onPreview = vi.fn<(req: CodePreviewRequest) => void>()

  await render(<CodePreview.Provider value={onPreview}>
    <Markdown source={'```mermaid\nflowchart LR\n  A --> B\n```\n\n```mermaid\nBROKEN\n```'}/>
  </CodePreview.Provider>)

  const cards = [...host.querySelectorAll('.md-mermaid')]
  expect(cards).toHaveLength(2)
  // First diagram rendered as blob <img> (no raw SVG script in DOM), with Lightbox zoom & SVG save link.
  expect(cards[0].querySelector('img')?.getAttribute('src')).toBe('blob:baton-rich/1')
  expect(cards[0].querySelector('svg script')).toBeNull()
  expect(blobs[0].type).toBe('image/svg+xml')
  expect(cards[0].querySelector<HTMLAnchorElement>('a[download]')?.getAttribute('download')).toBe('diagram.svg')
  expect(cards[0].querySelector('pre')).toBeNull()

  // Clicking 预览 forwards the Mermaid snippet to CodePreview.
  const previewBtn = [...cards[0].querySelectorAll('button')].find(b => b.textContent?.includes('预览'))!
  await act(async () => previewBtn.click())
  expect(onPreview).toHaveBeenCalledWith({ kind: 'mermaid', lang: 'mermaid', code: 'flowchart LR\n  A --> B' })

  // Clicking the diagram opens the Portal Lightbox.
  await act(async () => cards[0].querySelector<HTMLButtonElement>('.md-image')!.click())
  expect(document.querySelector('.md-lightbox')?.parentElement).toBe(document.body)
  await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
  expect(document.querySelector('.md-lightbox')).toBeNull()

  // Second diagram failed: shows error note and keeps its source visible automatically.
  expect(cards[1].querySelector('.md-mermaid-error')?.textContent).toContain('syntax error near line 1')
  expect(cards[1].querySelector('pre')?.textContent).toContain('BROKEN')

  // Switching theme triggers a dark re-render of the Mermaid diagram.
  await act(async () => { document.documentElement.dataset.theme = 'dark' })
  await act(async () => {})
  expect(calls.some(c => c.code.includes('A --> B') && c.dark === true)).toBe(true)
})

it('opens an HTML code block in the right-hand sandboxed preview with viewport and source toggles', async () => {
  const api = {
    getEvents: vi.fn(async () => []),
    getStreamSummary: vi.fn(async () => ({ stepCount: 0, toolCounts: {} })),
    onTaskEvent: vi.fn(() => () => {}),
    getDiff: vi.fn(async () => []),
    workbenchFiles: vi.fn(async () => ({ entries: [], truncated: false })),
    workbenchChanges: vi.fn(async () => ({ files: [], truncated: false }))
  }
  vi.stubGlobal('baton', api)
  const availability = { rows: [], checked: true, connections: [], error: '', update: async () => {} } as never
  const html = '<!doctype html><h1>你好世界</h1>'
  const turn: JobInfo = {
    id: 'chat-1', title: '写原型', prompt: '写一个页面', repoPath: 'C:/work/demo', mode: 'manual',
    manual: { agent: 'claude', model: 'sonnet' }, manualChat: true, status: 'answered', createdAt: 1,
    answer: '这是原型：\n\n```html\n' + html + '\n```',
    baseBranch: 'main', branch: '', worktreePath: '', subtasks: []
  }

  let currentTab: WorkbenchTab | null = null
  const renderPane = () => render(<AvailabilityContext.Provider value={availability}>
    <ConversationPane turns={[turn]} location={null} models={null} strategies={[]} workbenchTab={currentTab}
      onWorkbenchTab={t => { currentTab = t }} onSent={vi.fn()} onJump={vi.fn()}/>
  </AvailabilityContext.Provider>)

  await renderPane()
  const previewBtn = [...host.querySelectorAll<HTMLButtonElement>('.md-code-head button')].find(b => b.textContent?.includes('预览'))!
  expect(previewBtn).toBeTruthy()
  await act(async () => previewBtn.click())
  expect(currentTab).toBe('files')
  await renderPane()

  const iframe = host.querySelector<HTMLIFrameElement>('iframe.wb-html-frame')!
  expect(iframe).toBeTruthy()
  expect(iframe.getAttribute('sandbox')).toBe('allow-scripts')
  expect(iframe.getAttribute('sandbox')).not.toContain('allow-same-origin')
  expect(iframe.getAttribute('referrerpolicy')).toBe('no-referrer')
  expect(iframe.getAttribute('srcdoc')).toBe(html)

  // Switch viewport to mobile (390px) and then toggle to source view.
  const mobileBtn = [...host.querySelectorAll<HTMLButtonElement>('[aria-label="预览视口"] button')].find(b => b.textContent === '手机')!
  await act(async () => mobileBtn.click())
  expect(iframe.style.width).toBe('390px')

  const sourceBtn = [...host.querySelectorAll<HTMLButtonElement>('[aria-label="显示方式"] button')].find(b => b.textContent === '源码')!
  await act(async () => sourceBtn.click())
  expect(host.querySelector('iframe.wb-html-frame')).toBeNull()
  expect(host.querySelector('.wb-snippet-code pre')?.textContent).toBe(html)

  // Back button closes the snippet preview and returns to normal files panel.
  await act(async () => host.querySelector<HTMLButtonElement>('.wb-snippet-back')!.click())
  expect(host.querySelector('.wb-snippet')).toBeNull()
})
