import { randomUUID } from 'node:crypto'
import { lstat, mkdir, open, readdir, realpath, rename, unlink } from 'node:fs/promises'
import { basename, isAbsolute, join, relative } from 'node:path'
import { homedir } from 'node:os'
import type { JobMode, SkillDraft, SkillEntry } from '../shared/types'
import { permissionCommands } from '../shared/promptTemplates'
import { safeName, validateWorkspacePath } from './core/agents/apiWorkspace'
import { readScopedText } from './core/workbench'
import { requireRepoRoot } from './projects'
import { builtinSkills } from './builtinSkills'

const maxSkills = 50
const maxBytes = 64 * 1024
const reserved = new Set([...Object.keys(permissionCommands), 'clear', 'btw'])
const allowedModes: JobMode[] = ['auto', 'manual', 'consensus']
type Scope = SkillDraft['scope']
const dirs = { project: '.baton/skills', global: 'skills' }

function checkTrigger(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(value) || reserved.has(value) || !safeName(value)) {
    throw new Error('Skill 触发词无效或与保留指令冲突')
  }
}

function checkScope(value: unknown): asserts value is Scope {
  if (value !== 'project' && value !== 'global') throw new Error('只能管理项目或全局 Skill')
}

function modesOf(value: unknown): JobMode[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.some(mode => !allowedModes.includes(mode))) throw new Error('Skill 模式无效')
  return [...new Set<JobMode>(value)]
}

function scalar(value: string, yaml = false): string {
  if (yaml) {
    if (value.startsWith('"')) value = /^("(?:\\.|[^"\\])*")[ \t]+#.*$/.exec(value)?.[1] ?? value
    else if (value.startsWith("'")) value = /^('(?:''|[^'])*')[ \t]+#.*$/.exec(value)?.[1] ?? value
    else value = value.replace(/[ \t]+#.*/, '').trimEnd()
  }
  if (value.startsWith('"')) return JSON.parse(value)
  if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1).replace(/''/g, "'")
  return value
}

function blockDescription(lines: string[], style: string) {
  const first = lines.find(line => line.trim())
  if (!first) return ''
  const indent = /^ +/.exec(first)?.[0].length
  if (!indent) throw new Error('Skill 多行说明缩进无效')
  const body = lines.map(line => {
    if (!line.trim()) return ''
    if (!line.startsWith(' '.repeat(indent))) throw new Error('Skill 多行说明缩进无效')
    return line.slice(indent)
  })
  while (body.at(-1) === '') body.pop()
  let description = body.join('\n')
  if (style[0] === '>') {
    let i = 0
    description = ''
    while (body[i] === '') { description += '\n'; i++ }
    while (i < body.length) {
      const line = body[i]
      description += line
      let next = i + 1
      while (body[next] === '') next++
      if (next < body.length) {
        const blanks = next - i - 1
        const literal = /^[ \t]/.test(line) || /^[ \t]/.test(body[next])
        description += literal ? '\n'.repeat(blanks + 1) : blanks ? '\n'.repeat(blanks) : ' '
      }
      i = next
    }
  }
  return style.endsWith('-') ? description : description + '\n'
}

const frontmatter = /^(?:\uFEFF)?---[ \t]*\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)/m
const metaField = /^([a-z][\w-]*):[ \t]*(.*?)[ \t]*$/i

export function parseSkill(raw: string, fallback: string, external = false): Omit<SkillDraft, 'scope'> {
  const match = frontmatter.exec(raw)
  const meta = new Map<string, string>()
  let descriptionBlock: string | undefined
  let content = raw
  if (match?.index === 0) {
    const lines = match[1].split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      const field = metaField.exec(lines[i])
      if (!field) continue
      const [, key, value] = field
      if (key === 'description') {
        descriptionBlock = undefined
        const style = /^([>|]-?)(?:[ \t]+#.*)?$/.exec(value)?.[1]
        if (style) {
          const body = []
          while (i + 1 < lines.length && (!lines[i + 1].trim() || /^[ \t]/.test(lines[i + 1]))) body.push(lines[++i])
          descriptionBlock = blockDescription(body, style)
          continue
        }
      }
      // Nested and unrelated Agent Skills metadata cannot override a recognized field.
      if (['trigger', 'name', 'title', 'description', 'modes'].includes(key)) meta.set(key, value)
    }
    content = raw.slice(match[0].length)
  } else if (external && /^(?:\uFEFF)?---[ \t]*(?:\r?\n|$)/.test(raw)) {
    throw new Error('Skill frontmatter 未闭合')
  }
  const value = meta.get('trigger') ?? meta.get('name')
  const trigger = value === undefined ? fallback : scalar(value, external || !meta.has('trigger'))
  checkTrigger(trigger)
  const title = scalar(meta.get('title') ?? '', external) || /^#\s+(.+?)\s*$/m.exec(content)?.[1] || trigger
  const description = descriptionBlock ?? scalar(meta.get('description') ?? '', external)
  if (typeof title !== 'string' || typeof description !== 'string' || !content.trim()) throw new Error('Skill 标题或正文无效')
  const list = meta.get('modes')
  const modes = list === undefined ? undefined : modesOf(list.replace(/^\[(.*)\]$/, '$1').split(',').map(v => scalar(v.trim())).filter(Boolean))
  return { trigger, title, description, content, modes }
}

export function serializeSkill(draft: SkillDraft): string {
  checkScope(draft?.scope)
  checkTrigger(draft.trigger)
  if (typeof draft.title !== 'string' || !draft.title.trim() || typeof draft.content !== 'string' || !draft.content.trim() ||
      (draft.description !== undefined && typeof draft.description !== 'string')) throw new Error('请填写有效的 Skill 标题、说明和正文')
  const modes = modesOf(draft.modes)
  const lines = ['---', 'trigger: ' + draft.trigger, 'title: ' + JSON.stringify(draft.title)]
  if (draft.description) lines.push('description: ' + JSON.stringify(draft.description))
  if (modes) lines.push('modes: [' + modes.join(', ') + ']')
  const text = [...lines, '---', draft.content].join('\n')
  if (Buffer.byteLength(text) > maxBytes) throw new Error('Skill 文件不能超过 64 KiB')
  return text
}

async function readEntry(root: string, scope: Scope, stem: string, folder: boolean): Promise<SkillEntry | undefined> {
  const path = dirs[scope] + '/' + stem + (folder ? '/SKILL.md' : '.md')
  try {
    const file = await readScopedText(root, path, maxBytes)
    if (file.truncated) return
    const skill = parseSkill(file.text, stem)
    const references = folder ? await referenceFiles(root, dirs[scope] + '/' + stem) : []
    return { ...skill, description: skill.description ?? '', scope, id: scope + ':' + skill.trigger,
      filePath: join(root, path), editable: stem === skill.trigger, sizeBytes: Buffer.byteLength(file.text),
      ...(references.length ? { references } : {}) }
  } catch { /* Ignore an unreadable, unsafe or malformed entry independently. */ }
}

async function entries(root: string, scope: Scope): Promise<SkillEntry[]> {
  const dir = dirs[scope]
  const names = await readdir(await validateWorkspacePath(root, dir), { withFileTypes: true })
  // Flat files win over directory copies. Stable ordering also resolves colliding frontmatter triggers.
  names.sort((a, b) => Number(b.isFile()) - Number(a.isFile()) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  const result = new Map<string, SkillEntry>()
  for (const item of names) {
    if (!safeName(item.name) || item.name.includes('\\')) continue
    const folder = item.isDirectory()
    if (!folder && !(item.isFile() && item.name.endsWith('.md'))) continue
    const stem = folder ? item.name : basename(item.name, '.md')
    let skill = await readEntry(root, scope, stem, folder)
    if (!skill || result.has(skill.trigger)) continue
    // An alias whose name sorts first must not hide the editable override written by save().
    if (!skill.editable) {
      for (const nested of [false, true]) {
        const canonical = await readEntry(root, scope, skill.trigger, nested)
        if (canonical?.editable) { skill = canonical; break }
      }
    }
    result.set(skill.trigger, skill)
    if (result.size === maxSkills) break
  }
  return [...result.values()]
}

const externalDir = '.agents/skills'
const maxExternalSkills = 50
const maxExternalSlots = 1024
const maxReferences = 64
const maxReferenceEntries = 512
const maxReferenceDepth = 8
type ExternalScope = 'external-global' | 'external-project'

function visibleName(name: string) {
  return safeName(name) && !name.startsWith('.') && !name.includes('\\') && name.toLowerCase() !== 'node_modules'
}

function below(root: string, target: string) {
  const path = relative(root, target).replace(/\\/g, '/')
  return path && !isAbsolute(path) && path.split('/').every(visibleName) ? path : undefined
}

async function referenceFiles(root: string, skillPath: string) {
  const files: string[] = []
  let examined = 0
  async function scan(path: string, depth: number): Promise<void> {
    if (depth > maxReferenceDepth || files.length >= maxReferences || examined >= maxReferenceEntries) return
    try {
      const dir = await validateWorkspacePath(root, skillPath + '/' + path)
      const names = await readdir(dir, { withFileTypes: true })
      names.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
      for (const item of names) {
        if (files.length >= maxReferences || examined++ >= maxReferenceEntries) break
        if (!visibleName(item.name) || (!item.isDirectory() && !item.isFile())) continue
        const child = path + '/' + item.name
        try {
          if (item.isDirectory()) await scan(child, depth + 1)
          else if ((await lstat(await validateWorkspacePath(root, skillPath + '/' + child))).isFile()) files.push(child)
        } catch { /* A reference changing or leaving scope is omitted independently. */ }
      }
    } catch { /* Missing, unreadable or unsafe reference directories are not indexed. */ }
  }
  await scan('references', 1)
  return files
}

async function externalRoot(root?: string) {
  if (!root) return
  try {
    const path = await realpath(await validateWorkspacePath(root, externalDir))
    const stat = await lstat(path)
    if (stat.isDirectory()) return { path, dev: stat.dev, ino: stat.ino }
  } catch { /* Missing and unsafe roots are not sources. */ }
}

type ExternalRoot = NonNullable<Awaited<ReturnType<typeof externalRoot>>>
async function sameRoot(root: ExternalRoot) {
  const stat = await lstat(root.path)
  return stat.isDirectory() && stat.dev === root.dev && stat.ino === root.ino && await realpath(root.path) === root.path
}

async function externalEntries(root: ExternalRoot | undefined, scope: ExternalScope, trustedGlobal?: ExternalRoot) {
  const result = new Map<string, SkillEntry>()
  if (!root) return []
  try {
    if (!await sameRoot(root)) return []
    const names = await readdir(root.path, { withFileTypes: true })
    names.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    const candidates = names.filter(item => visibleName(item.name) && (item.isDirectory() || item.isSymbolicLink()))
      .slice(0, maxExternalSlots)
    for (const item of candidates) {
      try {
        // Resolve only the skill slot. Never follow SKILL.md or reference-file links.
        // Project aliases may point into the already-authorized global standard root.
        const slot = join(root.path, item.name)
        const target = await realpath(slot)
        const ownPath = below(root.path, target)
        const anchor = ownPath ? root : item.isSymbolicLink() ? trustedGlobal : undefined
        const path = anchor ? (ownPath ?? below(anchor.path, target)) : undefined
        if (!anchor || !path || !await sameRoot(root) || !await sameRoot(anchor)) continue
        const targetDir = await validateWorkspacePath(anchor.path, path)
        if (!(await lstat(targetDir)).isDirectory()) continue
        const file = await readScopedText(anchor.path, path + '/SKILL.md', maxBytes)
        if (file.truncated) continue
        const skill = parseSkill(file.text, item.name, true)
        if (result.has(skill.trigger)) continue
        const references = await referenceFiles(anchor.path, path)
        if (await realpath(slot) !== target || !await sameRoot(anchor) || !await sameRoot(root)) continue
        result.set(skill.trigger, { ...skill, description: skill.description ?? '', scope, id: scope + ':' + skill.trigger,
          filePath: join(slot, 'SKILL.md'), editable: false, sizeBytes: Buffer.byteLength(file.text),
          ...(references.length ? { references } : {}) })
        if (result.size === maxExternalSkills) break
      } catch { /* A malformed, oversized, changed or unsafe skill doesn't hide its siblings. */ }
    }
  } catch { /* A missing or unavailable source doesn't hide other scopes. */ }
  return [...result.values()]
}

export class LocalSkills {
  private pending = Promise.resolve()
  constructor(private readonly userData: string, private readonly home = homedir()) {}

  private async roots(repoPath?: string) {
    return { global: this.userData, project: repoPath === undefined ? undefined : await requireRepoRoot(repoPath) }
  }

  private async listAt(roots: { global: string; project?: string }) {
    const result = new Map<string, SkillEntry>(builtinSkills.map(entry => [entry.trigger, entry]))
    const [standardGlobal, standardProject] = await Promise.all([externalRoot(this.home), externalRoot(roots.project)])
    const [externalGlobal, externalProject] = await Promise.all([
      externalEntries(standardGlobal, 'external-global'),
      externalEntries(standardProject, 'external-project', standardGlobal)
    ])
    // An independent shared cap; prefer project triggers when external sources are full.
    // Managed scopes are always retained even if both community directories are crowded.
    const externalTriggers = new Set([...new Set([...externalProject, ...externalGlobal].map(entry => entry.trigger))]
      .slice(0, maxExternalSkills))
    const layers = [
      externalGlobal.filter(entry => externalTriggers.has(entry.trigger)),
      externalProject.filter(entry => externalTriggers.has(entry.trigger)),
      await entries(roots.global, 'global').catch(() => []),
      roots.project ? await entries(roots.project, 'project').catch(() => []) : []
    ]
    for (const layer of layers) {
      for (const entry of layer) {
        const shadowed = result.get(entry.trigger)
        const overrides = shadowed ? [shadowed.scope, ...(shadowed.overrides ?? [])] : undefined
        result.set(entry.trigger, overrides ? { ...entry, overrides } : entry)
      }
    }
    return [...result.values()].sort((a,b) => a.trigger.localeCompare(b.trigger))
  }

  async list(repoPath?: string) { return this.listAt(await this.roots(repoPath)) }

  // Keep capacity checks and atomic replacement ordered across concurrent renderer requests.
  private change(scope: Scope, repoPath: string | undefined, edit: (root: string) => Promise<void>) {
    const mutate = async () => {
      checkScope(scope)
      const roots = await this.roots(repoPath)
      const root = roots[scope]
      if (!root) throw new Error('请选择 Git 项目目录')
      await edit(root)
      return this.listAt(roots)
    }
    const next = this.pending.then(mutate)
    this.pending = next.then(() => undefined, () => undefined)
    return next
  }

  async save(draft: SkillDraft, repoPath?: string) {
    const text = serializeSkill(draft)
    const { scope, trigger } = draft
    return this.change(scope, repoPath, async root => {
      const dir = dirs[scope]
      await mkdir(await validateWorkspacePath(root, dir), { recursive: true })
      const path = dir + '/' + trigger + '.md'
      const target = await validateWorkspacePath(root, path)
      const existing = await entries(root, scope)
      if (!existing.some(e => e.trigger === trigger) && existing.length >= maxSkills) throw new Error('每层最多保存 50 个 Skill')
      if (await lstat(target).catch((e: NodeJS.ErrnoException) => { if (e.code !== 'ENOENT') throw e })) {
        const old = await readScopedText(root, path, maxBytes)
        if (old.truncated || parseSkill(old.text, trigger).trigger !== trigger) throw new Error('同名文件已被其他 Skill 使用')
      }
      const tmpPath = dir + '/' + randomUUID() + '.tmp'
      const tmp = await validateWorkspacePath(root, tmpPath)
      const file = await open(tmp, 'wx')
      try {
        try { await file.writeFile(text) } finally { await file.close() }
        await rename(await validateWorkspacePath(root, tmpPath), await validateWorkspacePath(root, path))
      } finally {
        await unlink(await validateWorkspacePath(root, tmpPath)).catch((e: NodeJS.ErrnoException) => { if (e.code !== 'ENOENT') throw e })
      }
    })
  }

  async delete(trigger: string, scope: Scope, repoPath?: string) {
    checkTrigger(trigger)
    return this.change(scope, repoPath, async root => {
      const dir = dirs[scope]
      for (const name of [trigger + '.md', trigger + '/SKILL.md']) {
        const path = dir + '/' + name
        const target = await validateWorkspacePath(root, path)
        const file = await readScopedText(root, path, maxBytes).catch((e: NodeJS.ErrnoException) => { if (e.code !== 'ENOENT') throw e })
        if (!file || file.truncated || parseSkill(file.text, trigger).trigger !== trigger) continue
        await unlink(target)
        return
      }
      throw new Error('找不到可删除的 Skill 文件')
    })
  }
}
