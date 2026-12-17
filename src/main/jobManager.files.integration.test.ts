// The conversation files panel: which files the main process may hand to the shell, looked up from turn records.
// Shared fakes, fixtures and hooks live in jobManager.integration.kit.ts (imported first: it registers the agent mock).
import { jobs, repo, script, settle, sub } from './jobManager.integration.kit'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { collectConversationFiles, PDF_PREVIEW_BYTES } from '../shared/conversationFiles'

// Real PDFs carry binary bytes, so Git never converts their line endings.
const pdf = Buffer.concat([Buffer.from('%PDF-1.7\n%'), Buffer.from([0xe2, 0xe3, 0xcf, 0xd3, 0x00, 0x0a])])
const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')
const docx = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('word/document.xml')])

it('returns sent attachments and delivered files of a dispatch round, before and after merging, and nothing else', async () => {
  script.plan = { summary: 's', subtasks: [sub('report')] }
  script.exec = cwd => {
    writeFileSync(join(cwd, 'report.pdf'), pdf)
    writeFileSync(join(cwd, 'chart.png'), png)
    writeFileSync(join(cwd, 'report.ts'), 'export const report = 1\n')
    return true
  }
  const started = await jobs.run({ repoPath: repo, prompt: 'write report.txt as a PDF', mode: 'auto', strategyId: 'codex-first',
    attachments: [{ name: '需求.docx', data: docx }] })
  const job = await settle(started.id)
  expect(job.status).toBe('review')

  const sent = await jobs.conversationFile({ jobId: job.id, source: 'attachment', id: '1' })
  expect(sent.name).toBe('需求.docx')
  expect(Buffer.from(sent.data).equals(docx)).toBe(true)
  const delivered = await jobs.conversationFile({ jobId: job.id, source: 'workbench', path: 'report.pdf' })
  expect([delivered.name, Buffer.from(delivered.data).equals(pdf)]).toEqual(['report.pdf', true])
  const preview = await jobs.readConversationPdf({jobId:job.id,source:'workbench',path:'report.pdf'})
  expect(preview.mimeType).toBe('application/pdf')
  expect(Buffer.from(preview.data)).toEqual(pdf)
  await expect(jobs.readConversationPdf({jobId:job.id,source:'workbench',path:'chart.png'})).rejects.toThrow('只能预览 PDF 文件')
  await expect(jobs.readConversationPdf({jobId:job.id,source:'workbench',path:'../outside.pdf'})).rejects.toThrow()
  await expect(jobs.readConversationPdf({jobId:job.id,source:'workbench',path:'missing.pdf'})).rejects.toThrow('这个文件不在本轮的交付文件中')

  // The panel lists the same files from the round's changes; source code stays on the workbench.
  const changes = (await jobs.workbenchChanges({ jobId: job.id, target: 'job' })).files
  expect(collectConversationFiles([job], { [job.id]: changes }).map(f => [f.origin, f.name, f.category])).toEqual([
    ['generated', 'chart.png', 'image'], ['generated', 'report.pdf', 'document'], ['sent', '需求.docx', 'document']
  ])

  await expect(jobs.conversationFile({ jobId: job.id, source: 'workbench', path: 'report.ts' })).rejects.toThrow('只能打开本轮交付的文件')
  await expect(jobs.conversationFile({ jobId: job.id, source: 'workbench', path: 'missing.pdf' })).rejects.toThrow('这个文件不在本轮的交付文件中')
  await expect(jobs.conversationFile({ jobId: job.id, source: 'workbench', path: '../outside.pdf' })).rejects.toThrow()
  await expect(jobs.conversationFile({ jobId: job.id, source: 'attachment', id: '2' })).rejects.toThrow('找不到这条消息的附件')
  await expect(jobs.conversationFile({ jobId: job.id, source: 'output', id: '1' })).rejects.toThrow('找不到这个生成文件')
  await expect(jobs.conversationFile({ jobId: 'nope', source: 'attachment', id: '1' })).rejects.toThrow()
  await expect(jobs.conversationFile(null as never)).rejects.toThrow('文件引用无效')

  const result = await jobs.merge(job.id)
  if (!result.ok) throw new Error(result.summary)
  // The worktree is gone; the merged file list and the saved snapshot still name and hold the file.
  writeFileSync(join(repo, 'chart.png'), Buffer.from('changed in the project afterwards'))
  const afterMerge = await jobs.conversationFile({ jobId: job.id, source: 'workbench', path: 'chart.png' })
  expect(Buffer.from(afterMerge.data).equals(png)).toBe(true)
  writeFileSync(join(repo,'report.pdf'),'later unrelated version')
  const mergedPdf = await jobs.readConversationPdf({jobId:job.id,source:'workbench',path:'report.pdf'})
  expect(Buffer.from(mergedPdf.data)).toEqual(pdf)

  await jobs.deleteConversation(job.id)
  await expect(jobs.conversationFile({ jobId: job.id, source: 'attachment', id: '1' })).rejects.toThrow()
  await expect(jobs.readConversationPdf({jobId:job.id,source:'workbench',path:'report.pdf'})).rejects.toThrow()
})

it('rejects forged PDF headers and oversize delivered snapshots at the preview budget', async () => {
  script.plan = {summary:'s',subtasks:[sub('pdf')]}
  script.exec = cwd => {
    writeFileSync(join(cwd,'fake.pdf'),'not a PDF')
    const exact = Buffer.alloc(PDF_PREVIEW_BYTES)
    pdf.copy(exact)
    writeFileSync(join(cwd,'exact.pdf'),exact)
    const large = Buffer.alloc(PDF_PREVIEW_BYTES + 1)
    pdf.copy(large)
    writeFileSync(join(cwd,'large.pdf'),large)
    writeFileSync(join(cwd,'large.png'),large)
    const huge = Buffer.alloc(26 * 1024 * 1024)
    pdf.copy(huge)
    writeFileSync(join(cwd,'huge.pdf'),huge)
    return true
  }
  const job = await settle((await jobs.run({repoPath:repo,prompt:'生成 PDF 文件',mode:'auto',strategyId:'codex-first'})).id)
  expect(job.status,job.error).toBe('review')
  const ref = (path:string) => ({jobId:job.id,source:'workbench' as const,path})
  await expect(jobs.readConversationPdf(ref('fake.pdf'))).rejects.toThrow('文件内容与 PDF 格式不符，无法在应用内预览')
  expect((await jobs.readConversationPdf(ref('exact.pdf'))).data.byteLength).toBe(PDF_PREVIEW_BYTES)
  await expect(jobs.readConversationPdf(ref('large.png'))).rejects.toThrow('只能预览 PDF 文件')
  for (const name of ['large.pdf','huge.pdf'])
    await expect(jobs.readConversationPdf(ref(name))).rejects.toThrow('PDF 文件超过 16 MiB，请用系统默认应用打开或另存查看')
  // The lower preview budget does not change the existing external open/save read budget.
  expect((await jobs.conversationFile(ref('large.pdf'))).data.byteLength).toBe(PDF_PREVIEW_BYTES+1)
})
