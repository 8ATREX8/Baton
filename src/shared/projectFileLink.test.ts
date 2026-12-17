import { expect, it } from 'vitest'
import { projectFileLink } from './projectFileLink'

it('opens literal repository files and ordered source ranges', () => {
  expect(projectFileLink('docs/开发日志.md')).toEqual({path:'docs/开发日志.md'})
  expect(projectFileLink('./README.md')).toEqual({path:'README.md'})
  expect(projectFileLink('a.ts#L10')).toEqual({path:'a.ts',startLine:10,endLine:10})
  expect(projectFileLink('src/a.ts#L10-L20')).toEqual({path:'src/a.ts',startLine:10,endLine:20})
})
it.each(['../a','a/../b','/src/a','//host/a','C:/a','C:a','a\\b','\\\\host\\a','a\u0000b','a\nb',
  '.git/config','a/CON.txt','a/%2e%2e/b','https://example.test','data:text/plain,x','file:///a',
  'src//a','a#L0','a#L20-L10','a#L4-L99999999999999999','a#bad','a#L2#L3'])('rejects %j', path => {
  expect(projectFileLink(path)).toBeUndefined()
})
