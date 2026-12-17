import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
// @ts-expect-error The standalone Node CLI has no TypeScript declaration file.
import { isNoticeFile, verifyNotices } from './release-notices.mjs'

const notices = readFileSync('THIRD_PARTY_NOTICES.md', 'utf8').replace(/\r\n/g, '\n')
// Unit tests run before the production build. Use the installed Mermaid package.
const verify = (text: string) => verifyNotices(text, ['node_modules/mermaid/dist/mermaid.core.mjs'])

it('recognizes notice families regardless of case, separators and suffix', () => {
  for (const name of [
    'LICENSE-MPL', 'licence.rst', 'NOTICE.txt', 'COPYING.LESSER', 'THIRD_PARTY_NOTICES',
    'Third-Party-Notices.md', 'third party licenses.txt', 'copyright', 'PATENTS-2.0'
  ]) expect(isNoticeFile(name), name).toBe(true)
  expect(isNoticeFile('README.md')).toBe(false)
})

it('requires Mermaid’s complete Pele attribution and the upstream FastDom copyright', () => {
  expect(() => verify(notices.replace(/\n/g, '\r\n'))).not.toThrow()
  expect(() => verify(notices.replace('kepano', ''))).toThrow(/THIRD_PARTY_NOTICES for mermaid/)
  expect(() => verify(notices.replace('L28, L68', 'L28'))).toThrow(/THIRD_PARTY_NOTICES for mermaid/)
  expect(() => verify(notices.replace('2016 Wilson Page', '2017 Wilson Page'))).toThrow(/fastdom/)
})

it('rejects placeholder text for every embedded notice and changes to reserved font names', () => {
  const runtime = notices.split('## Runtime, embedded code and assets')[1].split('## Fonts and artwork')[0]
  const ids = new Set(runtime.match(/\bL\d+\b/g))
  expect(ids.has('L60')).toBe(true)
  for (const id of ids) {
    const start = notices.indexOf('### ' + id + '\n\n~~~~text\n')
    const end = notices.indexOf('\n~~~~\n', start)
    expect(start).toBeGreaterThan(0)
    expect(end).toBeGreaterThan(start)
    const tampered = notices.slice(0, start) + '### ' + id + '\n\n~~~~text\nplaceholder' + notices.slice(end)
    expect(() => verify(tampered), id).toThrow(/Review embedded notice/)
  }
  expect(() => verify(notices.replace('KaTeX_AMS, ', ''))).toThrow(/font attribution/)
})
