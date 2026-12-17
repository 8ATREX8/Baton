import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { formatProjectRulesForPrompt, initProjectRules, inspectProjectRules } from './projectRules'
import { SettingsStore } from './settings'

vi.mock('./projects', async importOriginal => ({
  ...await importOriginal<typeof import('./projects')>(), requireRepoRoot: async (path: string) => path
}))
let base: string, root: string
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'baton-rules-'))
  root = join(base,'repo')
  await mkdir(root)
})
afterEach(() => rm(base,{recursive:true,force:true}))

it('selects complete tiers in order; missing, empty and disabled rules add no text', async () => {
  expect(await formatProjectRulesForPrompt(root)).toBe('')
  for (const file of ['AGENTS.md','CLAUDE.md']) await writeFile(join(root,file),'约定来自 '+file)
  expect((await inspectProjectRules(root)).sources.map(s => s.path)).toEqual(['AGENTS.md','CLAUDE.md'])
  await writeFile(join(root,'BATON.md'),'')
  expect(await formatProjectRulesForPrompt(root)).toBe('')
  await mkdir(join(root,'.baton'))
  await writeFile(join(root,'.baton','rules.md'),'首选')
  await writeFile(join(root,'BATON.md'),'第二份')
  const info = await inspectProjectRules(root,false)
  expect(info.enabled).toBe(false)
  expect(info.sources.map(s => s.path)).toEqual(['.baton/rules.md','BATON.md'])
  expect(info.preview).toContain('首选')
  expect(await formatProjectRulesForPrompt(root)).not.toContain('AGENTS')
  expect(await formatProjectRulesForPrompt(root,false)).toBe('')
})

it('limits the whole injected block in Unicode characters and reads a bounded UTF-8 prefix', async () => {
  await writeFile(join(root,'BATON.md'),'😀'.repeat(20000)+'尾巴')
  const info = await inspectProjectRules(root)
  expect(info.truncated).toBe(true)
  expect(info.sources[0].truncated).toBe(true)
  expect(info.sources[0].chars).toBe(16384)
  for (const limit of [2000,8000]) {
    const prompt = await formatProjectRulesForPrompt(root,true,limit)
    expect(Array.from(prompt)).toHaveLength(limit)
    expect(prompt).toContain('已截断')
    expect(prompt).not.toMatch(/尾巴|�/u)
    expect(Array.from(prompt).some(c => /^[\uD800-\uDFFF]$/.test(c))).toBe(false)
  }
})

it('ignores escaped rules and refuses to initialize through a directory junction', async () => {
  await writeFile(join(base,'rules.md'),'不可读内容')
  await symlink(base,join(root,'.baton'),'junction')
  expect(await formatProjectRulesForPrompt(root)).toBe('')
  await expect(initProjectRules(root)).rejects.toThrow()
  expect(await readFile(join(base,'rules.md'),'utf8')).toBe('不可读内容')
})

it('initializes exclusively, keeping edits on a second request', async () => {
  const results = await Promise.allSettled([initProjectRules(root),initProjectRules(root)])
  expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1)
  expect((await inspectProjectRules(root)).preview).toMatch(/技术栈[\s\S]+目录约定[\s\S]+代码规范[\s\S]+校验命令[\s\S]+禁止事项/)
  await writeFile(join(root,'.baton','rules.md'),'人工维护')
  await expect(initProjectRules(root)).rejects.toThrow('已存在')
  expect((await inspectProjectRules(root)).preview).toContain('人工维护')
})

it('preserves a boolean project override on restart and uses the default for legacy or malformed values', () => {
  const store = new SettingsStore(base)
  for (const value of [false,true,'false',undefined]) {
    store.save({...store.get(), repos:{[root]:{...store.repo(root), injectProjectRules:value as boolean}}})
    expect(new SettingsStore(base).repo(root).injectProjectRules).toBe(typeof value === 'boolean' ? value : undefined)
  }
})
