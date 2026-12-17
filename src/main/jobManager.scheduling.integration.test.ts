import { auto, dir, jobs, JobManager, rendezvous, script, settings, SettingsStore, settle, sub, testState } from './jobManager.integration.kit'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { ConnectionRegistry } from './connections'
import type { ModelConnection } from '../shared/types'

// Routing is explicit so a registry or planner rewrite cannot silently turn an A/B test into an A/A test.
function configure(limitA: number, retryOnB = false) {
  const data = join(dir,'data')
  const registry = new ConnectionRegistry(data,{isEncryptionAvailable:()=>false,encryptString:()=>Buffer.alloc(0),decryptString:()=>''})
  function connect(id: string, maxParallel: number) {
    const model = id + '-model'
    const connection: ModelConnection = {id,name:id,provider:id,protocol:'codex-cli',tierCount:1,canFallback:true,maxParallel,
      models:[{id:model,label:model,enabled:true,level:'single'}]}
    registry.save(connection)
    return {agent:id,model}
  }
  const a = connect('a',limitA), b = connect('b',1), reviewer = connect('judge',1)
  testState.settings = new SettingsStore(data,registry)
  settings.saveStrategy({id:'custom-dispatch',name:'fixture',description:'',planner:reviewer,reviewer,
    ladders:{easy:retryOnB ? [a,b] : [a],medium:[b],hard:[a],design:[b]}})
  settings.save({...settings.get(),activeStrategyId:'custom-dispatch',maxParallel:2,finalReview:false})
  testState.jobs = new JobManager(data,settings,()=>{},()=>{},undefined,registry)
}

const planned = (key: string, difficulty: 2 | 3, ...writePaths: string[]) => ({...sub(key,[],difficulty),writePaths})

it.each(['connection','path'] as const)('dispatches an independent third task past a blocked second task (%s)', async constraint => {
  configure(constraint === 'connection' ? 1 : 2)
  const paths = constraint === 'connection' ? ['a1.txt','a2.txt','b1.txt'] : ['src/panel','src/panel/state.ts','src/panel-old/other.ts']
  const second = constraint === 'connection' ? 'a' : 'b'
  const third = constraint === 'connection' ? 'b' : 'a'
  script.plan = {summary:'three ready',subtasks:[
    planned('a1',2,paths[0]),planned('a2',second === 'a' ? 2 : 3,paths[1]),planned('b1',third === 'a' ? 2 : 3,paths[2])
  ]}
  const gates = new Map(['a1','a2','b1'].map(key => [key,rendezvous()]))
  const started: string[] = [], active = new Set<string>()
  let peak = 0
  script.exec = async (cwd,model,prompt) => {
    const key = /write (\w+)\.txt/.exec(prompt)![1]
    active.add(key)
    peak = Math.max(peak,active.size)
    started.push(key + ':' + model)
    await gates.get(key)!.ready
    active.delete(key)
    const path = constraint === 'path' && key === 'a1' ? 'src/panel/view.ts' : paths[['a1','a2','b1'].indexOf(key)]
    mkdirSync(dirname(join(cwd,path)),{recursive:true})
    writeFileSync(join(cwd,path),key)
    return true
  }
  const {id} = await auto()
  try {
    await vi.waitFor(() => expect(started.length).toBeGreaterThanOrEqual(2),{timeout:35_000})
    expect([...started].sort()).toEqual(['a1:a-model','b1:'+third+'-model'])
    expect(jobs.list().find(j=>j.id===id)!.subtasks[1]).toMatchObject({status:'waiting',attempts:[]})
    gates.get('a1')!.release()
    await vi.waitFor(() => expect(started).toContain('a2:'+second+'-model'),{timeout:35_000})
    expect([...active].sort()).toEqual(['a2','b1'])
    expect(peak).toBe(2)
  } finally {
    for (const gate of gates.values()) gate.release()
    await settle(id)
  }
  const job = jobs.list().find(j=>j.id===id)!
  expect(job.status).toBe('review')
  expect(job.subtasks.map(s=>s.attempts.map(a=>a.ref.agent))).toEqual([['a'],[second],[third]])
})

it('waits for the new connection on quality retry, without recording or sending the next attempt early', async () => {
  configure(1,true)
  script.plan = {summary:'switch connection',subtasks:[planned('retry',2,'retry.txt'),planned('held',3,'held.txt')]}
  const bStarted = rendezvous(), releaseB = rendezvous()
  const calls: string[] = []
  script.exec = async (cwd,model,prompt) => {
    const key = /write (\w+)\.txt/.exec(prompt)![1]
    calls.push(key + ':' + model)
    if (key === 'held') { bStarted.release(); await releaseB.ready }
    writeFileSync(join(cwd,key+'.txt'),model)
    return true
  }
  script.review = (_cwd,prompt) => ({pass:!prompt.includes('retry.txt') || calls.includes('retry:b-model'),feedback:'correct the first result'})
  const {id} = await auto()
  try {
    await bStarted.ready
    await vi.waitFor(() => {
      const task = jobs.list().find(j=>j.id===id)!.subtasks[0]
      const waiting = jobs.getEvents(task.id).some(e => e.event.kind === 'phase' &&
        e.event.text.startsWith('等待派单 · ') && e.event.text.includes('连接并发已满'))
      expect(waiting || calls.includes('retry:b-model')).toBe(true)
    },{timeout:35_000})
    expect(calls).not.toContain('retry:b-model')
    const task = jobs.list().find(j=>j.id===id)!.subtasks[0]
    expect(task.status).toBe('waiting')
    expect(task.attempts.map(a=>[a.ref.agent,a.phase])).toEqual([['a','rejected']])
  } finally {
    releaseB.release()
    await settle(id)
  }
  expect(jobs.list().find(j=>j.id===id)!.status).toBe('review')
  expect(calls.filter(c=>c.startsWith('retry:'))).toEqual(['retry:a-model','retry:b-model'])
})

it('prioritizes the newly ready critical path when a global execution slot is released', async () => {
  configure(1)
  settings.save({...settings.get(),maxParallel:1})
  script.plan = {summary:'one slot',subtasks:[
    planned('independent',2,'independent.txt'),planned('root',2,'root.txt'),
    {...planned('child',2,'child.txt'),dependsOn:['root']},
    {...planned('grandchild',2,'grandchild.txt'),dependsOn:['child']}
  ]}
  const starts: string[] = []
  const execute = script.exec
  script.exec = (cwd,model,prompt) => {
    starts.push(/write (\w+)\.txt/.exec(prompt)![1])
    return execute(cwd,model,prompt)
  }
  const completed = await settle((await auto()).id)
  expect(completed.status).toBe('review')
  expect(starts.slice(0,2)).toEqual(['root','child'])
  expect(starts.slice(2).sort()).toEqual(['grandchild','independent'])
})
