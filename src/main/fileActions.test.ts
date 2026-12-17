import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, expect, it, vi } from 'vitest'
import type { ConversationFileRef } from '../shared/conversationFiles'
import { fileActions } from './fileActions'

// The shell and the save dialog are replaced: these cases write only inside the worker's temp folder.
const ref: ConversationFileRef = { jobId: 'turn', source: 'attachment', id: '1' }
const pdf = new TextEncoder().encode('%PDF-1.7 synthetic')
let root: string

beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'file-actions-')) })

function setup(name: string, data: Uint8Array = pdf, saveTo?: string) {
  const deps = {
    read: vi.fn(async () => ({ name, data })),
    openPath: vi.fn(async () => ''),
    chooseSavePath: vi.fn(async () => saveTo),
    tempRoot: join(root, 'open')
  }
  return { deps, actions: fileActions(deps) }
}

it('writes a private copy and hands only that copy to the system application', async () => {
  const { deps, actions } = setup('季度 报告.pdf')
  await actions.open(ref)
  expect(deps.read).toHaveBeenCalledWith(ref)
  const [path] = deps.openPath.mock.calls[0] as unknown as [string]
  expect(path.startsWith(join(root, 'open'))).toBe(true)
  expect(path.endsWith('季度 报告.pdf')).toBe(true)
  expect(readFileSync(path)).toEqual(Buffer.from(pdf))
  // Each open gets its own folder, so two files of the same name never overwrite each other.
  await actions.open(ref)
  expect(readdirSync(join(root, 'open'))).toHaveLength(2)
  await actions.clear()
  expect(existsSync(join(root, 'open'))).toBe(false)
})

it('refuses to open executables, scripts, shortcuts, web pages and documents whose header does not match', async () => {
  for (const name of ['setup.exe', 'run.bat', 'run.cmd', 'run.ps1', 'app.js', 'link.lnk', 'page.html', 'draw.svg', 'report.pdf.exe']) {
    const { deps, actions } = setup(name)
    await expect(actions.open(ref), name).rejects.toThrow('出于安全考虑，Baton 不会用系统应用打开')
    expect(deps.openPath).not.toHaveBeenCalled()
  }
  const fake = setup('report.docx', new TextEncoder().encode('MZ'))
  await expect(fake.actions.open(ref)).rejects.toThrow('文件内容与 .docx 格式不符')
  expect(fake.deps.openPath).not.toHaveBeenCalled()
  expect(existsSync(join(root, 'open'))).toBe(false)
})

it('refuses names that would change type or location on Windows', async () => {
  for (const name of ['report.pdf.', 'report.pdf ', 'report.pdf:evil.exe', '..\\report.pdf', 'sub/report.pdf', '']) {
    const { deps, actions } = setup(name)
    await expect(actions.open(ref), JSON.stringify(name)).rejects.toThrow('文件名无效')
    expect(deps.openPath).not.toHaveBeenCalled()
  }
})

it('reports a failure from the system application', async () => {
  const { deps, actions } = setup('notes.txt', new TextEncoder().encode('hi'))
  deps.openPath.mockResolvedValue('没有关联的应用')
  await expect(actions.open(ref)).rejects.toThrow('系统未能打开文件：没有关联的应用')
})

it('saves a copy where the user chose, keeps the extension, and does nothing when cancelled', async () => {
  const target = join(root, '我的报告.pdf')
  const saved = setup('报告.pdf', pdf, target)
  expect(await saved.actions.save(ref)).toBe(true)
  expect(saved.deps.chooseSavePath).toHaveBeenCalledWith('报告.pdf')
  expect(readFileSync(target)).toEqual(Buffer.from(pdf))

  const cancelled = setup('报告.pdf')
  expect(await cancelled.actions.save(ref)).toBe(false)

  const renamed = setup('报告.pdf', pdf, join(root, '报告.exe'))
  await expect(renamed.actions.save(ref)).rejects.toThrow('请保留原来的 .pdf 后缀')
  expect(existsSync(join(root, '报告.exe'))).toBe(false)

  const svg = setup('图.svg', new TextEncoder().encode('<svg/>'), join(root, '图.svg'))
  expect(await svg.actions.save(ref)).toBe(true)
  const blocked = setup('run.bat', pdf, join(root, 'run.bat'))
  await expect(blocked.actions.save(ref)).rejects.toThrow('Baton 不支持另存 .bat 文件')
  expect(blocked.deps.chooseSavePath).not.toHaveBeenCalled()
})
