import { expect, it } from 'vitest'
import type { DiffFile } from '../../shared/types'
import { reviewDiff } from './reviewDiff'

it('keeps binary paths and rename metadata as review evidence', () => {
  const binary: DiffFile = { path: '图片.bin', status: 'A', additions: 0, deletions: 0, patch: '(binary)' }
  const rename: DiffFile = { path: 'new', status: 'R', additions: 0, deletions: 0,
    patch: 'diff --git a/old b/new\nsimilarity index 100%\nrename from old\nrename to new\n' }
  const files = [binary, rename]
  const review = reviewDiff(files, files)
  expect(review.kind).toBe('content')
  expect(review.evidence).toContain('A "图片.bin" (binary)')
  expect(review.evidence).toContain(rename.patch)
})

it('keeps a final LF hidden by Git even when another hunk in that file survives', () => {
  const edit = '@@ -1 +1 @@\n-before\n+after\r\n'
  const file: DiffFile = { path: 'mixed.txt', status: 'M', additions: 2, deletions: 2,
    patch: edit + '@@ -10 +10 @@\n-last\n\\ No newline at end of file\n+last\r\n' }
  const review = reviewDiff([file], [{ ...file, patch: edit }])
  expect(review.evidence).toContain('-before\n+after\n')
  expect(review.evidence).toContain('"mixed.txt"：文件末尾新增换行')
})
