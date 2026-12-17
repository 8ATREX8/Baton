import { expect, it } from 'vitest'
import type { TaskEvent } from '../../shared/types'
import { collectReferences, normalizeRepoPath, textTargets, toolTargets } from './fileReferences'
import { toolSummary } from './views'
import { steps } from './activity'

const roots = ['C:\\work\\shop', 'C:/Users/me/AppData/Roaming/baton/worktrees/shop-1a2b/261121-abc']

it('normalizes paths to the repository', () => {
  expect(normalizeRepoPath('C:\\work\\shop\\src\\app.ts', roots)).toBe('src/app.ts')
  expect(normalizeRepoPath('c:/WORK/shop/README.md', roots)).toBe('README.md')
  expect(normalizeRepoPath('C:/Users/me/AppData/Roaming/baton/worktrees/shop-1a2b/261121-abc/src/store.ts', roots)).toBe('src/store.ts')
  expect(normalizeRepoPath('C:/Users/other/AppData/Roaming/baton/worktrees/x-1/261120-p1-a1/docs/a.md', roots)).toBe('docs/a.md')
  expect(normalizeRepoPath('./src/store.ts:120', roots)).toBe('src/store.ts')
  expect(normalizeRepoPath('src/store.ts:120:4', roots)).toBe('src/store.ts')
  expect(normalizeRepoPath('src/store.ts#L10-L20', roots)).toBe('src/store.ts')
  expect(normalizeRepoPath('`src/store.ts`。', roots)).toBe('src/store.ts')
  expect(normalizeRepoPath('D:/elsewhere/secret.txt', roots)).toBeUndefined()
  expect(normalizeRepoPath('../outside.ts', roots)).toBeUndefined()
  expect(normalizeRepoPath('src/../../x.ts', roots)).toBeUndefined()
  expect(normalizeRepoPath('https://x.test/a.ts', roots)).toBeUndefined()
})

it('reads targets from path and search tools, in either casing', () => {
  expect(toolTargets({ kind: 'tool', name: 'read_file', detail: 'src/a.ts' })).toEqual(['src/a.ts'])
  expect(toolTargets({ kind: 'tool', name: 'view_file', detail: '{"AbsolutePath":"C:/work/shop/b.ts"}' })).toEqual(['C:/work/shop/b.ts'])
  expect(toolTargets({ kind: 'tool', name: 'Grep', detail: '{"pattern":"x","path":"src/main"}' })).toEqual([])
  expect(toolTargets({ kind: 'tool', name: 'Grep', detail: '{"pattern":"x","path":"src/main/store.ts"}' })).toEqual(['src/main/store.ts'])
  expect(toolTargets({ kind: 'tool', name: 'read_file', detail: '' })).toEqual([])
  expect(toolTargets({ kind: 'tool', name: 'run_command', detail: '{"CommandLine":"type a.ts"}' })).toEqual([])
})

it('finds paths an answer names', () => {
  expect(textTargets('参考 `src/main/jobs/store.ts:120` 和 [settings.ts](src/main/settings.ts)，见 https://x.test/a/b.ts')).toEqual(
    ['src/main/settings.ts', 'src/main/jobs/store.ts:120'])
  expect(textTargets('版本 v1.2 和 e.g. 都不是路径，jobs.json 没有目录也不算')).toEqual([])
})

it('dedupes by path and records who read or cited it', () => {
  const ev = (detail: string, name = 'read_file'): TaskEvent => ({ taskId: 't', ts: 0, event: { kind: 'tool', name, detail } })
  const refs = collectReferences([
    { label: 'Astra', events: [ev('C:\\work\\shop\\src\\store.ts'), ev('')], texts: ['改 `src/store.ts:12`'] },
    { label: 'Sol', events: [ev('src/settings.ts', 'Read')], texts: ['见 ./src/store.ts 与 ../secret/a.ts'] }
  ], roots)
  expect(refs).toEqual([
    { path: 'src/settings.ts', by: ['Sol'], read: true, cited: false },
    { path: 'src/store.ts', by: ['Astra', 'Sol'], read: true, cited: true }
  ])
})

it('shows Chinese verbs and 路径未记录 for path tools from older runs', () => {
  expect(toolSummary('', 'read_file')).toBe('路径未记录')
  expect(toolSummary('{"AbsolutePath":"C:\\\\work\\\\shop\\\\src\\\\app.ts"}')).toBe('app.ts')
  expect(toolSummary('{"Path":"docs/guide.md"}')).toBe('guide.md')
  const s = steps([
    { taskId: 't', ts: 0, event: { kind: 'tool', name: 'read_file', detail: '' } },
    { taskId: 't', ts: 1, event: { kind: 'tool', name: 'list_files', detail: 'src' } },
    { taskId: 't', ts: 2, event: { kind: 'tool', name: 'run_command', detail: '{"CommandLine":"git status"}' } },
    { taskId: 't', ts: 3, event: { kind: 'tool', name: 'edit_file', detail: 'src/a.ts' } },
    { taskId: 't', ts: 4, event: { kind: 'tool', name: 'write_file', detail: 'b.md' } }
  ])
  expect(s.map(x => x.verb + ' ' + x.text)).toEqual(['读取 路径未记录', '列出文件 src', '运行命令 git status', '修改 src/a.ts', '写入 b.md'])
})
