// @vitest-environment happy-dom
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { BatonApi, JobInfo } from '../../shared/types'
import ConversationPane from './ConversationPane'
import type { Models } from './ui'

const astra = { agent: 'codex', model: 'astra' }
const models: Models = { codex: [{ id: 'astra', label: 'Astra', provider: 'openai', tier: 'strong', connectionName: 'Codex' }] }
const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1])
const chatTurn = (over: Partial<JobInfo> = {}): JobInfo => ({ id: 'c1', title: '聊天', prompt: '画一张图', mode: 'manual', manual: astra,
  manualChat: true, chatPermissionApplied: true, permissionMode: 'acceptEdits', status: 'answered', answer: '好了',
  repoPath: 'C:/work/shop', createdAt: 1, branch: '', baseBranch: 'main', worktreePath: '', subtasks: [], ...over })

let api: Record<string, ReturnType<typeof vi.fn>>, host: HTMLDivElement, root: Root
beforeEach(() => {
  api = {
    getEvents: vi.fn(async () => []), onTaskEvent: vi.fn(() => () => {}), getDiff: vi.fn(async () => []),
    followUp: vi.fn<BatonApi['followUp']>(async () => chatTurn({ id: 'c2', status: 'queued' })),
    updateConversationPermissionMode: vi.fn<BatonApi['updateConversationPermissionMode']>(async (_id, mode) => chatTurn({ conversationPermissionMode: mode })),
    readOutput: vi.fn(async () => ({ mimeType: 'image/png', data: png })),
    openConversationFile: vi.fn<BatonApi['openConversationFile']>(async () => {}),
    saveConversationFile: vi.fn<BatonApi['saveConversationFile']>(async () => true),
    getAvailability: vi.fn(async () => [])
  }
  vi.stubGlobal('baton', api)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.spyOn(URL, 'createObjectURL').mockImplementation(() => 'blob:baton/' + Math.random())
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  localStorage.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const render = (node: ReactNode) => act(async () => root.render(node))
const pane = (turns: JobInfo[]) => <ConversationPane turns={turns} location={null} models={models} strategies={[]} workbenchTab={null}
  onWorkbenchTab={vi.fn()} onSent={vi.fn()} onJump={vi.fn()}/>
const click = (el: Element | null) => act(async () => (el as HTMLElement).click())
const trigger = () => host.querySelector<HTMLButtonElement>('.permission-trigger')!
async function send(text: string) {
  const input = host.querySelector('textarea')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, text)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await click(host.querySelector('button[aria-label="发送"]'))
}

it('shows the four modes in a chat, sends the chosen one with each message and retries with the turn\'s own mode', async () => {
  await render(pane([chatTurn()]))
  expect(trigger().getAttribute('aria-label')).toBe('权限模式：接受编辑')
  await send('再画一张')
  expect(api.followUp).toHaveBeenLastCalledWith('c1', '再画一张', undefined, 'acceptEdits', true)

  await click(trigger())
  const items = [...host.querySelectorAll('[role="menuitemradio"]')].map(b => b.textContent ?? '')
  expect(items).toHaveLength(4)
  ;['1自动', '2手动确认', '3接受编辑', '4计划'].forEach((label, i) => expect(items[i].startsWith(label), items[i]).toBe(true))
  await click([...host.querySelectorAll('[role="menuitemradio"]')].find(b => b.textContent?.includes('计划'))!)
  expect(api.updateConversationPermissionMode).toHaveBeenCalledWith('c1', 'plan')
  expect(trigger().getAttribute('aria-label')).toBe('权限模式：计划')
  await send('只看看')
  expect(api.followUp).toHaveBeenLastCalledWith('c1', '只看看', undefined, 'plan', true)

  // A retry keeps the permission the failed turn ran with, not the one now selected.
  await render(pane([chatTurn({ status: 'failed', error: '出错了', permissionMode: 'ask', conversationPermissionMode: 'plan' })]))
  await click(host.querySelector('button[title="把这个问题重新发一遍"]'))
  expect(api.followUp).toHaveBeenLastCalledWith('c1', '画一张图', undefined, 'ask', true)
})

it('shows the turn\'s delivered files under the reply, without repeating an image the answer already shows', async () => {
  const outputs = [
    { id: '1', name: '猫.png', mimeType: 'image/png', size: 9, path: '.baton-outputs/猫.png', producer: astra },
    { id: '2', name: '海报.png', mimeType: 'image/png', size: 9, path: '.baton-outputs/海报.png' },
    { id: '3', name: '说明.pdf', mimeType: 'application/pdf', size: 2048, path: '.baton-outputs/说明.pdf' }
  ]
  await render(pane([chatTurn({ answer: '这是猫：\n\n![猫](<.baton-outputs/猫.png>)', outputs })]))
  await act(async () => {})
  // The answer's image and the strip's thumbnail are both read from Baton's saved copies.
  expect(api.readOutput.mock.calls.map(c => c[1]).sort()).toEqual(['1', '2'])
  expect(host.querySelector('.turn-answer .md-image img')!.getAttribute('alt')).toBe('猫')
  const strip = host.querySelector('[aria-label="本轮生成的文件"]')!
  expect([...strip.querySelectorAll('li b')].map(b => b.textContent)).toEqual(['海报.png', '说明.pdf'])
  expect(strip.textContent).toContain('PDF · 2.0 KiB')
  await click(strip.querySelector('button[aria-label="用系统应用打开 说明.pdf"]'))
  expect(api.openConversationFile).toHaveBeenCalledWith({ jobId: 'c1', source: 'output', id: '3' })
  await click(strip.querySelector('button[aria-label="另存 海报.png"]'))
  expect(api.saveConversationFile).toHaveBeenCalledWith({ jobId: 'c1', source: 'output', id: '2' })
  expect(strip.querySelector('[role="status"]')!.textContent).toBe('已另存 海报.png')
})

it('shows a chat that changed the project as a reviewable turn with merge controls', async () => {
  const review = chatTurn({ status: 'review', worktreePath: 'C:/wt', answer: '已修改 README。', subtasks: [{ id: 'c1-main', key: 'main', title: '聊天',
    prompt: '', type: 'feature', difficulty: 3, acceptance: '', dependsOn: [], status: 'passed', ladder: [astra],
    attempts: [{ n: 1, ref: astra, startedAt: 1, result: 'passed', candidateRevision: 'a'.repeat(40) }] }] })
  await render(pane([review]))
  expect(host.querySelector('[data-merge-action]')).not.toBeNull()
  expect([...host.querySelectorAll('.panel-toggle .ui-chip-label')].map(t => t.textContent)).toEqual(['工作台'])
  expect(host.querySelector('[aria-label="聊天改动"]')?.textContent).toContain('查看改动')
  expect(host.textContent).toContain('已修改 README。')
  expect(host.querySelector('.pending-merge')?.textContent).toBe('待合并')
  expect(host.textContent).toContain('一次合并累计改动')
  api.merge = vi.fn().mockResolvedValueOnce({ok:false,baseBranch:'main',untouched:true,summary:'文件冲突',blockers:[],preservedFiles:[]})
    .mockResolvedValueOnce({ok:true,job:{...review,status:'merged'},mergedFiles:[],preservedFiles:[]})
  await click(host.querySelector('[data-merge-action]'))
  expect(host.querySelector('[aria-label="合并受阻"]')?.textContent).toContain('文件冲突')
  await click(host.querySelector('[data-merge-action]'))
  expect(host.querySelector('[aria-label="合并结果"]')?.textContent).toContain('已合并')
  expect(api.merge).toHaveBeenCalledTimes(2)
})
