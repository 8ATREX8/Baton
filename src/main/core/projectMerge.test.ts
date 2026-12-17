import { describe, expect, it } from 'vitest'
import type { LocalFileState } from '../../shared/types'
import { groupLocalChanges, parseDiffTree, parseMergeTree, parsePorcelain, pathsCollide } from './projectMerge'

const zero = '0'.repeat(40), base = '1'.repeat(40), next = '2'.repeat(40)
const z = (...fields: string[]) => fields.join('\0') + '\0'

describe('project merge evidence from NUL-delimited Git output', () => {
  it('keeps paths verbatim and consumes both fields for staged renames and copies', () => {
    const files = parsePorcelain(z(
      'R  新 name.ts', 'old name.ts', 'C  copied.ts', '源 文件.ts', ' M keep.ts', ' D removed.ts',
      ' T kind.ts', '?? untracked file', ' A intent.ts', 'MM partial.ts', 'A  added.ts', 'D  staged deletion'
    ), z('cached only.ts', 'partial.ts'))
    const file = (path: string) => files.find(row => row.path === path)
    expect(file('新 name.ts')).toMatchObject({status:'renamed', originalPath:'old name.ts', staged:true})
    expect(file('copied.ts')).toMatchObject({status:'copied', originalPath:'源 文件.ts', staged:true})
    expect(file('keep.ts')).toMatchObject({status:'modified'})
    expect(file('removed.ts')).toMatchObject({status:'deleted'})
    expect(file('kind.ts')).toMatchObject({status:'type-changed'})
    expect(file('untracked file')).toMatchObject({status:'untracked'})
    for (const path of ['keep.ts','removed.ts','kind.ts','untracked file']) expect(file(path)?.staged).not.toBe(true)
    for (const path of ['intent.ts','partial.ts','added.ts','staged deletion','cached only.ts']) expect(file(path)?.staged).toBe(true)
    expect(files.filter(row => row.path === 'partial.ts')).toHaveLength(1)
    expect(file('old name.ts')).toBeUndefined()
    expect(file('源 文件.ts')).toBeUndefined()
  })

  it.each(['UU','UD','DU','AA','DD','AU','UA'])('identifies unmerged state %s', xy => {
    expect(parsePorcelain(z(xy + ' conflicting file'))).toMatchObject([{path:'conflicting file',status:'unmerged'}])
  })

  it('reads actual raw A/M/D/T changes including both sides of a rename and gitlink modes', () => {
    const raw = z(
      ':100644 000000 ' + base + ' ' + zero + ' D', '旧 文件',
      ':000000 100644 ' + zero + ' ' + base + ' A', '新 文件',
      ':160000 160000 ' + base + ' ' + next + ' M', 'modules/sub',
      ':100644 120000 ' + base + ' ' + next + ' T', 'switch-kind'
    )
    expect(parseDiffTree(raw)).toEqual([
      {path:'旧 文件',action:'D',oldMode:'100644',newMode:'000000'},
      {path:'新 文件',action:'A',oldMode:'000000',newMode:'100644'},
      {path:'modules/sub',action:'M',oldMode:'160000',newMode:'160000'},
      {path:'switch-kind',action:'T',oldMode:'100644',newMode:'120000'}
    ])
    expect(parseDiffTree('')).toEqual([])
  })

  it('separates the merged tree ID from distinct conflict paths without splitting names on whitespace', () => {
    expect(parseMergeTree(z(next))).toEqual({tree:next,conflicts:[]})
    expect(parseMergeTree(z(next, 'two words.ts', '中文\nname.ts'))).toEqual({tree:next,conflicts:['two words.ts','中文\nname.ts']})
  })
})

describe('project merge blockers', () => {
  it.each([
    ['a','a',false,true], ['a','a/b',false,true], ['a/b','a',false,true],
    ['a','abc/b',false,false], ['a/b','a/c',false,false], ['A.ts','a.ts',false,false],
    ['a/B','A',true,true], ['lib\\x','LIB/x',true,true]
  ] as const)('compares %s and %s with ignorecase=%s', (left, right, ignoreCase, result) => {
    expect(pathsCollide(left,right,ignoreCase)).toBe(result)
  })

  it('groups staged, colliding and preserved local files without flagging sibling or textual prefixes', () => {
    const local: LocalFileState[] = [
      {path:'staged.txt',status:'modified',staged:true}, {path:'SRC',status:'untracked'},
      {path:'src-other',status:'modified'}, {path:'other.txt',status:'deleted'}
    ]
    const {blockers, preservedFiles} = groupLocalChanges(local, [{path:'src/app.ts',action:'A',oldMode:'000000',newMode:'100644'}], true)
    expect(blockers.map(group => group.reason).sort()).toEqual(['path-overlap','staged-changes'])
    const staged = blockers.find(group => group.reason === 'staged-changes')
    expect(staged?.items).toEqual(expect.arrayContaining([expect.objectContaining({path:'staged.txt'})]))
    expect(blockers.find(group => group.reason === 'path-overlap')?.items[0]).toMatchObject({action:'A'})
    expect(preservedFiles.map(f => f.path).sort()).toEqual(['other.txt','src-other'])
  })
})
