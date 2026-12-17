import { expect, it } from 'vitest'
import {
  canOpenFile, canSaveFile, collectConversationFiles, documentHeaderMatches, documentKind, fileCategory, filterFiles, isDeliverable, isPdfBytes, isPdfFile, PDF_PREVIEW_BYTES, producerKey
} from './conversationFiles'
import type { JobInfo } from './types'

const turn = (id: string, extra: Partial<JobInfo>): JobInfo => ({
  id, title: id, prompt: '', mode: 'auto', repoPath: 'C:/work', baseBranch: 'main', branch: 'b', worktreePath: '', status: 'answered',
  createdAt: 1, subtasks: [], ...extra
})
const astra = { agent: 'codex', model: 'astra' }, sonnet = { agent: 'claude', model: 'sonnet' }

it('recognizes images, PDF and Office documents, text and code, and other files', () => {
  expect(['a.PNG', 'b.svg', 'c.pdf', 'd.docx', 'e.xlsx', 'f.pptx', 'g.csv', 'h.ts', 'i.zip', 'j']
    .map(name => fileCategory(name))).toEqual(['image', 'image', 'document', 'document', 'document', 'document', 'text', 'text', 'other', 'other'])
  expect(fileCategory('剪贴板', 'image/png')).toBe('image')
  expect(['a.pdf', 'b.doc', 'c.DOCX', 'd.xls', 'e.xlsx', 'f.ppt', 'g.pptx', 'h.txt'].map(documentKind))
    .toEqual(['PDF', 'Word', 'Word', 'Excel', 'Excel', 'PowerPoint', 'PowerPoint', undefined])
  expect(['out/chart.png', 'docs/报告.pdf', 'data/表.xlsx', 'data.csv', 'src/app.ts', 'README.md'].map(isDeliverable))
    .toEqual([true, true, true, true, false, false])
})

it('opens only whitelisted types with the system application and never scripts, shortcuts or web pages', () => {
  for (const name of ['a.png', 'b.pdf', 'c.docx', 'd.xlsx', 'e.pptx', 'f.csv', 'g.txt']) expect(canOpenFile(name), name).toBe(true)
  for (const name of ['a.exe', 'b.bat', 'c.cmd', 'd.ps1', 'e.js', 'f.lnk', 'g.html', 'h.htm', 'i.svg', 'j.vbs', 'k.msi', 'l.pdf.exe', 'm', 'n.PDF '])
    expect(canOpenFile(name), name).toBe(false)
  expect(canSaveFile('i.svg')).toBe(true)
  expect(canSaveFile('a.exe')).toBe(false)
})

it('checks the PDF and Office header of a document before it is opened', () => {
  const bytes = (...b: number[]) => Uint8Array.from(b)
  expect(documentHeaderMatches('a.pdf', new TextEncoder().encode('%PDF-1.7'))).toBe(true)
  expect(documentHeaderMatches('a.pdf', new TextEncoder().encode('<html>'))).toBe(false)
  expect(documentHeaderMatches('a.docx', bytes(0x50, 0x4b, 0x03, 0x04, 1))).toBe(true)
  expect(documentHeaderMatches('a.xlsx', new TextEncoder().encode('MZ'))).toBe(false)
  expect(documentHeaderMatches('a.xls', bytes(0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1))).toBe(true)
  expect(documentHeaderMatches('a.txt', bytes(0))).toBe(true)
})

it('gathers sent attachments, recorded outputs and delivered files, newest round first', () => {
  const turns = [
    turn('t1', { attachments: [{ id: '1', name: '草图.png', kind: 'image', mimeType: 'image/png', size: 10 }] }),
    turn('t2', { mode: 'consensus', consensus: { opinions: [] } as never, attachments: [{ id: '1', name: '需求.docx', kind: 'file', mimeType: 'application/octet-stream', size: 20 }] }),
    turn('t3', { mode: 'manual', manualChat: true, manual: sonnet, outputs: [{ id: 'o1', name: '海报.png', mimeType: 'image/png', size: 30, producer: sonnet, path: '.baton-outputs/海报.png' }] }),
    turn('t4', { leader: astra, status: 'merged', changedFiles: [
      { path: 'docs/报告.pdf', status: 'A', additions: 0, deletions: 0 }, { path: 'src/app.ts', status: 'M', additions: 1, deletions: 0 },
      { path: 'old.xlsx', status: 'D', additions: 0, deletions: 0 }
    ] }),
    turn('t5', { leader: astra, status: 'review', workbench: { base: 'a'.repeat(40) } })
  ]
  const files = collectConversationFiles(turns, { t5: [{ path: 'out/图.png', status: 'A' }], t2: [{ path: 'ignored.pdf', status: 'A' }] })
  expect(files.map(f => [f.round, f.origin, f.name, f.category, f.ref.source])).toEqual([
    [5, 'generated', '图.png', 'image', 'workbench'],
    [4, 'generated', '报告.pdf', 'document', 'workbench'],
    [3, 'generated', '海报.png', 'image', 'output'],
    [2, 'sent', '需求.docx', 'document', 'attachment'],
    [1, 'sent', '草图.png', 'image', 'attachment']
  ])
  expect(files[0].ref).toEqual({ jobId: 't5', source: 'workbench', path: 'out/图.png' })
  expect(files[0].producer).toEqual(astra)
  expect(files[2].producer).toEqual(sonnet)

  expect(filterFiles(files, { origin: 'sent' }).map(f => f.name)).toEqual(['需求.docx', '草图.png'])
  expect(filterFiles(files, { origin: 'generated', category: 'image' }).map(f => f.name)).toEqual(['图.png', '海报.png'])
  expect(filterFiles(files, { category: 'document', query: ' DOCS/ ' }).map(f => f.name)).toEqual(['报告.pdf'])
  expect(filterFiles(files, { query: '海报' }).map(f => f.name)).toEqual(['海报.png'])
  expect(filterFiles(files, { origin: 'generated', producer: producerKey(sonnet) }).map(f => f.name)).toEqual(['海报.png'])
})

it('does not list a recorded output twice when the same file is also among the round\'s changes', () => {
  const job = turn('t', { leader: astra, outputs: [{ id: 'o1', name: '图.png', mimeType: 'image/png', size: 1, path: 'out/图.png' }],
    changedFiles: [{ path: 'out/图.png', status: 'A', additions: 0, deletions: 0 }] })
  expect(collectConversationFiles([job]).map(f => f.ref.source)).toEqual(['output'])
})

it('recognizes PDF names and normalized MIME types without confusing other extensions', () => {
  expect(PDF_PREVIEW_BYTES).toBe(16 * 1024 * 1024)
  for (const name of ['report.pdf','报告.PDF','nested/Report.PdF']) expect(isPdfFile(name)).toBe(true)
  for (const name of ['report.pdf.exe','report.pdf ','report','report.txt']) expect(isPdfFile(name)).toBe(false)
  expect(isPdfFile('report',' Application/PDF ; charset=binary')).toBe(true)
  expect(isPdfFile('report','application/pdfx')).toBe(false)
  expect(isPdfFile('report','text/plain; type=application/pdf')).toBe(false)
})

it('requires the PDF magic bytes at the beginning of the supplied byte view', () => {
  const header = new TextEncoder().encode('%PDF-1.7')
  expect(isPdfBytes(header)).toBe(true)
  expect(isPdfBytes(header.subarray(0,5))).toBe(true)
  expect(isPdfBytes(header.subarray(0,4))).toBe(false)
  expect(isPdfBytes(new Uint8Array())).toBe(false)
  expect(isPdfBytes(new TextEncoder().encode('<html>%PDF-1.7'))).toBe(false)
  expect(isPdfBytes(new TextEncoder().encode(' %PDF-1.7'))).toBe(false)
  expect(isPdfBytes(new TextEncoder().encode('%pdf-1.7'))).toBe(false)
  const view = new Uint8Array([0, ...header, 0])
  expect(isPdfBytes(view.subarray(1,-1))).toBe(true)
})
