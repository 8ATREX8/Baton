import { expect, it } from 'vitest'
import { imageSource, isMathBlock, isMermaidBlock, isSvgBlock, parseBlocks, parseInline, previewKindForBlock } from './markdown'
import { checkedImage, imageTypeForName, isSvgSource, rasterType } from './media'

it('parses images separately from links, with angle-bracket targets and ignored titles', () => {
  expect(parseInline('看 ![流程图](docs/flow.png "标题") 和 [说明](docs/a.md)')).toEqual([
    '看 ', { image: '流程图', url: 'docs/flow.png' }, ' 和 ', { link: ['说明'], url: 'docs/a.md' }
  ])
  expect(parseInline('![](<my pics/图 1.png>)**粗**`![no](x.png)`')).toEqual([
    { image: '', url: 'my pics/图 1.png' }, { bold: ['粗'] }, { code: '![no](x.png)' }
  ])
})

it('classifies image addresses without ever treating a remote or invented address as local', () => {
  expect(imageSource('docs/flow.png')).toEqual({ kind: 'local', path: 'docs/flow.png' })
  expect(imageSource('./docs\\%E5%9B%BE.png')).toEqual({ kind: 'local', path: 'docs/图.png' })
  expect(imageSource('https://example.com/a.png')).toEqual({ kind: 'remote', url: 'https://example.com/a.png' })
  expect(imageSource('HTTP://example.com/a.png').kind).toBe('remote')
  for (const url of ['sandbox:/mnt/data/chart.png', 'file:///C:/a.png', 'C:\\Users\\a.png', '/etc/a.png', '\\\\server\\a.png',
    '../outside.png', 'docs/../../x.png', 'baton:unsaved-image', 'a.png?raw=1', 'javascript:alert(1)', '%E0%A4%A.png', 'data:text/html;base64,PGI+'])
    expect(imageSource(url), url).toEqual({ kind: 'unsaved', url })
  expect(imageSource('data:image/PNG;base64,iVBO Rw0K\nGgo=')).toEqual({ kind: 'data', mimeType: 'image/png', base64: 'iVBORw0KGgo=' })
})

it('recognizes SVG documents in fenced blocks and leaves other code alone', () => {
  const drawing = '<?xml version="1.0"?>\n<!-- a -->\n<svg viewBox="0 0 1 1"><circle r="1"/></svg>'
  const [block] = parseBlocks('```svg\n' + drawing + '\n```')
  expect(block).toEqual({ kind: 'code', lang: 'svg', text: drawing })
  expect(isSvgBlock('svg', drawing)).toBe(true)
  expect(isSvgBlock('', '<svg>')).toBe(true)
  expect(isSvgBlock('xml', '<?xml version="1.0"?><svg/>')).toBe(true)
  expect(isSvgBlock('html', drawing)).toBe(false)
  expect(isSvgBlock('svg', '<div><svg></svg></div>')).toBe(false)
  expect(isSvgSource('<svg>' + 'x'.repeat(1024 * 1024))).toBe(false)
})

it('checks image bytes by their header and refuses a name that disagrees', () => {
  const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0])
  const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0])
  const gif = new TextEncoder().encode('GIF89a...')
  const webp = new TextEncoder().encode('RIFF\0\0\0\0WEBPVP8 ')
  expect([png, jpeg, gif, webp].map(rasterType)).toEqual(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])
  expect(rasterType(new TextEncoder().encode('<svg/>'))).toBeUndefined()
  expect(imageTypeForName('A.JPG')).toBe('image/jpeg')
  expect(imageTypeForName('a.svg')).toBe('image/svg+xml')
  expect(imageTypeForName('a.bmp')).toBeUndefined()
  expect(checkedImage('a.jpeg', jpeg)).toBe('image/jpeg')
  expect(() => checkedImage('a.png', jpeg)).toThrow('图片内容与文件类型不符')
  expect(() => checkedImage('a.txt', png)).toThrow('只能预览')
  expect(checkedImage('a.svg', new TextEncoder().encode('<svg/>'))).toBe('image/svg+xml')
  expect(() => checkedImage('a.svg', png)).toThrow('SVG 文件不是有效的 UTF-8 文本')
})

it('reads GFM tables with alignment, escaped pipes and pipes inside code, padding short rows', () => {
  const source = [
    '| 步骤 | 耗时 | 说明 |', '| :--- | ---: | :---: |',
    '| 读取配置 | 3 ms | `a|b` |', '| 打开数据库 | 180 ms |', '| 管道 \\| 字符 | 1 ms | 多余 | 被丢弃 |', '', '之后的段落'
  ].join('\n')
  expect(parseBlocks(source)).toEqual([
    { kind: 'table', header: ['步骤', '耗时', '说明'], align: ['left', 'right', 'center'], rows: [
      ['读取配置', '3 ms', '`a|b`'], ['打开数据库', '180 ms', ''], ['管道 | 字符', '1 ms', '多余']] },
    { kind: 'para', text: '之后的段落' }
  ])
})

it('lets a table follow a paragraph line and leaves pipes that are not tables alone', () => {
  expect(parseBlocks('结果如下：\n| a | b |\n| - | - |\n| 1 | 2 |')).toEqual([
    { kind: 'para', text: '结果如下：' },
    { kind: 'table', header: ['a', 'b'], align: [undefined, undefined], rows: [['1', '2']] }
  ])
  // No delimiter row, or one with a different column count: still plain text.
  expect(parseBlocks('a | b\nc | d')).toEqual([{ kind: 'para', text: 'a | b\nc | d' }])
  expect(parseBlocks('a | b\n---')).toEqual([{ kind: 'para', text: 'a | b' }, { kind: 'rule' }])
  // A table ends at the next block.
  expect(parseBlocks('| a |\n| --- |\n| 1 |\n- 项目').map(b => b.kind)).toEqual(['table', 'list'])
})

it('keeps snake case and code literal while recognizing emphasis and deletions', () => {
  expect(parseInline('foo_bar_baz *斜* ~~旧 *值*~~')).toEqual(['foo_bar_baz ', { italic: ['斜'] }, ' ', { strike: ['旧 ', { italic: ['值'] }] }])
  expect(parseInline('`*plain* ~~old~~` <script>')).toEqual([{ code: '*plain* ~~old~~' }, ' <script>'])
  expect(parseInline('2 * 3 * 4')).toEqual(['2 * 3 * 4'])
})

it('nests mixed lists and keeps task state, continuation lines and ordered starts', () => {
  expect(parseBlocks('- [x] 总项\n  3. 内层\n    - [ ] 检查\n  4. 后续\n    接续行\n- 最后')).toEqual([{
    kind: 'list', ordered: false, start: 1, items: [{ checked: true, text: '总项', children: [{
      kind: 'list', ordered: true, start: 3, items: [{ text: '内层', children: [{
        kind: 'list', ordered: false, start: 1, items: [{ checked: false, text: '检查' }]
      }] }, { text: '后续\n接续行' }]
    }] }, { text: '最后' }]
  }])
})

it('parses display math blocks ($$ and \\[...\\]) and leaves unclosed fences as paragraphs', () => {
  const source = [
    '先看单行：',
    '$$E = mc^2$$',
    '',
    '$$',
    '\\int_0^1 x^2 \\, dx = \\frac{1}{3}',
    '$$',
    '\\[ a^2 + b^2 = c^2 \\]',
    '\\[',
    '\\sum_{i=1}^{n} i',
    '\\]',
    '$$',
    '未闭合的文本'
  ].join('\n')
  expect(parseBlocks(source)).toEqual([
    { kind: 'para', text: '先看单行：' },
    { kind: 'math', text: 'E = mc^2' },
    { kind: 'math', text: '\\int_0^1 x^2 \\, dx = \\frac{1}{3}' },
    { kind: 'math', text: 'a^2 + b^2 = c^2' },
    { kind: 'math', text: '\\sum_{i=1}^{n} i' },
    { kind: 'para', text: '$$\n未闭合的文本' }
  ])
})

it('parses inline math ($...$ and \\(...\\)) without mistaking currency or code spans for math', () => {
  expect(parseInline('行内公式 $a^2 + b^2 = c^2$ 和 \\(O(n \\log n)\\)')).toEqual([
    '行内公式 ', { math: 'a^2 + b^2 = c^2' }, ' 和 ', { math: 'O(n \\log n)' }
  ])
  expect(parseInline('变量 $x$ 与 $f(x) = x + 1$，结束')).toEqual([
    '变量 ', { math: 'x' }, ' 与 ', { math: 'f(x) = x + 1' }, '，结束'
  ])
  expect(parseInline('金额 \\$20 和公式 $x^2 + 1$')).toEqual([
    '金额 $20 和公式 ', { math: 'x^2 + 1' }
  ])
  // Currency and shell variables stay plain text or code.
  expect(parseInline('价格 $20 到 $100 之间')).toEqual(['价格 $20 到 $100 之间'])
  expect(parseInline('价格 $20，税费 $5。')).toEqual(['价格 $20，税费 $5。'])
  expect(parseInline('区间 $20/$30 和 $ 5 $')).toEqual(['区间 $20/$30 和 $ 5 $'])
  expect(parseInline('环境变量 `$PATH` 和 `$HOME`')).toEqual([
    '环境变量 ', { code: '$PATH' }, ' 和 ', { code: '$HOME' }
  ])
})

it('identifies mermaid, math, and previewable fenced blocks accurately', () => {
  expect(isMermaidBlock('mermaid')).toBe(true)
  expect(isMermaidBlock('MERMAID')).toBe(true)
  expect(isMermaidBlock('ts')).toBe(false)
  expect(isMathBlock('math')).toBe(true)
  expect(isMathBlock('latex')).toBe(true)
  expect(isMathBlock('tex')).toBe(true)
  expect(isMathBlock('text')).toBe(false)

  expect(previewKindForBlock('html', '<div>hi</div>')).toBe('html')
  expect(previewKindForBlock('htm', '<p>ok</p>')).toBe('html')
  expect(previewKindForBlock('svg', '<svg><rect/></svg>')).toBe('svg')
  expect(previewKindForBlock('mermaid', 'graph TD; A-->B')).toBe('mermaid')
  expect(previewKindForBlock('markdown', '# hi')).toBe('markdown')
  expect(previewKindForBlock('md', '- item')).toBe('markdown')
  expect(previewKindForBlock('ts', 'const a = 1')).toBeUndefined()
  expect(previewKindForBlock('html', '   ')).toBeUndefined()
})
