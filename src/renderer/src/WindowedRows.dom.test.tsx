// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { JobInfo, TaskEvent } from '../../shared/types'
import ConversationList from './ConversationList'
import { LogView } from './views'

let host: HTMLDivElement, root: ReturnType<typeof createRoot>
let intersect: (page: number) => void
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  vi.spyOn(document.documentElement, 'getBoundingClientRect').mockReturnValue(new DOMRect(0,0,1200,800))
  vi.stubGlobal('IntersectionObserver', class {
    nodes: Element[] = []
    observe(el: Element) { this.nodes.push(el) }
    disconnect() {}
    constructor(callback: (entries: {target:Element; isIntersecting:boolean}[]) => void) {
      intersect = page => callback(this.nodes.map((target, i) => ({target, isIntersecting:i === page})))
    }
  })
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('reveals unmounted conversations by keyboard, opens the selected row and searches all pages', async () => {
  let opened: string | undefined
  const rows: JobInfo[][] = Array.from({length:500}, (_,i) => [{
    id:'id-' + i, title:'聊天 ' + i, prompt:'问题 ' + i, repoPath:'demo', worktreePath:'', branch:'', baseBranch:'main',
    createdAt:i, status:'answered', mode:'manual', subtasks:[]
  }])
  await act(async () => root.render(<ConversationList repo="demo" conversations={rows}
    onOpen={turns => { opened = turns[0].id }} onDeleted={() => {}}/>))
  const items = () => [...host.querySelectorAll<HTMLButtonElement>('.task-item')]
  expect(items().length).toBeLessThan(100)
  await act(async () => {
    items()[0].focus()
    items()[0].dispatchEvent(new KeyboardEvent('keydown',{key:'End',bubbles:true}))
  })
  expect(document.activeElement?.getAttribute('data-history-index')).toBe('499')
  await act(async () => (document.activeElement as HTMLButtonElement).click())
  expect(opened).toBe('id-499')
  const input = host.querySelector('input')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(input,'问题 219')
    input.dispatchEvent(new Event('input',{bubbles:true}))
  })
  expect(items().map(item => item.querySelector('.task-title')?.textContent)).toEqual(['聊天 219'])
})

it('restores an expanded result after its page was unmounted and keeps the end of a long stream reachable', async () => {
  const rows: TaskEvent[] = Array.from({length:1500}, (_,i) => ({taskId:'sample', sequence:i, ts:i,
    event:i === 2 ? {kind:'tool_result',detail:'多行结果\n'.repeat(200)} : {kind:'text',text:'line-' + i}}))
  await act(async () => root.render(<LogView events={rows} running={false}/>))
  const result = () => host.querySelector('details')
  await act(async () => { result()!.open = true; result()!.dispatchEvent(new Event('toggle')) })
  await act(async () => intersect(35))
  expect(result()).toBeNull()
  expect(host.querySelectorAll('.msg').length).toBeLessThan(140)
  expect(host.textContent).toContain('line-1499')
  await act(async () => intersect(0))
  expect(result()?.open).toBe(true)
  expect(result()?.textContent).toContain('多行结果')
})
