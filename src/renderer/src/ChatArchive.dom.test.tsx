// @vitest-environment happy-dom
import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { jobSummary } from '../../shared/jobSync'
import type { BatonApi, JobInfo, Settings } from '../../shared/types'
import ConversationList from './ConversationList'
import SettingsDialog from './SettingsDialog'
import { useJobs } from './hooks/useJobs'
import { chatDraftKey, readDraftText, resetDraftMemory, writeDraftReferences, writeDraftText } from './composerDrafts'
import { readSideQuestions, resetSideQuestionsMemory, writeSideQuestions } from './sideQuestionsStore'
import { mentionConversations, useConversationReferences } from './conversationMentions'

const repo = 'C:/repo/project-a'
const first: JobInfo = { id: 'root', title: '当前对话', prompt: '原始消息', answer: '原始答案', mode: 'manual',
  status: 'answered', repoPath: repo, createdAt: 10, branch: '', baseBranch: '', worktreePath: '', subtasks: [] }
const second = { ...first, id: 'follow-up', conversationId: first.id, prompt: '追问', answer: '追问答案', createdAt: 11 }
const other = { ...first, id: 'other', title: '跨项目存档', repoPath: 'C:/repo/project-b', archivedAt: 40 }
const settings: Settings = { activeStrategyId: '', maxParallel: 2, repos: {} }

let host: HTMLDivElement, mount: Root
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  localStorage.clear()
  resetDraftMemory()
  resetSideQuestionsMemory()
  host = document.body.appendChild(document.createElement('div'))
  mount = createRoot(host)
})
afterEach(async () => {
  await act(async () => mount.unmount())
  host.remove()
  resetDraftMemory()
  resetSideQuestionsMemory()
  localStorage.clear()
  vi.unstubAllGlobals()
})

function button(label: string) {
  const match = [...host.querySelectorAll('button')].find(el => (el.getAttribute('aria-label') ?? el.textContent)?.trim() === label)
  if (!match) throw new Error('Missing button: ' + label)
  return match
}
const click = async (label: string) => act(async () => button(label).click())
const noSideEffects = () => {}

it('archives a whole conversation through its menu and restores it from Settings, preserving the original history and drafts', async () => {
  const tombstone = { ...other, id: 'deleted', title: '删除的对话', deletedAt: 41 }
  const jobs = new Map([first, second, other, tombstone].map(row => [row.id, row]))
  const listeners = new Set<() => void>()
  let version = 0
  const api = {
    listJobs: vi.fn(), onJobUpdate: vi.fn(),
    syncJobs: vi.fn<NonNullable<BatonApi['syncJobs']>>(async (cursor, conversationId) => ({
      reset: !cursor, cursor: { epoch: 'test', version },
      summaries: (!cursor ? [...jobs.values()] : cursor.version < version ? [jobs.get(first.id)!] : []).map(jobSummary),
      details: [...jobs.values()].filter(job => conversationId === (job.conversationId ?? job.id))
    })),
    onJobsChanged: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn) } },
    setConversationArchived: vi.fn<BatonApi['setConversationArchived']>(async (id, archived) => {
      jobs.set(id, { ...jobs.get(id)!, archivedAt: archived ? 80 : undefined })
      version++
      for (const listener of listeners) listener()
    }),
    deleteConversation: vi.fn()
  }
  vi.stubGlobal('baton', api)
  const savedDraft = chatDraftKey(first.id)
  writeDraftText(savedDraft, '没发出的草稿')
  const referencingDraft = chatDraftKey('elsewhere')
  writeDraftReferences(referencingDraft, mentionConversations([[first, second]], undefined, repo))
  writeSideQuestions(first.id, [{ id: 'side', question: '之前的侧问', answer: '保留', status: 'done', updatedAt: 1 }])

  function TestApp() {
    const { conversations, archivedConversations, current, jobs: all, selectedGroup } = useJobs(second.id, api)
    const [open, setOpen] = useState(false)
    const known = [...conversations, ...archivedConversations]
    const refs = useConversationReferences(referencingDraft, known)
    return <>
      <output data-stats={all.length} data-refs={refs.items.map(item => item.id).join(',')}
        data-picks={mentionConversations(known, undefined, repo).map(item => item.id).join(',')}>{current?.answer}</output>
      {open
        ? <SettingsDialog settings={settings} models={null} connections={[]} strategies={[]} jobs={all}
            archivedConversations={archivedConversations} repo={repo} onClose={() => setOpen(false)}
            onSave={vi.fn()} onConnections={vi.fn()} onStrategies={noSideEffects}/>
        : <><button onClick={() => setOpen(true)}>设置</button>
            <ConversationList conversations={conversations} current={selectedGroup} repo={repo}
              onDeleted={noSideEffects} onOpen={noSideEffects}/></>}
    </>
  }

  await act(async () => mount.render(<TestApp/>))
  expect(host.querySelector('output')?.textContent).toBe('追问答案')
  await click('更多操作：当前对话')
  const menu = () => [...host.querySelectorAll('[role="menuitem"]')].map(el => el.textContent)
  expect(menu().slice(-3)).toEqual(['重命名', '存档', '删除'])
  await click('存档')
  expect(api.setConversationArchived).toHaveBeenCalledExactlyOnceWith(first.id, true)
  expect(api.deleteConversation).not.toHaveBeenCalled()
  expect(host.querySelector('.task-item')).toBeNull()
  expect(host.querySelector('output')?.textContent).toBe('')
  const state = host.querySelector('output')!
  expect(state.getAttribute('data-stats')).toBe('4')
  expect(state.getAttribute('data-refs')).toBe(first.id)
  expect(state.getAttribute('data-picks')).toBe('')
  expect(readDraftText(savedDraft)).toBe('没发出的草稿')
  expect(readSideQuestions(first.id)[0]?.answer).toBe('保留')

  await click('设置')
  await click('已存档对话')
  expect(host.querySelector('h1')?.textContent).toBe('已存档对话')
  expect([...host.querySelectorAll('.archive-row strong')].map(el => el.textContent)).toEqual(['当前对话', '跨项目存档'])
  expect(host.querySelector('.archive-list')?.textContent).toContain('project-b')
  expect(host.querySelector('.settings-foot')).toBeNull()
  await click('恢复：当前对话')
  expect(api.setConversationArchived).toHaveBeenLastCalledWith(first.id, false)
  expect([...host.querySelectorAll('.archive-row strong')].map(el => el.textContent)).toEqual(['跨项目存档'])
  await click('返回对话')
  expect(host.querySelector('.task-title')?.textContent).toBe(first.title)
  expect(host.querySelector('output')?.textContent).toBe('追问答案')
})

it('disables archive for an active turn, prevents double submit and leaves a failed archive available to retry', async () => {
  let fail = (_reason: Error) => {}
  const setConversationArchived = vi.fn<BatonApi['setConversationArchived']>()
    .mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { fail = reject }))
    .mockResolvedValueOnce(undefined)
  vi.stubGlobal('baton', { setConversationArchived })
  const rows = [[first, { ...second, status: 'queued' as const }], [{ ...first, id: 'idle', title: '空闲对话' }]]
  await act(async () => mount.render(<ConversationList conversations={rows} repo={repo} onOpen={noSideEffects} onDeleted={noSideEffects}/>))
  await click('更多操作：当前对话')
  expect(button('存档').disabled).toBe(true)
  await click('存档')
  expect(setConversationArchived).not.toHaveBeenCalled()
  await click('更多操作：空闲对话')
  await click('存档')
  expect(button('正在存档…').disabled).toBe(true)
  await click('正在存档…')
  expect(setConversationArchived).toHaveBeenCalledTimes(1)
  await act(async () => fail(new Error('存储不可用')))
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('存档失败：存储不可用')
  expect(button('存档').disabled).toBe(false)
  await click('存档')
  expect(setConversationArchived).toHaveBeenCalledTimes(2)
})

it('keeps a failed restore retryable and shows a useful empty state', async () => {
  let fail = (_reason: Error) => {}
  const setConversationArchived = vi.fn<BatonApi['setConversationArchived']>()
    .mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { fail = reject }))
  vi.stubGlobal('baton', { setConversationArchived })
  const page = (archived: JobInfo[][]) => <SettingsDialog settings={settings} models={null} connections={[]} strategies={[]} jobs={[]}
    archivedConversations={archived} repo={repo} initialSection="archive" onClose={noSideEffects}
    onSave={vi.fn()} onConnections={vi.fn()} onStrategies={noSideEffects}/>
  await act(async () => mount.render(page([[other]])))
  await click('恢复：跨项目存档')
  expect(button('恢复：跨项目存档').disabled).toBe(true)
  await click('恢复：跨项目存档')
  expect(setConversationArchived).toHaveBeenCalledExactlyOnceWith(other.id, false)
  await act(async () => fail(new Error('重试恢复')))
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('恢复失败：重试恢复')
  expect(button('恢复：跨项目存档').disabled).toBe(false)
  await act(async () => mount.render(page([])))
  expect(host.querySelector('[role="status"]')?.textContent).toBe('暂无已存档对话。')
})
