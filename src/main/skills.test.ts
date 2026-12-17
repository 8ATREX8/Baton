import { link, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { LocalSkills, parseSkill, serializeSkill } from './skills'
import type { SkillDraft } from '../shared/types'
import { requireRepoRoot } from './projects'

vi.mock('./projects', async importOriginal => {
  const original = await importOriginal<typeof import('./projects')>()
  return { ...original, requireRepoRoot: vi.fn() }
})
let base: string, root: string, user: string, home: string, skills: LocalSkills
const draft: SkillDraft = { scope:'project', trigger:'review', title:'标题 "审阅"', description:'第一行\n---\n第二行', modes:['manual','consensus'], content:'# 审阅\n保留正文。\n' }
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'baton-skills-'))
  root = join(base,'repo')
  user = join(base,'user')
  home = join(base,'home')
  await Promise.all([mkdir(root), mkdir(user), mkdir(home)])
  vi.mocked(requireRepoRoot).mockResolvedValue(root)
  skills = new LocalSkills(user, home)
})
afterEach(() => rm(base, {recursive:true, force:true}))

it('preserves markdown and quoted metadata and accepts both mode syntaxes', () => {
  expect(parseSkill(serializeSkill(draft), 'other')).toEqual({
    trigger:draft.trigger, title:draft.title, description:draft.description, content:draft.content, modes:draft.modes
  })
  for (const modes of ['auto, manual', '[auto, "manual"]']) {
    expect(parseSkill('---\r\nmodes: '+modes+'\r\n---\r\n# 标题\r\n正文', 'folder')).toMatchObject({trigger:'folder',title:'标题',modes:['auto','manual']})
  }
  expect(parseSkill('a\n---\nexample\n---\n', 'sample')).toMatchObject({trigger:'sample', title:'sample', content:'a\n---\nexample\n---\n'})
})

it('discovers both layouts; deleting an override reveals the next scope', async () => {
  expect((await skills.list()).map(x => x.trigger)).toEqual(['de-slop','debug','grill','prove-it','refactor','review','spec','test','tidy'])
  await skills.save({...draft, scope:'global', content:'全局审阅'})
  const nested = join(root,'.baton','skills','review')
  await mkdir(nested, {recursive:true})
  await writeFile(join(nested,'SKILL.md'), '# 项目审阅\n只读')
  const review = async () => (await new LocalSkills(user, home).list(root)).find(x => x.trigger === 'review')
  expect(await review()).toMatchObject({scope:'project', title:'项目审阅', editable:true, overrides:['global','builtin']})
  await skills.save(draft, root)
  expect(await review()).toMatchObject({scope:'project', content:draft.content, title:draft.title, overrides:['global','builtin']})
  await skills.delete('review','project',root)
  expect(await review()).toMatchObject({title:'项目审阅', overrides:['global','builtin']})
  await skills.delete('review','project',root)
  expect(await review()).toMatchObject({scope:'global',content:'全局审阅', overrides:['builtin']})
  const restored = (await skills.delete('review','global',root)).find(x => x.trigger === 'review')
  expect(restored).toMatchObject({scope:'builtin',editable:false})
  expect(restored?.overrides).toBeUndefined()
})

it('rejects invalid triggers, scopes, modes and oversized saves before creating files', async () => {
  for (const trigger of ['../x','a\\b','A','a'.repeat(33),'con','clear','auto','ask','plan','btw']) {
    await expect(skills.save({...draft,trigger}, root)).rejects.toThrow()
    await expect(skills.delete(trigger,'project',root)).rejects.toThrow()
  }
  await expect(skills.save({...draft,scope:'builtin'} as unknown as SkillDraft, root)).rejects.toThrow()
  await expect(skills.save({...draft,modes:['admin']} as unknown as SkillDraft, root)).rejects.toThrow()
  await expect(skills.save({...draft,content:'甲'.repeat(24000)}, root)).rejects.toThrow('64 KiB')
  await expect(skills.save(draft)).rejects.toThrow('项目')
  expect(await readdir(root)).toEqual([])
})

it('confines discovery and writes to the scope, including junctions and hard links', async () => {
  const outside = join(base, 'outside')
  await mkdir(outside)
  await writeFile(join(outside,'review.md'), '范围外资料')
  await symlink(outside, join(user,'skills'), 'junction')
  expect((await skills.list()).find(s => s.trigger === 'review')?.scope).toBe('builtin')
  await expect(skills.save({...draft,scope:'global'})).rejects.toThrow()
  await expect(skills.delete('review','global')).rejects.toThrow()
  const dir = join(root,'.baton','skills')
  await mkdir(dir,{recursive:true})
  await link(join(outside,'review.md'), join(dir,'review.md'))
  await symlink(outside, join(dir,'nested'),'junction')
  expect((await skills.list(root)).some(x => x.scope === 'project')).toBe(false)
  await expect(skills.save(draft,root)).rejects.toThrow()
  await expect(skills.delete('review','project',root)).rejects.toThrow()
  expect(await readFile(join(outside,'review.md'),'utf8')).toBe('范围外资料')
})

it('caps each scope and skips oversized files without publishing partial skills', async () => {
  const dir = join(user,'skills')
  await mkdir(dir)
  await writeFile(join(dir,'huge.md'),'x'.repeat(65537))
  await Promise.all(Array.from({length:49}, (_,i) => writeFile(join(dir,'skill'+i+'.md'), '示例')))
  const saves = await Promise.allSettled(['one','two'].map(trigger => skills.save({...draft,scope:'global',trigger})))
  expect(saves.map(r => r.status)).toEqual(['fulfilled','rejected'])
  expect((await skills.list()).filter(s => s.scope === 'global')).toHaveLength(50)
  expect(await readdir(dir)).not.toContain('two.md')
})

it('does not overwrite a flat file declaring a different trigger', async () => {
  await mkdir(join(user,'skills'))
  await writeFile(join(user,'skills','review.md'),'---\ntrigger: inspect\n---\n说明')
  expect(await skills.list()).toContainEqual(expect.objectContaining({trigger:'inspect',scope:'global',editable:false}))
  await expect(skills.save({...draft,scope:'global'})).rejects.toThrow('其他 Skill')
  await expect(skills.delete('review','global')).rejects.toThrow()
  await writeFile(join(user,'skills','alias.md'),'---\ntrigger: inspect\n---\n别名正文')
  await skills.save({...draft,scope:'global',trigger:'inspect'})
  expect((await skills.list()).find(s => s.trigger === 'inspect')).toMatchObject({editable:true,content:draft.content})
  await skills.delete('inspect','global')
  expect((await skills.list()).find(s => s.trigger === 'inspect')).toMatchObject({editable:false,content:'别名正文'})
})

it('prefers a valid trigger, then a standard name, then the folder name; ignores nested and unknown metadata', () => {
  const input = '---\nname: standard-name # installed\nlicense: MIT\nmetadata:\n  trigger: clear\n  description: ignored\nallowed-tools: Bash\n---\n# 正文\n说明'
  expect(parseSkill(input, 'folder')).toMatchObject({trigger:'standard-name',title:'正文',description:''})
  expect(parseSkill(input.replace('license: MIT', 'trigger: preferred'), 'folder').trigger).toBe('preferred')
  expect(parseSkill(input.replace('name: standard-name # installed\n', ''), 'folder').trigger).toBe('folder')
  expect(() => parseSkill(input.replace('standard-name', 'clear'), 'folder')).toThrow('触发词')
  expect(() => parseSkill(input.replace('license: MIT', 'trigger: ../escape'), 'folder')).toThrow('触发词')
})

it.each([
  ['>','一行 第二行\n新段\n'],
  ['>-','一行 第二行\n新段'],
  ['|','一行\n第二行\n\n新段\n'],
  ['|-','一行\n第二行\n\n新段']
])('supports YAML description block style %s and preserves Markdown verbatim', (style, expected) => {
  const raw = '\uFEFF---\r\nname: compatible\r\ndescription: ' + style +
    ' # metadata\r\n  一行\r\n  第二行\r\n\r\n  新段\r\n\r\nmetadata:\r\n  extension: ignored\r\n---\r\n# 标题\r\n原文\r\n'
  expect(parseSkill(raw, 'folder')).toMatchObject({trigger:'compatible',description:expected,content:'# 标题\r\n原文\r\n'})
})

async function standardSkill(where: string, slot: string, raw: string) {
  const dir = join(where,'.agents','skills',slot)
  await mkdir(dir,{recursive:true})
  await writeFile(join(dir,'SKILL.md'),raw)
  return dir
}

it('indexes only safe relative references without reading their bytes into the body', async () => {
  const dir = await standardSkill(home, 'portable','---\nname: portable\n---\n简短正文')
  const refs = join(dir,'references')
  await mkdir(join(refs,'nested'),{recursive:true})
  await mkdir(join(refs,'.hidden'))
  const payload = 'NOT_IN_PROMPT'.repeat(20_000)
  await writeFile(join(refs,'guide.md'),payload)
  await writeFile(join(refs,'nested','extra.txt'),'本机参考')
  await writeFile(join(refs,'.hidden','secret.txt'),'隐藏内容')
  const outside = join(base,'outside')
  await mkdir(outside)
  await writeFile(join(outside,'leak.txt'),'范围外')
  await symlink(outside, join(refs,'escape'), 'junction')
  await link(join(outside,'leak.txt'), join(refs,'hard.txt'))
  const match = (await skills.list()).find(s => s.trigger === 'portable')
  expect(match).toMatchObject({scope:'external-global',editable:false,content:'简短正文',
    references:['references/guide.md','references/nested/extra.txt'], sizeBytes:expect.any(Number)})
  expect(match?.content).not.toContain('NOT_IN_PROMPT')
  expect(await readFile(join(refs,'guide.md'),'utf8')).toBe(payload)
})

it('keeps both external layers read-only with full priority and restores hidden sources after deletion', async () => {
  const rawGlobal = '---\nname: review\n---\n外部全局'
  const fromGlobal = await standardSkill(home,'review',rawGlobal)
  const rawProject = '---\nname: review\n---\n外部项目'
  const fromProject = await standardSkill(root,'review',rawProject)
  const review = async (repo?: string) => (await skills.list(repo)).find(x => x.trigger === 'review')
  expect(await review()).toMatchObject({scope:'external-global', content:'外部全局', editable:false, overrides:['builtin']})
  expect(await review(root)).toMatchObject({scope:'external-project', content:'外部项目', editable:false, overrides:['external-global','builtin']})
  await skills.save({...draft,scope:'global',content:'Baton 全局'})
  await skills.save({...draft,content:'Baton 项目'},root)
  expect(await review(root)).toMatchObject({scope:'project',overrides:['global','external-project','external-global','builtin']})
  for (const scope of ['external-global','external-project'] as const) {
    await expect(skills.save({...draft,scope} as unknown as SkillDraft,root)).rejects.toThrow('只能管理')
    await expect(skills.delete('review',scope as 'project',root)).rejects.toThrow('只能管理')
  }
  await skills.delete('review','project',root)
  expect(await review(root)).toMatchObject({scope:'global',overrides:['external-project','external-global','builtin']})
  await skills.delete('review','global',root)
  expect(await review(root)).toMatchObject({scope:'external-project',editable:false})
  expect(await readFile(join(fromGlobal,'SKILL.md'),'utf8')).toBe(rawGlobal)
  expect(await readFile(join(fromProject,'SKILL.md'),'utf8')).toBe(rawProject)
})

it('ignores unsafe external slots and malformed files; recognizes safe canonical Windows junctions', async () => {
  const global = await standardSkill(home, 'global-source','---\nname: reusable\n---\n共享来源')
  await standardSkill(root, 'ordinary','---\nname: ordinary\n---\n可见')
  await standardSkill(root, '.staging','---\nname: hidden\n---\n不可见')
  await standardSkill(root, 'node_modules','---\nname: package-skill\n---\n不可见')
  await standardSkill(root, 'broken','---\nname: broken\n没有闭合')
  await standardSkill(root, 'unsafe','---\nname: ../traverse\n---\n不可见')
  await standardSkill(root, 'massive','x'.repeat(65537))
  const physicalRoot = join(root,'.agents','skills')
  await writeFile(join(physicalRoot,'flat.md'),'平面文件不参与外部发现')
  await symlink(global, join(physicalRoot,'canonical-alias'),'junction')
  await symlink(join(physicalRoot,'ordinary'), join(physicalRoot,'in-root-alias'),'junction')
  const outside = join(base,'outside')
  await mkdir(outside)
  await writeFile(join(outside,'SKILL.md'),'---\nname: escaped\n---\n越界正文')
  await symlink(outside, join(physicalRoot,'outside'),'junction')
  const hard = join(physicalRoot,'hard')
  await mkdir(hard)
  await link(join(outside,'SKILL.md'), join(hard,'SKILL.md'))
  const ext = (await skills.list(root)).filter(entry => entry.scope.startsWith('external-'))
  expect(ext.map(entry => entry.trigger)).toEqual(['ordinary','reusable'])
  expect(ext.find(entry => entry.trigger === 'reusable')).toMatchObject({scope:'external-project', editable:false,overrides:['external-global']})
})

it('does not accept an external root itself linked outside an authorized parent', async () => {
  const other = await standardSkill(base,'rogue','---\nname: rogue\n---\n范围外')
  await mkdir(join(root,'.agents'))
  await symlink(join(other,'..'),join(root,'.agents','skills'),'junction')
  expect((await skills.list(root)).some(entry => entry.trigger === 'rogue')).toBe(false)
})

it('caps external skills separately without evicting managed overrides or builtins', async () => {
  const extGlobal = Array.from({length:52}, (_,i) => 'community'+String(i).padStart(2,'0'))
  await Promise.all(extGlobal.map(name => standardSkill(home,name,'---\nname: '+name+'\n---\n正文')))
  await standardSkill(root,'externalproject','目录回退')
  await skills.save({...draft,scope:'global',trigger:'global-custom'})
  await skills.save({...draft,trigger:'project-custom'},root)
  const listed = await skills.list(root)
  expect(listed.filter(entry => entry.scope.startsWith('external-'))).toHaveLength(50)
  expect(listed).toEqual(expect.arrayContaining([
    expect.objectContaining({trigger:'externalproject',scope:'external-project'}),
    expect.objectContaining({trigger:'global-custom',scope:'global'}),
    expect.objectContaining({trigger:'project-custom',scope:'project'}),
    expect.objectContaining({trigger:'prove-it',scope:'builtin'})
  ]))
})

it('keeps all nine original Chinese builtins valid, read-only and mode-independent', async () => {
  for (const entry of await skills.list()) {
    expect(parseSkill(entry.content,entry.trigger).trigger).toBe(entry.trigger)
    expect(entry).toMatchObject({id:'builtin:'+entry.trigger,scope:'builtin',editable:false})
    expect(entry.content).toContain('完成标准')
    expect(entry.modes).toBeUndefined()
    expect(Buffer.byteLength(entry.content)).toBeLessThan(64 * 1024)
  }
})
