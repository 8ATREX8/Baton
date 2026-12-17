import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { MEDIA_PREVIEW_BYTES } from '../../shared/media'
import { readWorkbenchFile, readWorkbenchMedia } from './workbench'

// Every case runs real Git commands against a fresh repository.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 })

const exec = promisify(execFile)
const git = async (cwd: string, ...args: string[]) => (await exec('git',
  ['-c', 'user.name=Baton', '-c', 'user.email=baton@local', ...args], { cwd, windowsHide: true })).stdout.trim()
const png = (tail: string) => Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'), Buffer.from(tail)])
const svg = '<?xml version="1.0"?>\n<!-- 图 -->\n<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><rect width="4" height="4"/></svg>\n'
let scratch: string, repo: string, base: string

beforeEach(async () => {
  await mkdir(resolve('.tmp-test'), { recursive: true })
  scratch = await mkdtemp(resolve('.tmp-test', 'workbench-media-'))
  repo = join(scratch, 'repo')
  await mkdir(join(repo, 'docs', '图 片'), { recursive: true })
  await git(repo, 'init', '-b', 'main')
  await git(repo, 'config', 'core.autocrlf', 'false')
  await Promise.all([
    writeFile(join(repo, 'docs', '图 片', 'chart.png'), png('committed')),
    writeFile(join(repo, 'docs', 'diagram.svg'), svg),
    writeFile(join(repo, 'fake.png'), 'not an image'),
    writeFile(join(repo, 'notes.txt'), 'text')
  ])
  await git(repo, 'add', '.')
  await git(repo, 'commit', '-m', 'base')
  base = await git(repo, 'rev-parse', 'HEAD')
})

afterEach(async () => { await rm(scratch, { recursive: true, force: true, maxRetries: 3 }) })

it('reads an image from the live worktree and from a fixed snapshot as checked bytes', async () => {
  await writeFile(join(repo, 'docs', '图 片', 'chart.png'), png('live edit'))
  const live = await readWorkbenchMedia({ root: repo, base }, 'docs/图 片/chart.png')
  expect(live.mimeType).toBe('image/png')
  expect(Buffer.from(live.data).equals(png('live edit'))).toBe(true)

  const snapshot = await readWorkbenchMedia({ root: repo, base, revision: base }, 'docs\\图 片\\chart.png')
  expect(Buffer.from(snapshot.data).equals(png('committed'))).toBe(true)

  const drawing = await readWorkbenchMedia({ root: repo, base, revision: base }, 'docs/diagram.svg')
  expect(drawing.mimeType).toBe('image/svg+xml')
  expect(Buffer.from(drawing.data).toString('utf8')).toBe(svg)
})

it('still reports the old text message for an image read as text', async () => {
  await expect(readWorkbenchFile({ root: repo, base }, 'docs/图 片/chart.png')).rejects.toThrow('二进制或非 UTF-8 文件，无法显示文本。')
})

it('refuses names that are not images, headers that disagree with the name, oversized files and paths outside the worktree', async () => {
  const source = { root: repo, base }
  await expect(readWorkbenchMedia(source, 'notes.txt')).rejects.toThrow('只能预览 PNG、JPEG、GIF、WebP 或 SVG 图片')
  await expect(readWorkbenchMedia(source, 'fake.png')).rejects.toThrow('图片内容与文件类型不符')
  await expect(readWorkbenchMedia({ ...source, revision: base }, 'fake.png')).rejects.toThrow('图片内容与文件类型不符')
  await writeFile(join(repo, 'script.svg'), '<html><script>alert(1)</script></html>')
  await expect(readWorkbenchMedia(source, 'script.svg')).rejects.toThrow('文件内容不是 SVG 图片')
  await writeFile(join(repo, 'huge.png'), Buffer.concat([png(''), Buffer.alloc(MEDIA_PREVIEW_BYTES)]))
  await expect(readWorkbenchMedia(source, 'huge.png')).rejects.toThrow('图片超过 10 MiB，无法预览')
  await writeFile(join(scratch, 'outside.png'), png('outside'))
  await expect(readWorkbenchMedia(source, '../outside.png')).rejects.toThrow('路径超出允许范围')
  await expect(readWorkbenchMedia(source, join(scratch, 'outside.png'))).rejects.toThrow('请选择工作区内的相对路径')
  await expect(readWorkbenchMedia({ ...source, revision: base }, 'missing.png')).rejects.toThrow('快照中没有这张图片')
})
