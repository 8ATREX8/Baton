import { expect, it } from 'vitest'
import { highlight, highlightLines, langForPath } from './codeHighlight'

it.each([
  ['ts', 'const a = 5'], ['javascript', 'return null'], ['mjs', 'export default 1'], ['tsx', '<Card />'], ['jsx', '<Card />'],
  ['json', '{"key":true}'], ['bash', 'echo $HOME'], ['powershell', 'Get-Item $env:Path'],
  ['python', 'def f():\n  pass'], ['css', '.name { color: #fff; }'], ['scss', '.name { color: #fff; }'], ['html', '<div title="text">'],
  ['xml', '<doc>项</doc>'], ['diff', '@@ -1 +1 @@\n-old\n+new'], ['sql', 'SELECT 1 FROM t'],
  ['yaml', 'name: baton\nenabled: true'], ['markdown', '# Title\n**bold**']
])('preserves %s bytes and assigns at least one colour', (lang, code) => {
  const parts = highlight(code, lang)
  expect(parts.some(p => typeof p !== 'string')).toBe(true)
  expect(parts.map(p => typeof p === 'string' ? p : p.text).join('')).toBe(code)
})

it('keeps unknown languages plain and distinguishes diff additions, removals and hunks', () => {
  for (const lang of ['', 'unrecognized', '__proto__']) expect(highlight('<a>', lang)).toEqual(['<a>'])
  expect(highlight('@@ range\n-removed\n+added', 'diff').filter(p => typeof p !== 'string').map(p => p.ink))
    .toEqual(['keyword','removed','added'])
})

it('maps file paths to lexer keys and preserves multi-line token colours per line', () => {
  expect(langForPath('src/app/Cart.TSX')).toBe('tsx')
  expect(langForPath('scripts\\build.mjs')).toBe('mjs')
  expect(langForPath('.gitignore')).toBe('')
  expect(langForPath('LICENSE')).toBe('')

  const lines = highlightLines('/* line 1\nline 2 */\n\nconst total = 42', 'ts')
  expect(lines).toHaveLength(4)
  expect(lines[0]).toEqual([{ ink: 'comment', text: '/* line 1' }])
  expect(lines[1]).toEqual([{ ink: 'comment', text: 'line 2 */' }])
  expect(lines[2]).toEqual([])
  expect(lines[3].map(p => typeof p === 'string' ? p : p.text).join('')).toBe('const total = 42')
  expect(lines[3].filter(p => typeof p !== 'string')).toEqual([
    { ink: 'keyword', text: 'const' },
    { ink: 'number', text: '42' }
  ])
})
