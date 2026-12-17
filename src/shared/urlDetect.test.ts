import { expect, it } from 'vitest'
import { discussionUrls } from './urlDetect'

it('extracts distinct HTTP sources and removes prose punctuation while preserving balanced paths', () => {
  expect(discussionUrls('见 https://a.example/文档。https://b.example/wiki/A_(B)), 再见 https://a.example/文档】'))
    .toEqual(['https://a.example/%E6%96%87%E6%A1%A3', 'https://b.example/wiki/A_(B)'])
})
it('ignores inline examples, fenced blocks, local paths and non-web schemes', () => {
  const question = ['示例 `https://inline.example` 和 ``code ` https://long.example``',
    '~~~~md','https://hidden.example','~~~','https://still-hidden.example','~~~~',
    '```ts','https://fenced.example','```',
    'C:\\site\\doc.md file:///tmp/https://local.example ftp://example.org/share javascript:void(0)',
    '[实际链接](http://public.example/doc)！'].join('\n')
  expect(discussionUrls(question)).toEqual(['http://public.example/doc'])
})
