import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import type { JobInfo } from '../shared/types'
import { AttachmentStore, prepareAttachments, readPickedAttachments } from './attachments'

let root: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'baton-attachments-')) })
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

it('rejects traversals, linked ancestors and hard links returned by the picker before handing bytes to IPC', async () => {
  const folder = join(root, 'actual')
  mkdirSync(folder)
  const source = join(folder, 'note.txt')
  writeFileSync(source, 'picked content')
  symlinkSync(folder, join(root, 'alias'), process.platform === 'win32' ? 'junction' : 'dir')
  await expect(readPickedAttachments([join(root, 'alias', 'note.txt')])).rejects.toThrow('链接')
  await expect(readPickedAttachments([folder + '/../actual/note.txt'])).rejects.toThrow('路径')
  linkSync(source, join(root, 'copy.txt'))
  await expect(readPickedAttachments([source])).rejects.toThrow('普通文件')
})

it('resolves only files owned by the selected turn, rejects hard links and removes partial writes', async () => {
  const store = new AttachmentStore(root)
  const input = { name: '说明.md', data: Buffer.from('private') }
  const contents = prepareAttachments([input, input])
  const job = { id: 'turn', conversationId: 'chat' } as JobInfo
  job.attachments = store.save(job, contents)
  const dir = join(root, 'attachments', 'chat', 'turn')
  expect(job.attachments.map(a => a.id)).toEqual(['1', '2'])
  expect(job.attachments[0]).not.toHaveProperty('data')
  await expect(store.read(job, '../1')).rejects.toThrow('找不到')
  await expect(store.read({ ...job, id: 'absent' }, '1')).rejects.toThrow()
  await expect(store.read({ ...job, deletedAt: 1 }, '1')).rejects.toThrow('找不到')
  const other = join(root, 'other.txt')
  writeFileSync(other, 'outside')
  rmSync(join(dir, '1'))
  linkSync(other, join(dir, '1'))
  await expect(store.read(job, '1')).rejects.toThrow('普通文件')
  store.remove(job)
  expect(readFileSync(other, 'utf8')).toBe('outside')
  expect(existsSync(dir)).toBe(false)
  expect(() => store.save(job, [contents[0], contents[0]])).toThrow()
  expect(existsSync(dir)).toBe(false)
  expect(() => store.save(job, [{ ...contents[0], id: '../unowned' }])).toThrow('编号')
  expect(existsSync(join(root, 'attachments', 'chat', 'unowned'))).toBe(false)
})

it('does not save or clean through a linked conversation directory', () => {
  const outside = join(root, 'other')
  mkdirSync(outside)
  mkdirSync(join(root, 'attachments'))
  symlinkSync(outside, join(root, 'attachments', 'chat'), process.platform === 'win32' ? 'junction' : 'dir')
  const store = new AttachmentStore(root), job = { id: 'turn', conversationId: 'chat' }
  const contents = prepareAttachments([{ name: 'note', data: Buffer.from('x') }])
  expect(() => store.save(job, contents)).toThrow('目录')
  expect(() => store.remove(job)).toThrow('目录')
  expect(existsSync(join(outside, job.id))).toBe(false)
})
