import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { CHAT_ATTACHMENT_LIMITS as limits, type AttachmentInput, type JobInfo } from '../shared/types'
import { checkedAttachmentInputs } from '../shared/attachments'
import { AttachmentStore, prepareAttachments, readPickedAttachments } from './attachments'

let root: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'baton-attachments-')) })
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

it('bounds picker and IPC payloads, denies renderer paths and checks raster signatures', async () => {
  const note = { name: '说明.md', data: Buffer.from('资料') }
  for (const name of ['../outside', 'dir\\file', 'C:secret', 'NUL.txt', 'COM¹.pdf', 'CONIN$', 'a\nb', 'x.'.repeat(128), '']) {
    expect(() => prepareAttachments([{ ...note, name }])).toThrow('文件名')
  }
  expect(() => prepareAttachments([{ name: 'secret', path: root } as unknown as AttachmentInput])).toThrow('文件内容')
  expect(() => prepareAttachments([{ ...note, mimeType: 'image/png' }])).toThrow('不符')
  expect(() => prepareAttachments([{ ...note, name: 'image.jpg' }])).toThrow('不符')
  for (const sourceUrl of ['file:///local', 'https://user:password@docs.example/', 'broken', 'https://docs.example/\nextra']) {
    expect(() => checkedAttachmentInputs([{ ...note, sourceUrl }])).toThrow('来源网址')
  }
  expect(() => prepareAttachments(Array(9).fill(note))).toThrow('8')
  expect(() => prepareAttachments([{ ...note, data: Buffer.alloc(limits.fileBytes + 1) }])).toThrow('5 MiB')
  const large = Buffer.alloc(limits.fileBytes)
  expect(() => prepareAttachments(Array(4).fill({ ...note, data: large }))).toThrow('16 MiB')
  const [slice] = checkedAttachmentInputs([{ ...note, data: large.subarray(12, 14) }])
  expect(slice.data.buffer.byteLength).toBe(2)
  const original = new Uint8Array([65])
  const [snapshot] = checkedAttachmentInputs([{ name: 'a.txt', data: original }])
  original[0] = 66
  expect(snapshot.data[0]).toBe(65)
  await expect(readPickedAttachments(Array(9).fill('unused'))).rejects.toThrow('8')
  await expect(readPickedAttachments([root])).rejects.toThrow('普通文件')
  const path = join(root, 'large')
  writeFileSync(path, Buffer.alloc(limits.fileBytes + 1))
  await expect(readPickedAttachments([path])).rejects.toThrow('5 MiB')
})

it.each([
  ['photo.png', '89504e470d0a1a0a', 'image/png'],
  ['photo.jpeg', 'ffd8ffe0', 'image/jpeg'],
  ['photo.gif', '474946383961', 'image/gif'],
  ['photo.webp', '524946460400000057454250', 'image/webp'],
  ['document.PDF', '255044462d312e37', 'application/pdf']
])('checks the signature against both the filename and the declared type for %s', (name, hex, mime) => {
  const data = Buffer.from(hex, 'hex')
  expect(prepareAttachments([{ name, data, mimeType: mime }])[0].mimeType).toBe(mime)
  expect(prepareAttachments([{ name: 'clipboard', data }])[0].mimeType).toBe(mime)
  const other = mime === 'image/png' ? ['document.pdf', 'application/pdf'] : ['photo.png', 'image/png']
  expect(() => prepareAttachments([{ name: other[0], data }])).toThrow('不符')
  expect(() => prepareAttachments([{ name, data, mimeType: other[1] }])).toThrow('不符')
  expect(() => prepareAttachments([{ name, data: Buffer.from('invalid') }])).toThrow('不符')
})

it('enforces the total picker budget from real file sizes', async () => {
  const data = Buffer.alloc(limits.fileBytes)
  const paths = Array.from({ length: 4 }, (_, i) => {
    const path = join(root, i + '.bin')
    writeFileSync(path, data)
    return path
  })
  await expect(readPickedAttachments(paths)).rejects.toThrow('16 MiB')
})

it('isolates identical attachment ids across turns and conversations during reads and cleanup', async () => {
  const store = new AttachmentStore(root)
  const jobs = [
    { id: 'first', conversationId: 'one' }, { id: 'second', conversationId: 'one' }, { id: 'first', conversationId: 'two' }
  ].map(turn => {
    const input = { name: 'same.txt', data: Buffer.from(turn.conversationId + '/' + turn.id) }
    return { ...turn, attachments: store.save(turn, prepareAttachments([input])) } as JobInfo
  })
  store.remove(jobs[0])
  await expect(store.read(jobs[0], '1')).rejects.toThrow('找不到')
  for (const job of jobs.slice(1)) expect((await store.read(job, '1')).toString()).toBe(job.conversationId + '/' + job.id)
  expect(() => store.remove({ id: '../second', conversationId: 'one' })).toThrow('目录')
})

it('bounds model reads of persisted attachment lists and checks the stored bytes again', async () => {
  const store = new AttachmentStore(root)
  const job = { id: 'saved' } as JobInfo
  const data = Buffer.alloc(limits.fileBytes)
  data.write('%PDF-1.7')
  const metadata = store.save(job, prepareAttachments([{ name: 'report.pdf', data }]))
  job.attachments = Array(limits.count + 1).fill(metadata[0])
  await expect(store.readAll(job)).rejects.toThrow('8')
  job.attachments = Array(4).fill(metadata[0])
  await expect(store.readAll(job)).rejects.toThrow('16 MiB')
  job.attachments = metadata
  data.fill(0, 0, 8)
  writeFileSync(join(root, 'attachments', job.id, job.id, '1'), data)
  await expect(store.readAll(job)).rejects.toThrow('不符')
})
