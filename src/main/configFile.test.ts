import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { ConnectionRegistry } from './connections'
import { SettingsStore } from './settings'

// Fail only the final replacement in our temporary directory. File creation,
// contents, reloads and cleanup all go through the production stores and real fs.
const fault = vi.hoisted(() => ({ target:'', code:'', count:0, sources:[] as string[] }))
vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>()
  return { ...fs, renameSync(from: string, to: string) {
    if (to === fault.target) {
      fault.sources.push(from)
      if (fault.sources.length <= fault.count) throw Object.assign(new Error(fault.code), {code:fault.code})
    }
    fs.renameSync(from,to)
  } }
})

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(),'baton-dispatch-config-')) })
afterEach(() => {
  fault.target = ''
  rmSync(dir,{recursive:true,force:true})
})

function failRename(file: string, code: string, count: number) {
  Object.assign(fault,{ target:join(dir,file), code, count, sources:[] })
}

it.each(['EPERM','EBUSY','EACCES'])('keeps the saved handbook intact during a sharing violation (%s)',code=>{
  const store = new SettingsStore(dir)
  store.save({...store.get(),dispatchSoul:'初稿'})
  failRename('settings.json',code,2)
  const save = () => store.save({...store.get(),dispatchSoul:'核验后交付'})
  if (process.platform === 'win32') {
    save()
    expect(fault.sources).toHaveLength(3)
    expect(new Set(fault.sources).size).toBe(1)
    expect(new SettingsStore(dir).get().dispatchSoul).toBe('核验后交付')
  } else {
    expect(save).toThrow(code)
    expect(fault.sources).toHaveLength(1)
    expect(new SettingsStore(dir).get().dispatchSoul).toBe('初稿')
  }
  expect(readdirSync(dir)).toEqual(['settings.json'])
})

it('persists a changed member note across a Windows rename interruption',()=>{
  const registry = new ConnectionRegistry(dir, async ()=>'')
  const connection = registry.get('codex')!
  registry.save(connection)
  failRename('connections.json','EPERM',1)
  const save = () => registry.save({...connection,models:connection.models.map(m=>({...m,note:'只读核对'}))})
  if (process.platform === 'win32') {
    save()
    expect(fault.sources).toHaveLength(2)
    expect(new ConnectionRegistry(dir,async()=>'').get('codex')?.models[0].note).toBe('只读核对')
  } else {
    expect(save).toThrow('EPERM')
    expect(fault.sources).toHaveLength(1)
  }
  expect(readdirSync(dir)).toEqual(['connections.json'])
})

it.each(['EPERM','ENOSPC'])('does not replace or publish the registry on persistent %s',code=>{
  const registry = new ConnectionRegistry(dir, async ()=>'')
  registry.save(registry.get('codex')!)
  const file = join(dir,'connections.json')
  const before = readFileSync(file)
  failRename('connections.json',code,Infinity)
  expect(()=>registry.delete('codex')).toThrow(code)
  expect(fault.sources).toHaveLength(process.platform === 'win32' && code === 'EPERM' ? 6 : 1)
  expect(registry.get('codex')).toBeDefined()
  expect(readFileSync(file)).toEqual(before)
  expect(readdirSync(dir)).toEqual(['connections.json'])
})
