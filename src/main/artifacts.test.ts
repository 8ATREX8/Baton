import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, expect, it } from 'vitest'
import type { JobInfo } from '../shared/types'
import { ArtifactStore, harvestOutputs, OUTPUT_LIMITS, outputType } from './artifacts'

// Plain file-system cases inside the worker's temp folder; no process is started.
const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')
const pdf = Buffer.concat([Buffer.from('%PDF-1.7\n%'), Buffer.from([0xe2, 0xe3, 0x00])])
const docx = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('word/document.xml')])
let root: string, worktree: string, outputs: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'artifacts-'))
  worktree = join(root, 'worktree')
  outputs = join(worktree, '.baton-outputs')
  mkdirSync(outputs, { recursive: true })
})

it('detects delivered types from their headers, never from the name alone', () => {
  expect(outputType('a.png', png)).toBe('image/png')
  expect(outputType('a.jpg', png)).toBe('image/png')
  expect(outputType('fake.png', Buffer.from('not an image'))).toBe('text/plain')
  expect(outputType('a.pdf', pdf)).toBe('application/pdf')
  expect(outputType('a.docx', docx)).toBe('application/vnd.openxmlformats-officedocument.wordprocessingml.document')
  expect(outputType('a.docx', Buffer.from('MZ\0'))).toBe('application/octet-stream')
  expect(outputType('a.svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBe('image/svg+xml')
  expect(outputType('a.svg', Buffer.from('<html><script></script></html>'))).toBe('text/plain')
  expect(outputType('表.csv', Buffer.from('a,b\n1,2\n'))).toBe('text/csv')
})

it('collects nested files and removes the folder from the worktree', async () => {
  mkdirSync(join(outputs, '图'))
  writeFileSync(join(outputs, '报告.pdf'), pdf)
  writeFileSync(join(outputs, '图', 'chart.png'), png)
  writeFileSync(join(worktree, 'keep.txt'), 'project file')
  const { files, skipped } = await harvestOutputs(worktree)
  // UTF-16 order puts 图 before 报 regardless of the Windows locale.
  expect(files.map(f => [f.name, f.path, f.mimeType, f.data.length])).toEqual([
    ['chart.png', '.baton-outputs/图/chart.png', 'image/png', png.length],
    ['报告.pdf', '.baton-outputs/报告.pdf', 'application/pdf', pdf.length]
  ])
  expect(skipped).toEqual([])
  expect(existsSync(outputs)).toBe(false)
  expect(readFileSync(join(worktree, 'keep.txt'), 'utf8')).toBe('project file')
  expect(await harvestOutputs(worktree)).toEqual({ files: [], skipped: [] })
})

it('enforces the per-turn count, the per-file size and the total size', async () => {
  for (let i = 1; i <= 4; i++) writeFileSync(join(outputs, i + '.bin'), Buffer.alloc(i * 10))
  const counted = await harvestOutputs(worktree, { count: 2, fileBytes: 100, totalBytes: 1000 })
  expect(counted.files.map(f => f.name)).toEqual(['1.bin', '2.bin'])
  expect(counted.skipped).toEqual(['3.bin：每轮最多保存 20 个文件', '4.bin：每轮最多保存 20 个文件'])

  mkdirSync(outputs)
  for (let i = 1; i <= 4; i++) writeFileSync(join(outputs, i + '.bin'), Buffer.alloc(i * 10))
  const sized = await harvestOutputs(worktree, { count: 20, fileBytes: 30, totalBytes: 50 })
  expect(sized.files.map(f => f.name)).toEqual(['1.bin', '2.bin'])
  expect(sized.skipped).toEqual(['3.bin：超过本轮合计 64 MiB 上限', '4.bin：超过单个文件 25 MiB 上限'])
  expect(OUTPUT_LIMITS).toEqual({ count: 20, fileBytes: 25 * 1024 * 1024, totalBytes: 64 * 1024 * 1024 })
})

it('never follows links, hard links or a linked output folder out of the worktree', async () => {
  const secret = join(root, 'secret')
  mkdirSync(secret)
  writeFileSync(join(secret, 'key.txt'), 'private')
  symlinkSync(secret, join(outputs, 'escape'), 'junction')
  writeFileSync(join(root, 'outside.txt'), 'outside')
  linkSync(join(root, 'outside.txt'), join(outputs, 'hard.txt'))
  writeFileSync(join(outputs, 'ok.txt'), 'ok')
  const { files, skipped } = await harvestOutputs(worktree)
  expect(files.map(f => f.name)).toEqual(['ok.txt'])
  expect(skipped).toEqual(['escape：不收取链接', 'hard.txt：不收取硬链接或特殊文件'])
  expect(existsSync(outputs)).toBe(false)
  // Removing the folder removed the links, not what they pointed to.
  expect(readFileSync(join(secret, 'key.txt'), 'utf8')).toBe('private')
  expect(readFileSync(join(root, 'outside.txt'), 'utf8')).toBe('outside')

  symlinkSync(secret, outputs, 'junction')
  expect(await harvestOutputs(worktree)).toEqual({ files: [], skipped: ['.baton-outputs 不是普通文件夹'] })
  expect(existsSync(outputs)).toBe(false)
  expect(readdirSync(secret)).toEqual(['key.txt'])
})

it('stores outputs per turn, refuses changed copies and removes them with the turn', async () => {
  const data = join(root, 'data')
  mkdirSync(data)
  const store = new ArtifactStore(data)
  const job = { id: 'turn2', conversationId: 'conv', outputs: undefined } as unknown as JobInfo
  const first = store.save(job, [{ name: '图.png', path: '.baton-outputs/图.png', mimeType: 'image/png', data: png, producer: { agent: 'codex', model: 'm' } }])
  job.outputs = first
  const second = store.save(job, [{ name: '报告.pdf', path: '.baton-outputs/报告.pdf', mimeType: 'application/pdf', data: pdf }])
  job.outputs = [...first, ...second]
  expect(job.outputs.map(o => [o.id, o.name, o.size, o.producer])).toEqual([
    ['1', '图.png', png.length, { agent: 'codex', model: 'm' }], ['2', '报告.pdf', pdf.length, undefined]
  ])
  expect(Buffer.from(await store.read(job, '2')).equals(pdf)).toBe(true)
  await expect(store.read(job, '3')).rejects.toThrow('找不到这个生成文件')
  await expect(store.read(job, '../x')).rejects.toThrow('找不到这个生成文件')
  await expect(store.read(job, '2', 4)).rejects.toThrow('生成文件超过')
  writeFileSync(join(data, 'artifacts', 'conv', 'turn2', '1'), Buffer.from('replaced!!!!!!!!'))
  await expect(store.read(job, '1')).rejects.toThrow('保存的生成文件已改变')
  store.remove(job)
  expect(existsSync(join(data, 'artifacts', 'conv'))).toBe(false)
  expect(() => store.save({ id: '../x', conversationId: 'conv' } as unknown as JobInfo, [{ name: 'a', path: 'a', mimeType: 'text/plain', data: Buffer.from('a') }]))
    .toThrow('产物目录无效')
})
