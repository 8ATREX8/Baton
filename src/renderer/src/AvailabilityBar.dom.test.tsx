// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import type { AgentAvailability, BatonApi, JobInfo, ModelConnection } from '../../shared/types'
import AvailabilityBar, { AvailabilityProvider } from './AvailabilityBar'
import ConsensusView from './ConsensusView'

it('keeps Claude retry disabled in a mounted discussion until login checks finish', async () => {
  const claude: AgentAvailability = { agent:'claude', state:'ok' }
  const desk: AgentAvailability = { agent:'desk', state:'ok', windows:[{name:'工作窗口', utilization:0.25}] }
  const connections: ModelConnection[] = [
    { id:'desk', name:'工作台', protocol:'jsonl-cli', provider:'desk', tierCount:1, models:[] },
    { id:'claude', name:'Claude', protocol:'claude-cli', provider:'anthropic', tierCount:1, models:[] }
  ]
  const job: JobInfo = { id:'j', title:'讨论', prompt:'讨论', createdAt:0, repoPath:'project', branch:'', worktreePath:'',
    status:'answered', baseBranch:'main', subtasks:[], mode:'consensus', consensus:{ opinions:[
      { streamId:'a', ref:{agent:'claude',model:'sonnet'}, status:'error', error:'OAuth session expired' }
    ] } }
  let push!: (rows: AgentAvailability[]) => void
  let finish!: (rows: AgentAvailability[]) => void
  const pending = new Promise<AgentAvailability[]>(resolve => { finish = resolve })
  const api = {
    onAvailability: listener => { push = listener; return () => {} },
    getAvailability: vi.fn((refresh?: boolean) => refresh ? Promise.resolve([claude,desk]) : pending)
  } satisfies Pick<BatonApi, 'onAvailability' | 'getAvailability'>
  vi.stubGlobal('baton', api)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const node = document.body.appendChild(document.createElement('div'))
  const root = createRoot(node)
  const button = (text: string) => [...node.querySelectorAll('button')].find(b => b.textContent.includes(text))!
  try {
    await act(async () => root.render(<AvailabilityProvider connections={connections}>
      <AvailabilityBar editBudget={vi.fn()}/>
      <ConsensusView job={job} models={null} conversationBusy={false} onExecute={vi.fn()}/>
    </AvailabilityProvider>))
    await act(async () => button('各方意见').click())
    await act(async () => push([claude, desk]))
    expect(node.querySelector('progress')?.getAttribute('value')).toBe('0.75')
    expect(node.querySelector('.opinion-retry-hint')?.textContent).toContain('正在检查登录状态')
    expect(button('补答').disabled).toBe(true)
    await act(async () => finish([claude]))
    expect(node.querySelector('progress')?.getAttribute('value')).toBe('0.75')
    expect(button('补答').disabled).toBe(false)

    const trigger = node.querySelector<HTMLButtonElement>('[aria-controls="quota-detail-desk"]')!
    const detail = node.querySelector<HTMLElement>('#quota-detail-desk')!
    expect(detail.hidden).toBe(true)
    await act(async () => trigger.click())
    expect(detail.hidden).toBe(false)
    expect(detail.textContent).toContain('剩余 75%')
    const fold = node.querySelector<HTMLButtonElement>('.avail-toggle')!
    await act(async () => fold.click())
    expect(detail.hidden).toBe(true)
    expect(node.querySelector<HTMLElement>('#connection-readings')?.hidden).toBe(true)
    await act(async () => fold.click())
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    await act(async () => trigger.click())
    expect(detail.hidden).toBe(false)
    await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape', bubbles:true})) })
    expect(detail.hidden).toBe(true)
    expect(document.activeElement).toBe(trigger)
    await act(async () => trigger.click())
    await act(async () => { document.body.dispatchEvent(new PointerEvent('pointerdown', {bubbles:true})) })
    expect(detail.hidden).toBe(true)
    await act(async () => node.querySelector<HTMLButtonElement>('[aria-label="刷新额度"]')!.click())
    expect(api.getAvailability).toHaveBeenCalledWith(true)
    await act(async () => push([{...claude, state:'auth-required'}, desk]))
    expect(button('补答').disabled).toBe(true)
    expect(node.querySelector('.opinion-retry-hint')?.textContent).toContain('需要登录')
  } finally {
    await act(async () => root.unmount())
    node.remove()
    vi.unstubAllGlobals()
  }
})
