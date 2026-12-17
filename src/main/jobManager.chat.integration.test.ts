// Single-model chat with a permission: answers, delivered files, project changes, older records and degraded approval.
// Shared fakes, fixtures and hooks live in jobManager.integration.kit.ts (imported first: it registers the agent mock).
import { JobManager, astra, dir, git, jobs, repo, script, settings, settle, testState } from './jobManager.integration.kit'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import * as worktrees from './core/worktree'
import { expect, it, onTestFinished, vi } from 'vitest'
import { assertJobInvariants } from './jobs/state'
import type { JobInfo } from '../shared/types'
import { PDF_PREVIEW_BYTES } from '../shared/conversationFiles'
import { canMerge, isReadOnlyChat } from '../shared/jobs'

const pdf = Buffer.concat([Buffer.from('%PDF-1.7\n%'), Buffer.from([0xe2, 0xe3, 0xcf, 0xd3, 0x00, 0x0a])])
const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')
const chat = (prompt: string, permissionMode?: JobInfo['permissionMode']) =>
  jobs.run({ repoPath: repo, mode: 'manual', manual: astra, manualChat: true, prompt, ...(permissionMode && { permissionMode }) })
const answer = (text: string) => { script.execEvent = () => ({ kind: 'text', text }) }

it('keeps three read-only turns on one checkout and refreshes the committed baseline', async () => {
  const add = vi.spyOn(worktrees,'addWorktree')
  onTestFinished(() => add.mockRestore())
  const paths: string[] = []
  const contents: string[] = []
  script.exec = cwd => {
    paths.push(cwd)
    contents.push(existsSync(join(cwd,'new.txt')) ? readFileSync(join(cwd,'new.txt'),'utf8') : '')
    return true
  }
  answer('已读取')
  const first = await settle((await chat('first','plan')).id)
  const trees = await git(repo,'worktree','list','--porcelain')
  const second = await settle(jobs.followUp(first.id,'second').id)
  expect(await git(repo,'worktree','list','--porcelain')).toBe(trees)
  writeFileSync(join(repo,'new.txt'),'updated')
  await git(repo,'add','new.txt')
  await git(repo,'commit','-qm','new baseline')
  const third = await settle(jobs.followUp(second.id,'third').id)
  expect(third.status).toBe('answered')
  expect(new Set(paths).size).toBe(1)
  expect(contents).toEqual(['','','updated'])
  expect(add).toHaveBeenCalledTimes(1)
  expect(first.workbench?.head).not.toBe(third.workbench?.head)
  expect(third.workbench?.head).toBe((await git(repo,'rev-parse','HEAD')).trim())
  await jobs.releaseIdleChatWorkspaces()
  expect(existsSync(paths[0])).toBe(false)
})

it('edits an unmerged chat branch twice, preserves the first snapshot, and merges both files once', async () => {
  const add = vi.spyOn(worktrees,'addWorktree')
  onTestFinished(() => add.mockRestore())
  const paths: string[] = []
  script.exec = cwd => {
    paths.push(cwd)
    if (paths.length === 2) expect(readFileSync(join(cwd,'first.txt'),'utf8')).toBe('one')
    writeFileSync(join(cwd,paths.length === 1 ? 'first.txt' : 'second.txt'), paths.length === 1 ? 'one' : 'two')
    return true
  }
  answer('已更新')
  const first = await settle((await chat('first','auto')).id)
  expect(first.status).toBe('review')
  const second = await settle(jobs.followUp(first.id,'second').id)
  expect(second.status,second.error).toBe('review')
  expect(paths).toEqual([paths[0],paths[0]])
  expect(second.branch).toBe(first.branch)
  expect(add).toHaveBeenCalledTimes(2)
  expect(second.chatWorkspace?.turnFiles?.map(f=>f.path)).toEqual(['second.txt'])
  expect(second.changedFiles?.map(f=>f.path)).toEqual(['first.txt','second.txt'])
  expect(existsSync(join(repo,'first.txt'))).toBe(false)
  expect(canMerge(jobs.list().find(j=>j.id===first.id)!)).toBe(false)
  expect((await jobs.getDiff(first.id)).map(f=>f.path)).toEqual(['first.txt'])
  await expect(jobs.merge(first.id)).rejects.toThrow(/后续聊天/)
  expect((await jobs.merge(second.id)).ok).toBe(true)
  expect(readFileSync(join(repo,'first.txt'),'utf8')).toBe('one')
  expect(readFileSync(join(repo,'second.txt'),'utf8')).toBe('two')
  expect((await git(repo,'worktree','list','--porcelain')).match(/^worktree /gm)).toHaveLength(1)
  const next = await settle(jobs.followUp(second.id,'after merge').id)
  expect(next.branch).not.toBe(second.branch)
})

it.each(['empty checkpoint','line-endings only'])('continues a writing chat after a no-content commit: %s', async kind => {
  await git(repo,'config','core.autocrlf','false')
  let calls = 0
  answer('已回复')
  script.exec = async cwd => {
    if (++calls === 1) {
      if (kind === 'line-endings only') writeFileSync(join(cwd,'README.md'),'# demo\r\n')
      else await git(cwd,'commit','--allow-empty','-qm','checkpoint only')
    }
    return true
  }
  const first = await settle((await chat('checkpoint','auto')).id)
  expect(first.status).toBe('answered')
  const second = await settle(jobs.followUp(first.id,'continue').id)
  expect(second.status,second.error).toBe('answered')
  expect(calls).toBe(2)
  expect(first.workbench?.head).toBe(second.workbench?.head)
})

it.each(['execution','integration'])('preserves both checkouts when a rewritten baseline finds edits in %s', async dirty => {
  let execution = '', calls = 0
  answer('已回复')
  script.exec = cwd => { execution = cwd; calls++; return true }
  const first = await settle((await chat('retain','auto')).id)
  expect(first.status).toBe('answered')
  const integration = (await worktrees.prepareWorktree(repo, first.id, join(dir, 'data', 'worktrees'), first.baseBranch)).worktreePath
  const saved = join(dirty === 'execution' ? execution : integration, 'pending.txt')
  writeFileSync(saved,'keep local edits')
  const revision = (await git(repo,'commit-tree','HEAD^{tree}','-m','rewritten baseline')).trim()
  await git(repo,'update-ref','refs/heads/' + first.baseBranch,revision,first.workbench!.base)
  const next = await settle(jobs.followUp(first.id,'continue').id)
  expect(next.status,next.error).toBe('failed')
  expect(next.error).toContain('已保留')
  expect(calls).toBe(1)
  await jobs.releaseIdleChatWorkspaces()
  expect(readFileSync(saved,'utf8')).toBe('keep local edits')
  expect(existsSync(integration) && existsSync(execution)).toBe(true)
})

it('keeps an earlier accepted edit mergeable after cancelling the next write and reopening storage', async () => {
  script.exec = cwd => { writeFileSync(join(cwd,'kept.txt'),'kept'); return true }
  answer('已更新')
  const first = await settle((await chat('keep','auto')).id)
  let signalStart!: () => void, release!: () => void
  const started = new Promise<void>(resolve => { signalStart = resolve })
  const stopped = new Promise<void>(resolve => { release = resolve })
  script.exec = async cwd => {
    writeFileSync(join(cwd,'unfinished.txt'),'partial')
    signalStart()
    await stopped
    return true
  }
  const second = jobs.followUp(first.id,'cancel')
  await started
  try { await expect(jobs.merge(first.id)).rejects.toThrow(/聊天结束/) }
  finally { jobs.cancel(second.id); release() }
  expect((await settle(second.id)).status).toBe('cancelled')
  jobs.flushStorage()
  const restored = new JobManager(join(dir,'data'),settings,()=>{},()=>{})
  await restored.recovered
  restored.list().forEach(assertJobInvariants)
  expect((await restored.merge(first.id)).ok).toBe(true)
  expect(readFileSync(join(repo,'kept.txt'),'utf8')).toBe('kept')
  expect(existsSync(join(repo,'unfinished.txt'))).toBe(false)
  expect((await git(repo,'worktree','list','--porcelain')).match(/^worktree /gm)).toHaveLength(1)
})

it('recovers a crash between Git integration and the durable chat checkpoint', async () => {
  script.exec = cwd => { writeFileSync(join(cwd,'kept.txt'),'recover-me'); return true }
  answer('已修改')
  const job = await settle((await chat('change','auto')).id)
  jobs.flushStorage()
  const file = join(dir,'data','jobs.json')
  const rows: JobInfo[] = JSON.parse(readFileSync(file,'utf8'))
  const saved = rows.find(j=>j.id===job.id)!
  saved.status = 'running'
  delete saved.finishedAt
  delete saved.workbench!.head
  delete saved.changedFiles
  delete saved.chatWorkspace!.turnFiles
  const task = saved.subtasks[0], attempt = task.attempts[0]
  task.status = 'verifying'
  attempt.phase = 'integrating'
  delete attempt.result
  delete attempt.finishedAt
  writeFileSync(file,JSON.stringify(rows))
  const restored = new JobManager(join(dir,'data'),settings,()=>{},()=>{})
  await restored.recovered
  const current = restored.list().find(j=>j.id===job.id)!
  assertJobInvariants(current)
  expect(current.status).toBe('review')
  expect(current.chatWorkspace?.turnFiles?.map(f=>f.path)).toEqual(['kept.txt'])
  expect((await restored.merge(current.id)).ok).toBe(true)
  expect(readFileSync(join(repo,'kept.txt'),'utf8')).toBe('recover-me')
  expect(script.calls).toHaveLength(1)
})

it('answers a question in its own worktree without reporting missing code changes', async () => {
  script.exec = () => true
  answer('项目用 Electron 和 React。')
  const job = await settle((await chat('这个项目用什么技术？', 'auto')).id)
  expect(job).toMatchObject({ status: 'answered', answer: '项目用 Electron 和 React。', permissionMode: 'auto', chatPermissionApplied: true })
  expect(isReadOnlyChat(job)).toBe(false)
  expect(job.subtasks).toHaveLength(1)
  expect(job.subtasks[0].status).toBe('passed')
  expect(job.subtasks[0].attempts[0].failureCode).toBeUndefined()
  // The prompt tells the model where delivered files go.
  expect(script.calls).toEqual(['exec:' + astra.model])
  // The answered turn's worktree is removed; only reviewable changes keep one.
  expect(existsSync(job.worktreePath)).toBe(false)
  expect(canMerge(job)).toBe(false)
})

it('saves files delivered under .baton-outputs as outputs, keeps them out of the project and removes them with the conversation', async () => {
  let prompt = ''
  script.exec = (cwd, _model, text) => {
    prompt = text
    mkdirSync(join(cwd, '.baton-outputs', '图'), { recursive: true })
    writeFileSync(join(cwd, '.baton-outputs', '季度报告.pdf'), pdf)
    writeFileSync(join(cwd, '.baton-outputs', '图', 'chart.png'), png)
    return true
  }
  answer('已生成季度报告和图表。')
  const job = await settle((await chat('做一份季度报告 PDF 和一张图表', 'acceptEdits')).id)
  expect(prompt).toContain('.baton-outputs/')
  expect(job.status).toBe('answered')
  expect(job.outputs?.map(o => [o.id, o.name, o.path, o.mimeType, o.size, o.producer])).toEqual([
    ['1', 'chart.png', '.baton-outputs/图/chart.png', 'image/png', png.length, astra],
    ['2', '季度报告.pdf', '.baton-outputs/季度报告.pdf', 'application/pdf', pdf.length, astra]
  ])
  expect(Buffer.from((await jobs.readOutput(job.id, '1')).data).equals(png)).toBe(true)
  const file = await jobs.conversationFile({ jobId: job.id, source: 'output', id: '2' })
  expect([file.name, Buffer.from(file.data).equals(pdf)]).toEqual(['季度报告.pdf', true])
  const preview = await jobs.readConversationPdf({jobId:job.id,source:'output',id:'2'})
  expect(preview.mimeType).toBe('application/pdf')
  expect(Buffer.from(preview.data)).toEqual(pdf)
  await expect(jobs.readConversationPdf({jobId:job.id,source:'output',id:'1'})).rejects.toThrow('只能预览 PDF 文件')
  // Nothing reached the project or its history.
  expect(existsSync(join(repo, '.baton-outputs'))).toBe(false)
  expect(await git(repo, 'log', '--all', '--name-only', '--format=')).not.toContain('.baton-outputs')
  const saved = join(dir, 'data', 'artifacts', job.conversationId ?? job.id, job.id)
  expect(readFileSync(join(saved, '2'))).toEqual(pdf)

  await jobs.deleteConversation(job.id)
  expect(existsSync(saved)).toBe(false)
  await expect(jobs.readOutput(job.id, '2')).rejects.toThrow()
  await expect(jobs.readConversationPdf({jobId:job.id,source:'output',id:'2'})).rejects.toThrow()
})

it('keeps project changes for review and merge while delivered files go to outputs', async () => {
  script.exec = cwd => {
    writeFileSync(join(cwd, 'README.md'), '# 改过的标题\n')
    mkdirSync(join(cwd, '.baton-outputs'))
    writeFileSync(join(cwd, '.baton-outputs', '对比.csv'), '项,值\n标题,已改\n')
    return true
  }
  answer('已修改 README 标题，并附上对比表。')
  const job = await settle((await chat('把 README 标题改一下，再给我一张对比表', 'auto')).id)
  expect(job.status).toBe('review')
  expect(canMerge(job)).toBe(true)
  expect((await jobs.getDiff(job.id)).map(f => f.path)).toEqual(['README.md'])
  expect(job.outputs?.map(o => [o.name, o.mimeType])).toEqual([['对比.csv', 'text/csv']])
  // The main project changes only when the user merges.
  expect(readFileSync(join(repo, 'README.md'), 'utf8')).toBe('# demo\n')
  const merged = await jobs.merge(job.id)
  if (!merged.ok) throw new Error(merged.summary)
  // Git may check the merged text out with this machine's line endings.
  expect(readFileSync(join(repo, 'README.md'), 'utf8').replace(/\r\n/g, '\n')).toBe('# 改过的标题\n')
  expect(existsSync(join(repo, '.baton-outputs'))).toBe(false)
})

it('runs a chat without an explicit permission, and any older chat record, read-only', async () => {
  answer('只读回答。')
  let prompt = ''
  script.exec = (_cwd, _model, text) => { prompt = text; return true }
  const quiet = await settle((await chat('只看看')).id)
  expect(quiet).toMatchObject({ status: 'answered', permissionMode: 'plan', chatPermissionApplied: true, subtasks: [] })
  expect(prompt).toContain('你正在与用户一对一聊天')

  // A record saved before chat permissions: it says 'auto' but ran read-only, and so does its next message.
  const data = join(dir, 'legacy-data')
  mkdirSync(data)
  const legacy = { id: 'legacy', title: '旧聊天', prompt: '旧消息', mode: 'manual', manual: astra, manualChat: true, permissionMode: 'auto',
    status: 'answered', answer: '旧回答', repoPath: repo, createdAt: 1, branch: '', baseBranch: 'main', worktreePath: '', subtasks: [] }
  writeFileSync(join(data, 'jobs.json'), JSON.stringify([legacy]))
  testState.jobs = new JobManager(data, settings, () => {}, () => {})
  jobs.updateConversationModel('legacy', astra)
  script.calls = []
  const next = await settle(jobs.followUp('legacy', '继续', undefined, undefined, true).id)
  expect(next).toMatchObject({ status: 'answered', permissionMode: 'plan', manualChat: true, chatPermissionApplied: true, subtasks: [] })
  expect(prompt).toContain('你正在与用户一对一聊天')
  // An explicit choice applies from the next message.
  script.execEvent = () => ({ kind: 'text', text: '可以写了。' })
  script.exec = () => true
  const writable = await settle(jobs.followUp('legacy', '现在可以改', undefined, 'auto', true).id)
  expect(writable).toMatchObject({ status: 'answered', permissionMode: 'auto', subtasks: [expect.objectContaining({ status: 'passed' })] })
})

it('does not ask to approve an empty plan for a chat question when manual approval is degraded', async () => {
  let planned = false
  script.answer = async o => {
    if (!o.prompt.includes('现在只读拟定改动清单')) return undefined
    planned = true
    return { ok: true, value: { summary: '只回答问题，不改文件', files: [], checks: [] } }
  }
  script.exec = () => { expect(jobs.approvals.list()).toEqual([]); return true }
  answer('这是答案。')
  const job = await settle((await chat('解释一下 README', 'ask')).id)
  expect(planned).toBe(true)
  expect(job).toMatchObject({ status: 'answered', answer: '这是答案。', permissionMode: 'ask' })
  expect(jobs.approvals.list()).toEqual([])
})

it('delivers a repository mention to the chat model as a path hint, preserving the original question', async () => {
  const question = '解释 @README.md 的内容'
  let received = ''
  answer('标题是 demo。')
  script.exec = (cwd, _model, text) => {
    received = text
    expect(readFileSync(join(cwd, 'README.md'), 'utf8').trim()).toBe('# demo')
    return true
  }
  const job = await settle((await chat(question)).id)
  expect(received).toContain('@相对路径')
  expect(received).toContain(question)
  expect(job).toMatchObject({ status: 'answered', prompt: question })
  expect(job.attachments ?? []).toEqual([])
})

it('reads project rules from the chat snapshot without moving side questions into a disposable worktree', async () => {
  mkdirSync(join(repo, '.baton'))
  const rules = join(repo, '.baton', 'rules.md')
  writeFileSync(rules, '已提交的规范正文')
  await git(repo, 'add', '.baton/rules.md')
  await git(repo, 'commit', '-qm', 'project rules')
  writeFileSync(rules, '主仓未提交的规范正文')

  let release!: () => void
  let entered!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const started = new Promise<void>(resolve => { entered = resolve })
  const calls: { cwd: string; prompt: string }[] = []
  answer('已答复')
  script.exec = async (cwd, _model, prompt) => {
    calls.push({ cwd, prompt })
    if (calls.length === 1) {
      entered()
      await gate
    }
    return true
  }

  const job = await chat('解释项目约定', 'plan')
  try {
    await started
    await jobs.askSideQuestion({ requestId:'active-rules', conversationId:job.id, question:'侧问规范' })
  } finally {
    release()
  }
  const finished = await settle(job.id)
  expect(finished.status).toBe('answered')
  await jobs.releaseIdleChatWorkspaces()
  expect(existsSync(calls[0].cwd)).toBe(false)
  await jobs.askSideQuestion({ requestId:'closed-rules', conversationId:job.id, question:'再问规范' })
  expect(calls).toHaveLength(3)
  expect(calls[0].cwd).not.toBe(repo)
  expect(calls.slice(1).map(call => call.cwd)).toEqual([repo, repo])
  for (const call of calls) {
    expect(call.prompt).toContain('【项目长期规范')
    expect(call.prompt).toContain('已提交的规范正文')
    expect(call.prompt).not.toContain('主仓未提交的规范正文')
  }
})

it('uses the PDF preview cap for stored AI outputs and rejects a false PDF header', async () => {
  script.exec = cwd => {
    const outputs = join(cwd,'.baton-outputs')
    mkdirSync(outputs)
    writeFileSync(join(outputs,'fake.pdf'),'not a PDF')
    const exact = Buffer.alloc(PDF_PREVIEW_BYTES)
    pdf.copy(exact)
    writeFileSync(join(outputs,'exact.pdf'),exact)
    const large = Buffer.alloc(PDF_PREVIEW_BYTES+1)
    pdf.copy(large)
    writeFileSync(join(outputs,'large.pdf'),large)
    return true
  }
  answer('已生成报告')
  const job = await settle((await chat('生成报告','acceptEdits')).id)
  expect(job.status,job.error).toBe('answered')
  const ref = (name:string) => ({jobId:job.id,source:'output' as const,id:job.outputs!.find(file=>file.name===name)!.id})
  expect((await jobs.readConversationPdf(ref('exact.pdf'))).data.byteLength).toBe(PDF_PREVIEW_BYTES)
  await expect(jobs.readConversationPdf(ref('large.pdf'))).rejects.toThrow('PDF 文件超过 16 MiB，请用系统默认应用打开或另存查看')
  await expect(jobs.readConversationPdf(ref('fake.pdf'))).rejects.toThrow('文件内容与 PDF 格式不符，无法在应用内预览')
  expect((await jobs.conversationFile(ref('large.pdf'))).data.byteLength).toBe(PDF_PREVIEW_BYTES+1)
})
