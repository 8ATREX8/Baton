import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import type { JobInfo } from '../../shared/types'
import ProjectSwitcher from './ProjectSwitcher'
import { filterProjects, parentLabel, projectEntries, removeProject, togglePin, touchProject, type ProjectStore } from './projects'

it('shows the folder a project sits in, cut in the middle when long', () => {
  expect(parentLabel('C:\\workspace\\sample-app')).toBe('C:\\workspace')
  expect(parentLabel('C:\\Users\\me\\AppData\\Local\\Temp\\claude\\example-long-dir\\scratchpad\\accept\\projects\\shop'))
    .toBe('C:\\…\\claude\\example-long-dir\\scratchpad\\accept\\projects')
  expect(parentLabel('/home/me/code/site/')).toBe('/home/me/code')
})

const empty: ProjectStore = { recent: [], hidden: [] }
const job = (id: string, repoPath: string, at: number, extra: Partial<JobInfo> = {}): JobInfo => ({
  id, title: id, prompt: '', mode: 'auto', repoPath, baseBranch: 'main', branch: '', worktreePath: '',
  status: 'answered', createdAt: at, subtasks: [], ...extra
})

it('keeps one row per folder however its path is spelled, newest first', () => {
  let store = touchProject(empty, 'C:\\code\\Alpha', 1)
  store = touchProject(store, 'C:\\code\\beta', 2)
  store = touchProject(store, 'c:/code/alpha/', 3)
  expect(store.recent.map(p => p.path)).toEqual(['c:/code/alpha/', 'C:\\code\\beta'])
})

it('keeps pins across use, lists pinned folders first and lets the newest thirty others stay', () => {
  let store = togglePin(touchProject(empty, 'D:\\pinned', 1), 'D:\\pinned')
  for (let i = 0; i < 40; i++) store = touchProject(store, 'D:\\p' + i, 10 + i)
  store = touchProject(store, 'D:\\pinned', 100)
  expect(store.recent.filter(p => !p.pinned)).toHaveLength(30)
  expect(store.recent.find(p => p.path === 'D:\\pinned')?.pinned).toBe(true)
  const rows = projectEntries(store, [], '')
  expect(rows[0].name).toBe('pinned')
  expect(rows[1].name).toBe('p39')
})

it('adds folders from the job history with their conversations and running work, until removed', () => {
  const jobs = [
    job('a1', 'C:\\work\\shop', 5, { conversationId: 'c1' }), job('a2', 'C:\\work\\shop', 9, { conversationId: 'c1', status: 'running' }),
    job('b1', 'C:\\work\\blog', 7), job('gone', 'C:\\work\\old', 8, { deletedAt: 9 })
  ]
  const rows = projectEntries(touchProject(empty, 'C:\\work\\notes', 6), jobs, 'c:\\work\\blog')
  expect(rows.map(r => [r.name, r.conversations, r.running, r.current])).toEqual([
    ['shop', 1, 1, false], ['blog', 1, 0, true], ['notes', 0, 0, false]
  ])
  const hidden = removeProject(empty, 'C:\\WORK\\SHOP')
  expect(projectEntries(hidden, jobs, '').map(r => r.name)).toEqual(['blog'])
  expect(projectEntries(touchProject(hidden, 'C:\\work\\shop'), jobs, '').map(r => r.name)).toContain('shop')
})

it('matches every typed word against the name or the path, name hits first', () => {
  const rows = projectEntries(empty, [job('1', 'C:\\workspace\\sample-app', 3), job('2', 'C:\\sample-notes\\site', 2),
    job('3', 'C:\\workspace\\other-app', 1)], '')
  expect(filterProjects(rows, 'sample').map(r => r.name)).toEqual(['sample-app', 'site'])
  expect(filterProjects(rows, 'workspace sample').map(r => r.name)).toEqual(['sample-app'])
  expect(filterProjects(rows, 'zzz')).toEqual([])
})

it('renders the current project, pins, history counts and the ways to add one', () => {
  const store = togglePin(empty, 'C:\\work\\shop')
  const html = renderToStaticMarkup(<ProjectSwitcher repo="C:\work\blog" jobs={[job('b', 'C:\\work\\blog', Date.now() - 3_600_000)]} store={store}
    onClose={() => {}} onSelect={() => {}} onBrowse={() => {}} onCreated={() => {}} onPin={() => {}} onForget={() => {}}/>)
  for (const text of ['已固定', '最近', 'shop', 'blog', '当前', '1 个对话', '1 小时前', '打开文件夹…', '新建项目', '从列表移除 blog'])
    expect(html).toContain(text)
  expect(html.indexOf('shop')).toBeLessThan(html.indexOf('blog'))
})
