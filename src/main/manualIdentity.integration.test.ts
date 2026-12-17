import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { catalogOptions, mergeModelCatalog } from '../shared/modelReasoning'
import type { ModelConnection, RunRequest } from '../shared/types'
import { JobManager } from './jobManager'
import { SettingsStore } from './settings'
import { ConnectionRegistry } from './connections'

it.each([false,true])('reopens a saved conversation without confusing an effort with the later literal ID (new model enabled %s)', async literalEnabled => {
  const dir = mkdtempSync(join(tmpdir(),'baton-identity-'))
  const project = join(dir,'project')
  mkdirSync(project)
  const git = (...args: string[]) => execFileSync('git',args,{cwd:project,windowsHide:true})
  git('init','--quiet')
  writeFileSync(join(project,'README.md'),'test')
  git('add','README.md')
  git('-c','user.name=Baton','-c','user.email=baton@localhost','commit','-qm','base')
  type Call = {model:string; effort?:string}
  const calls: Call[] = []
  const server = createServer(async(req,res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString())
    calls.push({model:body.model,effort:body.reasoning_effort})
    res.writeHead(200,{'Content-Type':'application/json'})
    res.end(JSON.stringify({choices:[{message:{content:'BATON_ANSWER\nOK'}}]}))
  })
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve))
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw Error('Missing port')
  const registry = () => new ConnectionRegistry(dir,{isEncryptionAvailable:()=>false,encryptString:()=>Buffer.alloc(0),decryptString:()=>''})
  let open: JobManager | undefined
  const manager = () => {
    open?.closeStorage()
    const current = registry()
    return open = new JobManager(dir,new SettingsStore(dir,current),()=>{},()=>{},undefined,current)
  }
  const c: ModelConnection = {id:'test',name:'Local',provider:'test',protocol:'openai-api',baseUrl:'http://127.0.0.1:'+addr.port,
    tierCount:3,models:[]}
  const original = catalogOptions([{id:'nova',label:'Nova',efforts:['low','high']}])
  registry().save({...c,models:mergeModelCatalog(c,original).map(m=>({...m,enabled:!!m.reasoning}))})
  const request = {repoPath:project,mode:'manual',prompt:'Say OK',manual:{agent:'test',model:'nova@high'}} satisfies RunRequest
  async function finish(jobs:JobManager,id:string) {
    await vi.waitFor(()=>expect(['answered','failed']).toContain(jobs.list().find(j=>j.id===id)?.status),{timeout:20000,interval:50})
  }
  try {
    const first = manager()
    const locked = await first.run(request)
    await finish(first,locked.id)
    const flexible = await first.run({...request,allowEffortFallback:true})
    await finish(first,flexible.id)
    expect(calls.splice(0)).toEqual([{model:'nova',effort:'high'},{model:'nova',effort:'high'}])
    const old = registry().get('test')!
    const discovered = catalogOptions([{id:'nova',label:'Nova',efforts:['high','low']},{id:'nova@high',label:'Independent'}])
    registry().save({...old,models:mergeModelCatalog(old,discovered).map(m=>({...m,enabled:m.reasoning?.effort==='low' || (!m.reasoning && m.id==='nova@high' && literalEnabled)}))})
    const jobs = manager()
    async function follow(id:string) {
      let message=''
      try { const next=jobs.followUp(id,'Follow up'); await finish(jobs,next.id); message=jobs.list().find(j=>j.id===next.id)?.error ?? '' }
      catch (err) { message=String(err) }
      return {calls:calls.splice(0),message}
    }
    const exact = await follow(locked.id)
    const adjustable = await follow(flexible.id)
    expect.soft(exact.calls,'locked - actual HTTP calls').toEqual([])
    expect.soft(exact.message,'locked - must ask for explicit reselection').toMatch(/重新选择|重选/)
    expect.soft(adjustable.calls,'authorized efforts - actual HTTP calls').toEqual([{model:'nova',effort:'low'}])
    if (literalEnabled) {
      const fresh = await jobs.run(request)
      await finish(jobs,fresh.id)
      expect(calls.splice(0)).toEqual([{model:'nova@high',effort:undefined}])
    }
  } finally {
    open?.closeStorage()
    server.closeAllConnections()
    await new Promise<void>(resolve=>server.close(()=>resolve()))
    rmSync(dir,{recursive:true,force:true})
  }
},90000)
