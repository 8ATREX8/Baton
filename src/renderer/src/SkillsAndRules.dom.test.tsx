// @vitest-environment happy-dom
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { BatonApi, JobInfo, ProjectRulesInfo, Settings, SkillEntry, Strategy } from '../../shared/types'
import Composer from './Composer'
import ConversationPane from './ConversationPane'
import { jobStreams } from './TurnBlocks'
import SettingsDialog from './SettingsDialog'
import SkillsPanel from './SkillsPanel'
import { invalidateSkills } from './skillsStore'
import { clearDraft, newDraftKey } from './composerDrafts'
import type { Models } from './ui'

const astra = { agent: 'codex', model: 'astra@high' }
const models: Models = { codex: [{ id: astra.model, label: '6.2 Astra · high', provider: 'openai', tier: 'strong' }] }
const ladders = { easy: [astra], medium: [astra], hard: [astra], design: [astra] }
const balanced = { id: 'balanced', name: '均衡', description: '均衡', planner: astra, reviewer: astra, ladders } as unknown as Strategy
const repo = 'C:/work/shop'
const chat: JobInfo = { id: 'first', title: '开始对话', prompt: '检查项目', mode: 'manual', manual: astra, manualChat: true,
  chatPermissionApplied: true, permissionMode: 'auto', status: 'answered', repoPath: repo, createdAt: 1,
  branch: '', baseBranch: 'main', worktreePath: '', subtasks: [] }

const skill = (trigger: string, scope: SkillEntry['scope'], over: Partial<SkillEntry> = {}): SkillEntry => ({
  id: scope + ':' + trigger, trigger, title: trigger + ' 标题', description: trigger + ' 说明', content: '【' + trigger + '】正文',
  scope, editable: scope === 'project' || scope === 'global',
  ...over
})
const review = skill('review', 'project', { title: '项目审阅', description: '按团队清单检查 API 改动', modes: ['auto'] })
const notes = skill('notes', 'global', { title: '会议纪要', description: '整理成行动项' })
const debug = skill('debug', 'builtin', { title: '根因定位', description: '根因定位', content: '先复现问题\n再定位根因' })
const SKILLS = [review, notes, debug]
const externalProject = skill('team-guide', 'external-project', { title: '团队规范', description: '团队规范之外\n还有发布要求',
  content: '读规范', filePath: repo + '/.agents/skills/team-guide/SKILL.md', sizeBytes: 2048,
  references: ['references/guide.md'], overrides: ['external-global', 'builtin'], modes: ['auto'] })
const externalGlobal = skill('cli-handbook', 'external-global', { content: 'Read the CLI guide.',
  filePath: 'G:/.agents/skills/cli-handbook/SKILL.md' })
const proveIt = skill('prove-it', 'builtin', { title: '验收证据', content: '给出真实命令与可核查证据。' })

let api: Record<string, ReturnType<typeof vi.fn>>, host: HTMLDivElement, root: Root
beforeEach(() => {
  invalidateSkills()
  api = {
    checkFolder: vi.fn<BatonApi['checkFolder']>().mockResolvedValue({ exists: true, git: true }),
    run: vi.fn<BatonApi['run']>().mockResolvedValue(chat),
    followUp: vi.fn<BatonApi['followUp']>().mockResolvedValue({ ...chat, id: 'second' }),
    getArcAgi2: vi.fn().mockRejectedValue(Error('offline')), getOctathlon: vi.fn<BatonApi['getOctathlon']>().mockRejectedValue(Error('offline')),
    getEvents: vi.fn<BatonApi['getEvents']>().mockResolvedValue([]),
    onTaskEvent: vi.fn<BatonApi['onTaskEvent']>().mockReturnValue(() => {}),
    getDiff: vi.fn<BatonApi['getDiff']>().mockResolvedValue([]),
    listSkills: vi.fn<BatonApi['listSkills']>().mockResolvedValue(SKILLS)
  }
  vi.stubGlobal('baton', api)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  localStorage.setItem('baton.mode', 'manual')
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  localStorage.clear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const render = (node: ReactNode) => act(async () => root.render(node))
const settingsOf = (over: Partial<Settings> = {}) => ({ activeStrategyId: balanced.id, maxParallel: 2, repos: {}, ...over }) as Settings
const home = (over: Partial<Settings> = {}) => <Composer repo={repo} models={models} connections={[]} strategies={[balanced]}
  settings={settingsOf(over)} onPickRepo={vi.fn()} onCreatedProject={vi.fn()} onStarted={vi.fn()} onOpenSettings={vi.fn()}/>
const settingsPage = (section: 'skills' | 'project', onSave: (s: Settings) => Promise<void> = vi.fn(async () => {}), s = settingsOf()) =>
  <SettingsDialog settings={s} strategies={[]} models={null} connections={[]} jobs={[]} onConnections={vi.fn(async () => {})}
    repo={repo} onSave={onSave} onStrategies={vi.fn()} initialSection={section} onClose={vi.fn()}/>
const $ = <T extends Element = HTMLElement>(s: string) => host.querySelector<T>(s)
const $$ = <T extends Element = HTMLElement>(s: string) => [...host.querySelectorAll<T>(s)]
const input = () => $<HTMLTextAreaElement>('textarea')!
const click = (el: Element) => act(async () => (el as HTMLElement).click())
const named = (text: string, scope: ParentNode = host) =>
  [...scope.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === text)!
const key = async (el: Element, k: string) => {
  const event = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true })
  await act(async () => { el.dispatchEvent(event) })
  return event
}
async function type(value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input(), value)
    input().dispatchEvent(new Event('input', { bubbles: true }))
  })
}
const change = (el: HTMLInputElement | HTMLTextAreaElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')!.set!.call(el, value)
  el.dispatchEvent(new Event('input', { bubbles: true }))
})
const field = (label: string) => $$<HTMLLabelElement>('.skill-form label.field').find(l => l.textContent?.startsWith(label))!
  .querySelector<HTMLInputElement | HTMLTextAreaElement>('input, textarea')!
const groups = () => $$('[role=listbox] [role=group]').map(g => ({
  name: g.getAttribute('aria-label'), items: [...g.querySelectorAll('[role=option] code')].map(c => c.textContent)
}))

it('groups the / menu into quick commands, skills and templates, with skills for other modes last and duplicates dropped', async () => {
  const templates = [{ id: 't1', trigger: 'handoff', title: '交接', content: '读交接' }, { id: 't2', trigger: 'review', title: '旧审阅模板', content: '旧' }]
  await render(home({ promptTemplates: templates }))
  expect(api.listSkills).toHaveBeenCalledExactlyOnceWith(repo)
  await type('/')
  expect(groups()).toEqual([
    { name: '快捷指令', items: ['/plan', '/auto', '/ask', '/goal', '/clear'] },
    { name: 'Skills', items: ['/notes', '/debug', '/review'] },
    { name: '自定义模板', items: ['/handoff'] }
  ])
  const rows = $$('.suggestion-skill')
  expect(rows.map(r => r.querySelector('.skill-scope')!.textContent)).toEqual(['全局', '内置', '项目'])
  // The built-in's description only repeats its title, so the row shows the body's first line instead.
  expect(rows[1].querySelector('.suggestion-skill-desc')!.textContent).toBe('先复现问题')
  expect(rows[2].hasAttribute('data-off-mode')).toBe(true)
  expect(rows[0].hasAttribute('data-off-mode')).toBe(false)
  // Arrow keys walk across the groups in the order shown.
  for (let i = 0; i < 6; i++) await key(input(), 'ArrowDown')
  expect($('[role=option][aria-selected=true] code')!.textContent).toBe('/debug')
  expect(input().getAttribute('aria-activedescendant')).toBe($('[role=option][aria-selected=true]')!.id)
  await key(input(), 'Escape')
  expect($('[role=listbox]')).toBeNull()
})


it('starts a native goal from the / menu without sending the slash token or changing permission', async () => {
  localStorage.setItem('baton.mode', 'auto')
  api.listSkills.mockResolvedValue([skill('goal','external-project')])
  await render(home({ promptTemplates: [{ id: 'g', trigger: 'goal', title: '旧目标', content: '旧' }] }))
  await type('/goa')
  expect(groups()).toEqual([{ name: '快捷指令', items: ['/goal'] }])
  await key(input(), 'Enter')
  expect(input().value).toBe('/goal ')
  expect(api.run).not.toHaveBeenCalled()
  await type('/goal 修派单\n验收：已配置的全量测试通过')
  await key(input(), 'Enter')
  expect(api.run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    goal: true, mode: 'auto', permissionMode: 'auto', prompt: '修派单\n验收：已配置的全量测试通过'
  }))
})

it('shows the goal above the composer and handles control commands without sending model messages', async () => {
  const goal = { ...chat, mode: 'auto', manualChat: undefined, status: 'running',
    goal: { status:'active', command:'npm test', linkDeps:false, repairs:0, resumedAt:1, phase:'checking' } } satisfies JobInfo
  api.controlGoal = vi.fn().mockResolvedValue(goal)
  const renderGoal = (turn: JobInfo) => render(<ConversationPane turns={[turn]} location={null} models={models} strategies={[balanced]}
    workbenchTab={null} onWorkbenchTab={vi.fn()} onSent={vi.fn()} onJump={vi.fn()}/>)
  await renderGoal(goal)
  expect($('[aria-label="派单目标"]')?.textContent).toContain('正在验证当前候选的全量检查')
  await type('我正在编辑的草稿')
  await click(named('暂停目标'))
  expect(api.controlGoal).toHaveBeenCalledExactlyOnceWith(goal.id, 'pause')
  expect(input().value).toBe('我正在编辑的草稿')
  await renderGoal({ ...goal, status:'review', goal:{ ...goal.goal, status:'paused' } })
  await type('/goal resume')
  await key(input(), 'Enter')
  expect(api.controlGoal).toHaveBeenLastCalledWith(goal.id, 'resume')
  expect(api.followUp).not.toHaveBeenCalled()
})

it('offers /goal in normal chat and sends it with the selected model and unchanged read-only permission', async () => {
  await render(home())
  await type('/plan')
  await key(input(), 'Tab')
  await type('/goa')
  expect(groups()).toEqual([{name:'快捷指令',items:['/goal']}])
  await key(input(), 'Enter')
  expect(input().value).toBe('/goal ')
  expect(api.run).not.toHaveBeenCalled()
  await type('/goal 核对 README\n交付：列出依据')
  await key(input(), 'Enter')
  expect(api.run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    goal: true, mode: 'manual', manualChat: true, manual:astra, permissionMode: 'plan',
    prompt: '核对 README\n交付：列出依据'
  }))
})

it('keeps a normal chat follow-up /goal in the same chat and gives it a distinct status bar label', async () => {
  const turn: JobInfo = { ...chat, permissionMode:'plan' }
  const renderChat = (job: JobInfo) => render(<ConversationPane turns={[job]} location={null} models={models} strategies={[balanced]}
    workbenchTab={null} onWorkbenchTab={vi.fn()} onSent={vi.fn()} onJump={vi.fn()}/>)
  await renderChat(turn)
  await type('/goal 核实交付说明')
  await key(input(), 'Enter')
  expect(api.followUp).toHaveBeenCalledExactlyOnceWith(turn.id, '核实交付说明', undefined, 'plan', true, undefined, {goal:true})
  await renderChat({ ...turn, goal: {kind:'chat', status:'answered', command:'', linkDeps:false, repairs:0, resumedAt:1,
    phase:'dispatch', reason:'未作代码验收'} })
  expect($('[aria-label="聊天目标"]')?.textContent).toContain('未作代码验收')
})

it('shows the current writable chat goal stage without dropping the earlier stage in activity history', async () => {
  const job: JobInfo = { ...chat, status:'running', goal:{kind:'chat',status:'active',command:'npm test',linkDeps:false,
    rounds:2,repairs:0,resumedAt:1,phase:'dispatch'},
    subtasks: ['first-stage','second-stage'].map((id,i) => ({id,key:id,title:'阶段 ' + (i + 1),prompt:'编辑',
      type:'feature',difficulty:2,acceptance:'验证',dependsOn:i ? ['first-stage'] : [],ladder:[astra],
      status:i ? 'running' : 'passed',attempts:[{n:1,ref:astra,startedAt:1,...(!i && {result:'passed' as const,finishedAt:2})}]}))
  }
  api.getEvents.mockImplementation(async id => [{taskId:id,sequence:1,ts:1,event:{kind:'text',
    text:id === 'second-stage' ? '第二阶段的实时输出' : '第一阶段的旧输出'}}])
  await render(<ConversationPane turns={[job]} location={null} models={models} strategies={[balanced]}
    workbenchTab={null} onWorkbenchTab={vi.fn()} onSent={vi.fn()} onJump={vi.fn()}/>)
  expect($('.turn-answer')?.textContent).toContain('第二阶段的实时输出')
  expect(jobStreams(job).map(s=>s.id)).toEqual([job.id,'first-stage','second-stage'])
})

it('filters skills by trigger, title and description and expands the picked skill at the caret', async () => {
  await render(home())
  const shown = async (query: string) => { await type(query); return groups().find(g => g.name === 'Skills')?.items ?? [] }
  expect(await shown('/deb')).toEqual(['/debug'])
  expect(await shown('/根因')).toEqual(['/debug'])
  expect(await shown('/api')).toEqual(['/review'])
  expect(await shown('/纪要')).toEqual(['/notes'])
  expect(await shown('/zzz')).toEqual([])
  expect($('[role=listbox]')!.textContent).toContain('没有匹配的指令')
  await type('前言\n/根因')
  expect((await key(input(), 'Enter')).defaultPrevented).toBe(true)
  expect(input().value).toBe('前言\n' + debug.content)
  expect($('[role=listbox]')).toBeNull()
  // With the caret inside a Chinese query, the rest of that word is replaced too.
  await type('/根因 补充')
  await act(async () => { input().focus(); input().setSelectionRange(2, 2); input().dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  expect(groups().find(g => g.name === 'Skills')!.items).toEqual(['/debug'])
  await key(input(), 'Enter')
  expect(input().value).toBe(debug.content + ' 补充')
  expect(api.run).not.toHaveBeenCalled()
})

it('offers /btw and the skills in a follow-up, inserting a skill with Tab', async () => {
  await render(<ConversationPane turns={[chat]} location={null} models={models} strategies={[balanced]}
    workbenchTab={null} onWorkbenchTab={vi.fn()} onSent={vi.fn()} onJump={vi.fn()}/>)
  expect(api.listSkills).toHaveBeenCalledWith(repo)
  await type('/')
  expect(groups()[0].items[0]).toBe('/btw')
  expect(groups()[1]).toEqual({ name: 'Skills', items: ['/notes', '/debug', '/review'] })
  await type('/not')
  await key(input(), 'Tab')
  expect(input().value).toBe(notes.content)
  expect(api.followUp).not.toHaveBeenCalled()
})

it('suggests external skills and new built-ins without changing mode ranking or auto-reading references', async () => {
  api.listSkills.mockResolvedValue([externalProject, externalGlobal, proveIt])
  await render(home())
  await type('/')
  expect(groups().find(g => g.name === 'Skills')!.items).toEqual(['/cli-handbook', '/prove-it', '/team-guide'])
  const external = $$('.suggestion-skill')[2]
  expect(external.querySelector('.skill-scope')?.textContent).toBe('外部项目')
  expect(external.querySelector('.skill-scope')?.getAttribute('title')).toBe('外部只读 Skill')
  expect(external.hasAttribute('data-off-mode')).toBe(true)
  expect(external.querySelector('.suggestion-skill-desc')?.textContent).toBe('团队规范之外 还有发布要求')
  await type('/team-g')
  expect((await key(input(), 'Tab')).defaultPrevented).toBe(true)
  expect(input().value).toBe(externalProject.content)
  expect(api.run).not.toHaveBeenCalled()
  await type('/prove')
  await key(input(), 'Enter')
  expect(input().value).toBe(proveIt.content)
})

it('refreshes slash skills promptly when returning from an installer and coalesces focus events', async () => {
  const now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  await render(home())
  await type('/team-g')
  expect(groups().find(g => g.name === 'Skills')).toBeUndefined()
  api.listSkills.mockResolvedValue([externalProject, ...SKILLS])

  await act(async () => window.dispatchEvent(new Event('focus')))
  expect(api.listSkills).toHaveBeenCalledTimes(1)
  clock.mockReturnValue(now + 1_001)
  await act(async () => { window.dispatchEvent(new Event('focus')); window.dispatchEvent(new Event('focus')) })
  expect(api.listSkills).toHaveBeenCalledTimes(2)
  expect(groups().find(g => g.name === 'Skills')?.items).toEqual(['/team-guide'])
})

it('falls back to commands and templates when the skills IPC is missing or fails', async () => {
  delete api.listSkills
  await render(home({ promptTemplates: [{ id: 't', trigger: 'handoff', title: '交接', content: '读交接' }] }))
  await type('/')
  expect(groups().map(g => g.name)).toEqual(['快捷指令', '自定义模板'])
  await act(async () => root.unmount())
  root = createRoot(host)
  invalidateSkills()
  // The home composer keeps its draft; this check starts from an empty box.
  clearDraft(newDraftKey(repo))
  api.listSkills = vi.fn().mockRejectedValue(Error('boom'))
  await render(home())
  await type('/')
  expect(api.listSkills).toHaveBeenCalledOnce()
  expect(groups().map(g => g.name)).toEqual(['快捷指令'])
})

const rules = (over: Partial<ProjectRulesInfo> = {}): ProjectRulesInfo => ({ enabled: true, totalChars: 24, truncated: false,
  sources: [{ path: 'AGENTS.md', label: 'AGENTS.md', chars: 1200, truncated: true }], preview: '【AGENTS.md】\n先读交接日志', ...over })

it('shows the project rules switch, detected files and preview, and saves the switch with the page', async () => {
  api.inspectProjectRules = vi.fn().mockResolvedValue(rules())
  const onSave = vi.fn(async (_: Settings) => {})
  await render(settingsPage('project', onSave))
  expect(api.inspectProjectRules).toHaveBeenCalledExactlyOnceWith(repo)
  const card = $('[aria-label="项目长期规范"]')!
  const toggle = [...card.querySelectorAll('label.check')].find(l => l.textContent === '每次对话自动注入项目规范')!.querySelector('input')!
  expect(toggle.checked).toBe(true)
  const source = card.querySelector('.rules-sources li')!
  expect(source.textContent).toContain('AGENTS.md')
  expect(source.textContent).toContain('1,200 字')
  expect(source.textContent).toContain('已截断')
  expect(card.querySelector('.rules-preview pre')!.textContent).toBe('【AGENTS.md】\n先读交接日志')
  await click(toggle)
  expect(card.querySelector('.rules-note')!.textContent).toContain('已关闭注入')
  await click(named('保存'))
  expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ repos: { [repo]: expect.objectContaining({ injectProjectRules: false }) } }))
  // Turning it back on drops the key, since on is the default.
  await render(settingsPage('project', onSave, onSave.mock.calls[0][0]))
  await click($('[aria-label="项目长期规范"] input[type=checkbox]')!)
  await click(named('保存'))
  expect(onSave.mock.calls[1][0].repos[repo]).not.toHaveProperty('injectProjectRules')
})

it('creates the .baton/rules.md template in one click and refreshes the preview', async () => {
  api.inspectProjectRules = vi.fn().mockResolvedValue(rules())
  api.initProjectRules = vi.fn().mockResolvedValue(rules({ sources: [{ path: '.baton/rules.md', label: '.baton/rules.md', chars: 90, truncated: false }],
    preview: '【.baton/rules.md】\n# 项目长期规范' }))
  await render(settingsPage('project'))
  await click(named('创建 .baton/rules.md 模板'))
  expect(api.initProjectRules).toHaveBeenCalledExactlyOnceWith(repo)
  const card = $('[aria-label="项目长期规范"]')!
  expect(card.querySelector('.rules-sources')!.textContent).toContain('.baton/rules.md')
  expect(card.querySelector('.rules-preview pre')!.textContent).toContain('# 项目长期规范')
  expect(card.querySelector('[role=status]')!.textContent).toContain('已创建 .baton/rules.md')
  expect(named('创建 .baton/rules.md 模板')).toBeUndefined()
})

it('reports a failed rules check and keeps the switch usable without the IPC', async () => {
  api.inspectProjectRules = vi.fn().mockRejectedValue(Error('请选择 Git 项目目录'))
  await render(settingsPage('project'))
  expect($('[aria-label="项目长期规范"] [role=alert]')!.textContent).toContain('请选择 Git 项目目录')
  await act(async () => root.unmount())
  root = createRoot(host)
  delete api.inspectProjectRules
  await render(settingsPage('project'))
  expect($('[aria-label="项目长期规范"]')!.textContent).toContain('当前版本无法检测项目规范文件')
  expect($<HTMLInputElement>('[aria-label="项目长期规范"] input[type=checkbox]')!.disabled).toBe(false)
})

it('filters skills by source and shows each source and mode', async () => {
  await render(settingsPage('skills'))
  expect(api.listSkills).toHaveBeenCalledWith(repo)
  const triggers = () => $$('.skill-row code').map(c => c.textContent)
  expect(triggers()).toEqual(['/review', '/notes', '/debug'])
  const filters = $$('[aria-label="按来源筛选"] button')
  expect(filters.map(b => b.textContent)).toEqual(['全部3', '项目1', '全局1', '外部项目0', '外部全局0', '内置1'])
  await click(named('内置1'))
  expect(triggers()).toEqual(['/debug'])
  expect(named('内置1').getAttribute('aria-pressed')).toBe('true')
  await click(named('项目1'))
  expect(triggers()).toEqual(['/review'])
  expect($('.skill-row .skill-modes-tag')!.textContent).toBe('派单')
  expect($('.skill-row .skill-scope')!.textContent).toBe('项目')
  await click(named('全部3'))
  expect($$('.skill-row .skill-modes-tag').map(t => t.textContent)).toEqual(['派单', '所有模式', '所有模式'])
  // The save bar is for the settings draft; skills save on their own.
  expect($('.settings-foot')).toBeNull()
})

it('creates a skill, showing the live trigger hint and the backend error until it saves', async () => {
  const saved = skill('handoff', 'project', { title: '交接' })
  api.saveSkill = vi.fn().mockRejectedValueOnce(Error('Skill 触发词无效或与保留指令冲突')).mockResolvedValue([saved, ...SKILLS])
  await render(settingsPage('skills'))
  await click(named('新建 Skill'))
  expect($<HTMLInputElement>('input[name=skill-scope][value=project]')!.checked).toBe(true)
  await change(field('触发词'), 'Handoff')
  expect($('.skill-form .bad-text')!.textContent).toContain('以小写字母开头')
  await change(field('标题'), '交接')
  await change(field('正文'), '读最近交接')
  await click($$('.skill-modes input')[0])
  await click(named('保存 Skill'))
  expect($('.skill-form [role=alert]')!.textContent).toContain('Skill 触发词无效或与保留指令冲突')
  await change(field('触发词'), 'handoff')
  expect($('.skill-form .bad-text')).toBeNull()
  await change(field('简介'), '  每轮开工前  ')
  await click(named('保存 Skill'))
  expect(api.saveSkill).toHaveBeenLastCalledWith({ trigger: 'handoff', title: '交接', description: '每轮开工前', content: '读最近交接',
    scope: 'project', modes: ['manual'] }, repo)
  expect($('.skill-form')).toBeNull()
  expect($('.skills-notice')!.textContent).toBe('已保存 /handoff（项目）')
  expect($$('.skill-row code')[0].textContent).toBe('/handoff')
})

it('edits and deletes project and global skills, asking before a delete', async () => {
  api.saveSkill = vi.fn().mockResolvedValue(SKILLS)
  api.deleteSkill = vi.fn().mockResolvedValue([review, debug])
  const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValue(true)
  vi.stubGlobal('confirm', confirm)
  await render(settingsPage('skills'))
  const row = (trigger: string) => $$('.skill-row').find(r => r.querySelector('code')!.textContent === '/' + trigger)!
  expect(named('编辑', row('debug'))).toBeUndefined()
  await click(named('编辑', row('review')))
  expect($('.skill-form h3')!.textContent).toBe('编辑 /review')
  expect(field('触发词').disabled).toBe(true)
  expect(field('标题').value).toBe('项目审阅')
  expect($$<HTMLInputElement>('input[name=skill-scope]').every(r => r.disabled)).toBe(true)
  expect($$<HTMLInputElement>('.skill-modes input').map(c => c.checked)).toEqual([false, false, true])
  await change(field('标题'), '项目审阅 v2')
  await click(named('保存 Skill'))
  expect(api.saveSkill).toHaveBeenCalledExactlyOnceWith({ trigger: 'review', title: '项目审阅 v2', description: review.description,
    content: review.content, scope: 'project', modes: ['auto'] }, repo)

  await click(named('删除', row('notes')))
  expect(confirm).toHaveBeenCalledWith(expect.stringContaining('/notes'))
  expect(api.deleteSkill).not.toHaveBeenCalled()
  await click(named('删除', row('notes')))
  expect(api.deleteSkill).toHaveBeenCalledExactlyOnceWith('notes', 'global', repo)
  expect($$('.skill-row code').map(c => c.textContent)).toEqual(['/review', '/debug'])
})

it('previews a built-in skill and copies it into a project override form', async () => {
  api.saveSkill = vi.fn().mockResolvedValue(SKILLS)
  await render(settingsPage('skills'))
  const builtin = $$('.skill-row').find(r => r.querySelector('code')!.textContent === '/debug')!
  expect(named('删除', builtin)).toBeUndefined()
  await click(named('预览', builtin))
  expect(builtin.querySelector('pre')!.textContent).toBe(debug.content)
  await click(named('复制到项目定制', builtin))
  expect($('.skill-form h3')!.textContent).toBe('新建 Skill')
  expect(field('触发词').value).toBe('debug')
  expect(field('触发词').disabled).toBe(false)
  expect(field('简介').value).toBe('')
  expect(field('正文').value).toBe(debug.content)
  expect($<HTMLInputElement>('input[name=skill-scope][value=project]')!.checked).toBe(true)
  await click(named('保存 Skill'))
  expect(api.saveSkill).toHaveBeenCalledWith(expect.objectContaining({ trigger: 'debug', scope: 'project', content: debug.content }), repo)
})

it('filters external sources, previews their metadata and copies an override without editing the source', async () => {
  const globalOverride = skill(externalProject.trigger, 'global', { overrides: ['external-project', 'external-global', 'builtin'] })
  api.listSkills.mockResolvedValue([externalProject, externalGlobal, ...SKILLS])
  api.saveSkill = vi.fn().mockResolvedValue([globalOverride, externalGlobal, ...SKILLS])
  api.deleteSkill = vi.fn()
  await render(settingsPage('skills'))

  await click(named('外部全局1'))
  expect($$('.skill-row-head > code').map(el => el.textContent)).toEqual(['/cli-handbook'])
  expect($('.rules-note')!.textContent).toContain('/team-guide（已被外部项目版本覆盖）')
  await click(named('外部项目1'))
  expect($$('.skill-row-head > code').map(el => el.textContent)).toEqual(['/team-guide'])
  expect($('.skill-readonly-tag')!.textContent).toBe('外部只读')
  expect($('.skill-size')!.textContent).toBe('约 3 字符 · 2 KiB')
  expect($('.skill-override-tag')!.textContent).toBe('已覆盖外部全局、内置')
  expect($('.skill-override-tag')!.getAttribute('title')).toContain('外部项目 > 外部全局 > 内置')
  const refs = $<HTMLDetailsElement>('.skill-references')!
  expect(refs.open).toBe(false)
  expect(refs.querySelector('summary')!.textContent).toBe('参考文件（1）')
  await click(refs.querySelector('summary')!)
  expect(refs.open).toBe(true)
  expect(refs.querySelector('li')!.textContent).toBe('references/guide.md')
  expect(named('编辑')).toBeUndefined()
  expect(named('删除')).toBeUndefined()
  await click(named('预览'))
  expect($('.skill-preview')!.textContent).toBe(externalProject.content)

  await click(named('复制覆盖'))
  expect($('.skill-form')!.getAttribute('aria-label')).toBe('复制覆盖 Skill')
  expect($('.skill-form h3')!.textContent).toBe('复制覆盖 /team-guide')
  expect(field('触发词').value).toBe(externalProject.trigger)
  expect(field('标题').value).toBe(externalProject.title)
  expect(field('简介').value).toBe(externalProject.description)
  expect(field('正文').value).toBe(externalProject.content)
  expect($$<HTMLInputElement>('.skill-modes input').map(c => c.checked)).toEqual([false, false, true])
  expect($('.skill-override-warn')!.textContent).toContain('不修改外部原文件')
  expect($<HTMLInputElement>('input[name=skill-scope][value=project]')!.checked).toBe(true)
  await click($('input[name=skill-scope][value=global]')!)
  await click(named('保存 Skill'))
  expect(api.saveSkill).toHaveBeenCalledExactlyOnceWith({ trigger: externalProject.trigger, title: externalProject.title,
    description: externalProject.description, content: externalProject.content, scope: 'global', modes: ['auto'] }, repo)
  expect(api.deleteSkill).not.toHaveBeenCalled()
  expect($('.rules-note')!.textContent).toContain('/team-guide（已被全局版本覆盖）')
  expect($('.skills-notice')!.textContent).toContain('已保存 /team-guide（全局）')
})

it('defaults external copies to the Baton global scope when no project is selected', async () => {
  api.listSkills.mockResolvedValue([externalGlobal])
  api.saveSkill = vi.fn().mockResolvedValue([])
  await render(<SkillsPanel repo=""/>)
  await click(named('复制覆盖'))
  expect($<HTMLInputElement>('input[name=skill-scope][value=project]')!.disabled).toBe(true)
  expect($<HTMLInputElement>('input[name=skill-scope][value=global]')!.checked).toBe(true)
  await click(named('保存 Skill'))
  expect(api.saveSkill).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ trigger: externalGlobal.trigger, scope: 'global' }), undefined)
})

it('refreshes an open message box after a skill is saved in settings', async () => {
  const added = skill('handoff', 'project', { title: '交接' })
  api.saveSkill = vi.fn().mockImplementation(async () => { api.listSkills.mockResolvedValue([added, ...SKILLS]); return [added, ...SKILLS] })
  await render(<>{home()}{settingsPage('skills')}</>)
  await click(named('新建 Skill'))
  await change(field('触发词'), 'handoff')
  await change(field('标题'), '交接')
  await change(field('正文'), '读交接')
  await click(named('保存 Skill'))
  await type('/hand')
  expect(groups().find(g => g.name === 'Skills')!.items).toEqual(['/handoff'])
})

it('warns in the create form when a trigger shadows a built-in or lower-scope skill and marks overridden skills in the list', async () => {
  const customReview = skill('review', 'global', { title: '全局审阅', overrides: ['builtin'] })
  const projectSpec = skill('spec', 'project', { title: '项目规格', overrides: ['global', 'builtin'] })
  api.listSkills = vi.fn().mockResolvedValue([customReview, projectSpec, debug])
  await render(settingsPage('skills'))

  // Overriding rows display the full shadowed-scope chain.
  const reviewRow = $$('.skill-row').find(r => r.querySelector('code')!.textContent === '/review')!
  expect(reviewRow.querySelector('.skill-override-tag')?.textContent).toBe('已覆盖内置')
  const specRow = $$('.skill-row').find(r => r.querySelector('code')!.textContent === '/spec')!
  expect(specRow.querySelector('.skill-override-tag')?.textContent).toBe('已覆盖全局、内置')

  // Switching to 内置 filter explains every hidden built-in skill, including one overridden by both global and project.
  await click(named('内置1'))
  const builtinNote = $('.rules-note')?.textContent ?? ''
  expect(builtinNote).toContain('/review（已被全局版本覆盖）')
  expect(builtinNote).toContain('/spec（已被项目版本覆盖）')
  await click(named('全部3'))

  // Creating a new global skill with trigger `debug` warns it will override the built-in `/debug`.
  await click(named('新建 Skill'))
  await click($<HTMLInputElement>('input[name=skill-scope][value=global]')!)
  await change(field('触发词'), 'debug')
  expect($('.skill-override-warn')?.textContent).toContain('将覆盖内置 /debug')

  // Switching scope to project and typing `review` warns it will override the global `/review` (and notes built-in).
  await click($<HTMLInputElement>('input[name=skill-scope][value=project]')!)
  await change(field('触发词'), 'review')
  expect($('.skill-override-warn')?.textContent).toContain('将覆盖全局 /review')
  expect($('.skill-override-warn')?.textContent).toContain('内置')
})
