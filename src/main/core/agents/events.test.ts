import { expect, it } from 'vitest'
import { toolCall, toolPath } from './events'

it('reads the target of path tools whatever the provider calls it', () => {
  expect(toolCall('read_file', { Path: 'C:/work/shop/src/app.ts' })).toEqual({ kind: 'tool', name: 'read_file', detail: 'C:/work/shop/src/app.ts' })
  expect(toolCall('read_file', { AbsolutePath: 'C:\\work\\shop\\README.md' })).toMatchObject({ detail: 'C:\\work\\shop\\README.md' })
  expect(toolCall('edit_file', { TargetFile: 'src/store.ts', CodeEdit: '…' })).toMatchObject({ detail: 'src/store.ts' })
  expect(toolCall('view_file', '{"AbsolutePath":"docs/guide.md","StartLine":1}')).toMatchObject({ detail: 'docs/guide.md' })
  expect(toolCall('Read', { file_path: 'a.ts' })).toMatchObject({ detail: 'a.ts' })
  expect(toolCall('write_file', { file: 'doc.txt', content: 'x' })).toMatchObject({ detail: 'doc.txt' })
  // Still no path recorded: an empty detail, which the activity shows as 路径未记录.
  expect(toolCall('read_file', {})).toMatchObject({ detail: '' })
  // Other tools keep their whole input.
  expect(toolCall('run_command', { CommandLine: 'git status' })).toMatchObject({ detail: '{"CommandLine":"git status"}' })
  expect(toolCall('read_file', 'plain text')).toMatchObject({ detail: 'plain text' })
  expect(toolPath('{broken')).toBeUndefined()
})
