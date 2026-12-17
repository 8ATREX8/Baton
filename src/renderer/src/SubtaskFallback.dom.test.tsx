// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AgentAvailability, BatonApi, JobInfo, SubtaskFallbacks, SubtaskInfo } from '../../shared/types'
import { setDisplayLocale } from '../../shared/locale'
import { AvailabilityContext } from './AvailabilityBar'
import JobView from './JobView'

const astra = {agent:'codex',model:'Astra'}, luna = {agent:'codex',model:'Luna'}
const task:SubtaskInfo = {id:'job-task',key:'task',title:'修复检查',prompt:'',acceptance:'',dependsOn:[],type:'feature',difficulty:3,
  status:'failed',ladder:[astra],attempts:[{n:1,ref:astra,startedAt:0,phase:'rejected',result:'failed',pinned:true,candidateRevision:'old-sha',
    failureCode:'review-rejected',feedback:'missing test'}]}
const job:JobInfo = {id:'job',prompt:'',title:'',repoPath:'repo',mode:'auto',status:'failed',worktreePath:'draft',branch:'b',baseBranch:'main',
  createdAt:0,subtasks:[task]}
const first:SubtaskFallbacks = {choices:[luna],expectedDraftSha:'old-sha'}
const api = {getEvents:vi.fn(async () => []),onTaskEvent:vi.fn(() => () => {}),getDiff:vi.fn(async () => []),
  getSubtaskFallbacks:vi.fn<BatonApi['getSubtaskFallbacks']>(),run:vi.fn<BatonApi['run']>()} satisfies Partial<BatonApi>
let host:HTMLDivElement,root:Root
const noRows:AgentAvailability[] = []
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true)
  api.getSubtaskFallbacks.mockReset().mockResolvedValue(first)
  api.run.mockReset().mockResolvedValue(job)
  vi.stubGlobal('baton',api)
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(async () => {
  setDisplayLocale('zh-CN')
  await act(async () => root.unmount())
  host.remove()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})
const render = (j=job,rows=noRows,busy=false) => act(async () => {
  root.render(<AvailabilityContext.Provider value={{rows,connections:[],checked:true,error:'',update:async () => {}}}>
    <JobView job={j} models={null} strategies={[]} conversationBusy={busy} onInspectTask={() => {}}/></AvailabilityContext.Provider>)
})
const button = (name:string) => [...host.querySelectorAll('button')].find(b => b.textContent?.includes(name))
const click = (name:string) => act(async () => button(name)!.click())

it('offers a separate cancellable quality confirmation and sends exactly one consent bound to the chosen model and draft', async () => {
  await render()
  expect(button('续接草稿')).toBeDefined()
  await click('低档备用续接（Codex Luna）')
  expect(host.querySelector('[aria-label="确认低档备用续接"]')?.textContent).toContain('可能降低质量。高档模型的原草稿会保留')
  expect(api.run).not.toHaveBeenCalled()
  await click('取消低档续接')
  expect(button('确认使用低档备用')).toBeUndefined()
  expect(api.run).not.toHaveBeenCalled()
  await click('低档备用续接')
  await act(async () => { const confirm = button('确认使用低档备用')!; confirm.click(); confirm.click() })
  expect(api.run).toHaveBeenCalledExactlyOnceWith({retrySubtask:{jobId:'job',subtaskId:'job-task',fallbackRef:luna,expectedDraftSha:'old-sha'}})
  expect(button('低档备用续接')).toBeUndefined()
})

it('rechecks a stale SHA, keeps the replacement choice unconfirmed, and requires fresh consent', async () => {
  await render()
  await click('低档备用续接')
  api.getSubtaskFallbacks.mockResolvedValue({...first,expectedDraftSha:'new-sha'})
  await click('确认使用低档备用')
  expect(api.run).not.toHaveBeenCalled()
  expect(host.textContent).toContain('草稿或可用模型已变化')
  expect(button('确认使用低档备用')).toBeUndefined()
  await click('低档备用续接')
  await click('确认使用低档备用')
  expect(api.run).toHaveBeenCalledExactlyOnceWith({retrySubtask:{jobId:'job',subtaskId:'job-task',fallbackRef:luna,expectedDraftSha:'new-sha'}})
})

it('discards superseded availability reads and never starts work at the recovery time', async () => {
  vi.useFakeTimers({toFake:['Date','setTimeout','clearTimeout']})
  const now = new Date(2026,10,21,10,22).getTime()
  vi.setSystemTime(now)
  let finish!: (value:SubtaskFallbacks) => void
  api.getSubtaskFallbacks.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  await render()
  api.getSubtaskFallbacks.mockResolvedValue({choices:[],until:now+60000})
  await render(job,[{agent:'codex',state:'blocked'}])
  await act(async () => finish(first))
  expect(button('低档备用续接')).toBeUndefined()
  expect(host.textContent).toContain('10:23 恢复')
  expect(button('续接草稿')).toBeDefined()
  api.getSubtaskFallbacks.mockResolvedValue(first)
  await act(async () => { vi.advanceTimersByTime(60000) })
  expect(api.run).not.toHaveBeenCalled()
  expect(host.textContent).not.toContain('10:23 恢复')
  expect(button('低档备用续接')).toBeDefined()
})

it('does not send a pending confirmation after a new candidate replaces its task in the open turn', async () => {
  await render()
  await click('低档备用续接')
  let finish!: (result:SubtaskFallbacks) => void
  api.getSubtaskFallbacks.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  await click('确认使用低档备用')
  const updated = {...task,attempts:[{...task.attempts[0],candidateRevision:'next-sha'}]}
  api.getSubtaskFallbacks.mockResolvedValue({...first,expectedDraftSha:'next-sha'})
  await render({...job,subtasks:[updated]})
  await act(async () => finish(first))
  expect(api.run).not.toHaveBeenCalled()
  expect(button('确认使用低档备用')).toBeUndefined()
  await click('低档备用续接')
  await click('确认使用低档备用')
  expect(api.run).toHaveBeenCalledExactlyOnceWith({retrySubtask:{jobId:'job',subtaskId:'job-task',fallbackRef:luna,expectedDraftSha:'next-sha'}})
})

it('shows why a saved executor needs a new grant and sends only the explicitly confirmed change',async()=>{
  const target={identity:{connection:'third',provider:'vendor',modelId:'beta',optionId:'beta@high',effort:'high'},rank:3,billing:'api' as const}
  const choice={original:astra,target,role:'executor' as const,seat:0,revision:'old-sha',
    description:'原连接 / Astra → third / beta · high · 派单档 3 · api。仅本子任务未完成的执行步骤生效。'}
  api.getSubtaskFallbacks.mockResolvedValue({choices:[],reselect:{original:astra,reason:'历史授权不明，请重新选择模型',choices:[choice]}})
  await render()
  expect(host.textContent).toContain('历史授权不明')
  await click('重新选择模型')
  const select=host.querySelector<HTMLSelectElement>('[aria-label="替代模型"]')!
  expect(select.textContent).toContain(choice.description)
  expect(button('确认更换并续接')?.disabled).toBe(true)
  await act(async()=>{select.value='0';select.dispatchEvent(new Event('change',{bubbles:true}))})
  expect(api.run).not.toHaveBeenCalled()
  await click('确认更换并续接')
  expect(api.run).toHaveBeenCalledTimes(1)
  expect(api.run).toHaveBeenCalledWith({retrySubtask:{jobId:job.id,subtaskId:task.id,reselect:choice}})
})

it('hides fallback actions for unavailable operations, failures without a pinned SHA and old preloads', async () => {
  const custom = {id:'custom',name:'手动策略',description:'',custom:true,planner:astra,reviewer:astra,ladders:{easy:[],medium:[],hard:[],design:[]}}
  for (const j of [{...job,mode:'manual' as const},{...job,strategy:custom},{...job,status:'running' as const},
    {...job,subtasks:[{...task,dependsOn:['upstream']}]},{...job,subtasks:[{...task,type:'inspect' as const}]},
    ...(['integrating','checking'] as const).map(phase => ({...job,subtasks:[{...task,attempts:[{...task.attempts[0],phase}]}]}))]) {
    await render(j)
    expect(button('低档备用续接')).toBeUndefined()
  }
  await render(job,noRows,true)
  expect(api.getSubtaskFallbacks).not.toHaveBeenCalled()
  api.getSubtaskFallbacks.mockResolvedValue({choices:[luna]})
  await render({...job,status:'cancelled'})
  expect(button('低档备用续接')).toBeUndefined()
  expect(button('续接草稿')).toBeDefined()
  vi.stubGlobal('baton',{...api,getSubtaskFallbacks:undefined})
  await render()
  expect(button('低档备用续接')).toBeUndefined()
  expect(api.run).not.toHaveBeenCalled()
})

it('shows a reviewer recovery time beside 补验收, without offering a lower executor or running on its own', async () => {
  const until = Date.now() + 3600000
  api.getSubtaskFallbacks.mockResolvedValue({...first,until})
  await render({...job,subtasks:[{...task,attempts:[{...task.attempts[0],phase:'reviewing',failureCode:'review-call-failed'}]}]})
  expect(button('补验收')).toBeDefined()
  expect(host.querySelector('.fallback-until')?.textContent).toContain(new Date(until).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit',hour12:false}))
  expect(button('低档备用续接')).toBeUndefined()
  expect(api.run).not.toHaveBeenCalled()
})

it('resumes the original higher-tier draft after cancellation or interruption during lower-tier review and integration', async () => {
  for (const phase of ['reviewing','integrating'] as const) {
    const last = {...task.attempts[0],n:2,ref:luna,candidateRevision:'low-sha',fallbackDraftSha:'old-sha',phase,
      ...(phase === 'integrating' ? {failureCode:'interrupted' as const} : {result:'cancelled' as const})}
    await render({...job,subtasks:[{...task,attempts:[task.attempts[0],last]}]})
    expect(button('补验收')).toBeUndefined()
    expect(button('继续集成')).toBeUndefined()
    expect(button('低档备用续接')).toBeUndefined()
    await click('续接高档草稿')
    expect(api.run).toHaveBeenLastCalledWith({retrySubtask:{jobId:job.id,subtaskId:task.id}})
  }
})

it('puts the reselect control on its own row: reason, button, then the full description of the picked model before one confirmed send', async () => {
  const target = {identity:{connection:'third',provider:'vendor',modelId:'beta-with-a-very-long-model-identifier-2026-11-preview',optionId:'beta@high',effort:'high'},rank:3,billing:'api' as const}
  const choices = ['甲','乙'].map((name,i) => ({original:astra,target,role:'executor' as const,seat:i,revision:'old-sha',
    description:'原连接 / Astra → third / ' + name + ' · beta-with-a-very-long-model-identifier-2026-11-preview · high · 派单档 3 · api。仅本子任务未完成的执行步骤生效。'}))
  api.getSubtaskFallbacks.mockResolvedValue({choices:[],reselect:{original:astra,reason:'历史授权不明，请重新选择模型',choices}})
  await render()
  const box = host.querySelector('.fallback-reselect')!
  // On the task's own checklist row, below the row's title and state.
  expect(box.parentElement?.classList.contains('checklist-row-actions')).toBe(true)
  expect(box.closest('.checklist-row')?.getAttribute('data-subtask-id')).toBe(task.id)
  expect([...box.children].map(c => c.tagName + ':' + c.textContent)).toEqual(['P:历史授权不明，请重新选择模型','BUTTON:重新选择模型'])
  await click('重新选择模型')
  expect(button('重新选择模型')?.getAttribute('aria-expanded')).toBe('true')
  const group = box.querySelector('[role="group"][aria-label="重新授权此步骤"]')!
  const select = group.querySelector<HTMLSelectElement>('[aria-label="替代模型"]')!
  expect(group.querySelector('.fallback-choice')).toBeNull()
  for (const value of ['1','0']) await act(async () => { select.value = value; select.dispatchEvent(new Event('change',{bubbles:true})) })
  expect(group.querySelector('.fallback-choice')?.textContent).toBe(choices[0].description)
  expect([...group.children].map(c => c.tagName)).toEqual(['SELECT','P','BUTTON'])
  expect(api.run).not.toHaveBeenCalled()
  await act(async () => { const confirm = button('确认更换并续接')!; confirm.click(); confirm.click() })
  expect(api.run).toHaveBeenCalledExactlyOnceWith({retrySubtask:{jobId:job.id,subtaskId:task.id,reselect:choices[0]}})
})

it('still explains why a step needs a new grant when no replacement is available', async () => {
  api.getSubtaskFallbacks.mockResolvedValue({choices:[],reselect:{original:astra,reason:'原连接已停用，当前没有可授权的替代模型',choices:[]}})
  await render()
  expect(host.querySelector('.fallback-reselect p')?.textContent).toBe('原连接已停用，当前没有可授权的替代模型')
  expect(button('重新选择模型')).toBeUndefined()
  expect(api.run).not.toHaveBeenCalled()
})

it('renders grouped reviewer choices and an optional swap button when review failed without a quota block', async () => {
  const agy = {identity:{connection:'antigravity',provider:'google',modelId:'gemini-4-neon',optionId:'neon@high',effort:'high'},rank:3,billing:'subscription' as const}
  const codex = {identity:{connection:'codex',provider:'openai',modelId:'gpt-6.2-astra',optionId:'astra@xhigh',effort:'xhigh'},rank:4,billing:'subscription' as const}
  const choices = [
    {original:astra,target:agy,role:'reviewer' as const,seat:0,revision:'old-sha',group:'跨厂商推荐',label:'Antigravity Gemini 4 Neon · 订阅',
      description:'claude → antigravity。仅本子任务未完成的第 1 个评审席位生效。'},
    {original:astra,target:codex,role:'reviewer' as const,seat:0,revision:'old-sha',group:'同厂商模型（同厂审查）',label:'Codex GPT-6.2 Astra · 订阅 · 同厂审查',
      description:'claude → codex（同厂审查）。仅本子任务未完成的第 1 个评审席位生效。'}
  ]
  api.getSubtaskFallbacks.mockResolvedValue({choices:[],reselect:{original:astra,reason:'可直接点击「补验收」，或换用其他模型完成本次验收。',choices,optional:true}})
  await render({...job,subtasks:[{...task,attempts:[{...task.attempts[0],phase:'reviewing',failureCode:'review-call-failed'}]}]})
  expect(button('补验收')).toBeDefined()
  expect(button('换模型验收')).toBeDefined()
  expect(host.querySelector('.fallback-reselect')).toBeNull()

  await click('换模型验收')
  const select = host.querySelector<HTMLSelectElement>('[aria-label="替代模型"]')!
  expect([...select.querySelectorAll('optgroup')].map(g => g.label)).toEqual(['跨厂商推荐', '同厂商模型（同厂审查）'])
  expect([...select.querySelectorAll('optgroup option')].map(o => o.textContent)).toEqual([
    'Antigravity Gemini 4 Neon · 订阅', 'Codex GPT-6.2 Astra · 订阅 · 同厂审查'
  ])
  await act(async () => { select.value = '1'; select.dispatchEvent(new Event('change', {bubbles:true})) })
  expect(host.querySelector('.fallback-choice')?.textContent).toBe(choices[1].description)
  await click('确认更换并续接')
  expect(api.run).toHaveBeenCalledExactlyOnceWith({retrySubtask:{jobId:job.id,subtaskId:task.id,reselect:choices[1]}})
})

it('renders host fallback notices in English but submits the original authorization', async () => {
  const target = {identity:{connection:'codex',provider:'openai',modelId:'astra',optionId:'astra'},rank:4,billing:'subscription' as const}
  const choice = {original:astra,target,role:'reviewer' as const,seat:0,revision:'old-sha',
    group:'跨厂商推荐',label:'Codex Astra · 订阅',description:'claude → codex · 默认推理 · 派单档 4 · subscription。仅本子任务未完成的第 1 个评审席位生效。'}
  api.getSubtaskFallbacks.mockResolvedValue({choices:[],reselect:{original:astra,
    reason:'点击「补验收」将自动改用 自定义模型，也可以手动指定其他模型。',choices:[choice],optional:true}})
  setDisplayLocale('en')
  await render({...job,subtasks:[{...task,attempts:[{...task.attempts[0],phase:'reviewing',failureCode:'review-call-failed'}]}]})
  await click('Change reviewer')
  expect(host.querySelector('.fallback-reselect p')?.textContent).toContain('switch automatically to 自定义模型')
  const select = host.querySelector<HTMLSelectElement>('.fallback-reselect select')!
  expect(select.querySelector('optgroup')?.label).toBe('Recommended across providers')
  expect(select.options[1].textContent).toBe('Codex Astra · Subscription')
  await act(async () => { select.value = '0'; select.dispatchEvent(new Event('change', {bubbles:true})) })
  expect(host.querySelector('.fallback-choice')?.textContent).toContain('Default effort · Dispatch tier 4')
  await click('Switch and resume')
  expect(api.run).toHaveBeenCalledExactlyOnceWith({retrySubtask:{jobId:job.id,subtaskId:task.id,reselect:choice}})
  expect(choice.group).toBe('跨厂商推荐')
})
