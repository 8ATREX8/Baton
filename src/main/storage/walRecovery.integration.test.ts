import { fork } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { BatonDatabase } from './database'

it('recovers a committed WAL checkpoint when the writing process dies without closing SQLite', async () => {
  const dir = mkdtempSync(join(tmpdir(),'baton-wal-recovery-'))
  const writer = join(dir,'hold.cjs')
  writeFileSync(writer, `
    const { BatonDatabase } = require(process.argv[2])
    const db = new BatonDatabase(__dirname)
    const [job] = db.loadJobs()
    job.answer = '最后已保存的回复'
    db.saveJobs([job])
    db.appendEvents([{taskId:job.id, sequence:0, ts:7, event:{kind:'text',text:job.answer}}])
    process.send('committed')
    setInterval(() => {}, 1000)
  `)
  writeFileSync(join(dir,'jobs.json'), JSON.stringify([{id:'old',title:'聊天',mode:'manual',status:'answered',createdAt:1,
    prompt:'问题',repoPath:'repo',worktreePath:'',baseBranch:'main',branch:'',subtasks:[]}]))
  const child = fork(writer,[join(process.cwd(),'src/main/storage/database.ts')],{
    execArgv:['--require',require.resolve('tsx/cjs')], stdio:['ignore','ignore','inherit','ipc']
  })
  const exited = once(child,'exit')
  try {
    const ready = once(child,'message').then(([message]) => message)
    expect(await Promise.race([ready,exited])).toBe('committed')
    child.kill('SIGKILL')
    await exited
    const reopened = new BatonDatabase(dir)
    try {
      expect(reopened.loadJobs()).toMatchObject([{id:'old', answer:'最后已保存的回复'}])
      expect(reopened.readEvents('old')).toEqual([{taskId:'old',sequence:0,ts:7,event:{kind:'text',text:'最后已保存的回复'}}])
    } finally { reopened.close() }
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await exited
    rmSync(dir,{recursive:true,force:true})
  }
})
