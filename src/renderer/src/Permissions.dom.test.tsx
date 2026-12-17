// @vitest-environment happy-dom
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ApprovalRequest, BatonApi, JobInfo } from '../../shared/types'
import ApprovalBanner from './ApprovalBanner'
import ConversationList from './ConversationList'
import JobView, { RunRecords } from './JobView'
import { useApprovals } from './hooks/useApprovals'

const job: JobInfo = {id:'a',mode:'manual',title:'修改说明',prompt:'更新说明',repoPath:'C:/work/demo',
  createdAt:1,branch:'candidate',baseBranch:'main',worktreePath:'',status:'answered',subtasks:[]}
const ref = {agent:'c',model:'m'}
const req: ApprovalRequest = {id:'write1',jobId:'a',taskId:'t',subtaskId:'t',attemptN:1,...ref,
  kind:'file_write',toolName:'Write',title:'编辑说明',detail:'- 甲\n+ 乙',path:'README.md',
  cwd:'C:/work/temporary',similarKey:'write',createdAt:1}
const check: ApprovalRequest = {...req,id:'check1',kind:'host_check',title:'验收改动',toolName:'host_check',
  detail:'',path:undefined,command:'npm.cmd run typecheck && npm.cmd test'}
const batch: ApprovalRequest = {...req,id:'batch1',jobId:'b',kind:'plan_apply',title:'整批改动',
  detail:'新增 notes.md',degradedNote:'此连接仅支持整批确认',path:undefined}
let host: HTMLDivElement, root: Root
const render = (component:ReactNode) => act(async () => root.render(component))
const click = (el:HTMLElement) => act(async () => el.click())
const buttons = (el:Element) => Array.from(el.querySelectorAll('button'))
const named = (el:Element, name:string) => buttons(el).find(b => b.textContent === name)!
const applyPlan = vi.fn<BatonApi['applyPlan']>()
const resolveApproval = vi.fn<BatonApi['resolveApproval']>()

beforeEach(() => {
  applyPlan.mockReset(); resolveApproval.mockReset()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true)
  vi.stubGlobal('baton',{applyPlan,resolveApproval,getEvents:vi.fn().mockResolvedValue([]),onTaskEvent:() => () => {}})
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})
function approvals(requests:ApprovalRequest[], activeJob=job) {
  return <><ConversationList conversations={[[job],[{...job,id:'b',title:'第二条对话'}]]} repo={job.repoPath}
    onOpen={vi.fn()} onDeleted={vi.fn()} approvals={requests}/>
    <ApprovalBanner turns={[activeJob]} requests={requests} models={null}/></>
}
it('侧栏按对话计数，审批卡只展示当前对话的请求，审批逐项发回主进程', async () => {
  const queue = [req,check,batch]
  await render(approvals(queue))
  expect(Array.from(host.querySelectorAll('.approval-count'),el=>el.textContent)).toEqual(['待授权 2','待授权 1'])
  const cards = host.querySelectorAll('.approval-card')
  expect(cards.length).toBe(2)
  expect(cards[0].textContent).toContain('README.md')
  expect(cards[0].textContent).toContain('- 甲\n+ 乙')
  expect(cards[1].textContent).toContain(check.command)
  expect(cards[1].textContent).toContain(check.cwd)
  await click(named(cards[0],'本轮同类允许'))
  expect(resolveApproval).toHaveBeenCalledWith('write1','allow_similar')
  expect(named(cards[0],'拒绝').disabled).toBe(true)
  expect(named(cards[1],'拒绝').disabled).toBe(false)
  await click(named(cards[1],'拒绝'))
  expect(resolveApproval).toHaveBeenCalledWith('check1','deny')

  await render(approvals(queue,{...job,id:'b'}))
  const plan = host.querySelector('.approval-card')!
  expect(plan.textContent).toContain(batch.degradedNote)
  expect(buttons(plan).map(b=>b.textContent)).toEqual(['允许写入工作树','拒绝'])
  await click(named(plan,'允许写入工作树'))
  expect(resolveApproval).toHaveBeenCalledWith('batch1','allow_once')
})

it('讨论读取卡显示模型与路径，只提供单次允许和拒绝',async()=>{
  const read: ApprovalRequest = {...req,id:'read-docs',jobId:job.id,kind:'file_read',taskId:'p3',title:'讨论模型请求读取项目快照',
    path:'docs/notes',similarKey:'',detail:'目录只提供直接子项名称'}
  await render(approvals([read],{...job,mode:'consensus'}))
  const card = host.querySelector('.approval-card')!
  expect(card.textContent).toContain('docs/notes')
  expect(buttons(card).map(b=>b.textContent)).toEqual(['允许读取一次','拒绝'])
  await click(named(card,'允许读取一次'))
  expect(resolveApproval).toHaveBeenCalledWith('read-docs','allow_once')
})

it('刷新审批时先订阅，晚到的旧列表不能覆盖刚收到的请求，退出后解除订阅', async () => {
  let publish!: (requests:ApprovalRequest[])=>void
  let initial!: (requests:ApprovalRequest[])=>void
  const off = vi.fn()
  const api = {onApprovals:(cb: typeof publish) => {publish=cb;return off},
    listApprovals:() => new Promise<ApprovalRequest[]>(resolve => {initial=resolve})}
  function Queue() { return approvals(useApprovals(api)) }
  await render(<Queue/>)
  await act(async () => publish([req,check]))
  await act(async () => initial([batch]))
  expect(host.querySelectorAll('.approval-card').length).toBe(2)
  await act(async () => publish([]))
  expect(host.querySelector('.approval-queue')).toBeNull()
  await render(null)
  expect(off).toHaveBeenCalledOnce()
})
it('计划展示完整正文并可选执行权限，遇基线变化再次确认，双击只创建一轮', async () => {
  const plan:JobInfo = {...job,permissionMode:'plan',planProposal:{summary:'实施说明',markdown:'实施说明\n\n'+'细节'.repeat(1200)+'全文最后一步',baseCommit:'aaaaaaaa',
    subtasks:[{key:'t',title:'全文最后一步',type:'docs',difficulty:1,acceptance:'',dependsOn:[],prompt:'细节'}]}}
  const onStarted=vi.fn()
  const view=(j:JobInfo) => <JobView job={j} strategies={[]} models={null} onInspectTask={vi.fn()} onPlanStarted={onStarted}/>
  await render(view(plan))
  expect(host.querySelector('[aria-label="实施计划"]')?.textContent).toContain('全文最后一步')
  expect(host.textContent?.match(/全文最后一步/g)).toHaveLength(1)
  expect(host.textContent?.match(/实施说明/g)).toHaveLength(1)
  expect(host.querySelector('[data-merge-action]')).toBeNull()
  const select=host.querySelector('select')!
  expect(Array.from(select.options,o=>o.value)).toEqual(['auto','ask','acceptEdits'])
  await act(async () => {select.value='ask';select.dispatchEvent(new Event('change',{bubbles:true}))})
  applyPlan.mockResolvedValueOnce({changedHead:'bbbbbbbb'})
  await click(named(host,'按计划执行'))
  expect(applyPlan).toHaveBeenCalledWith('a','ask',undefined)
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('bbbbbbbb')
  const started={...job,id:'executed'}
  let done!: (value:{job:JobInfo})=>void
  applyPlan.mockReturnValueOnce(new Promise(resolve => {done=resolve}))
  const button=named(host,'确认按新基线执行')
  await act(async () => {button.click();button.click()})
  expect(applyPlan).toHaveBeenCalledTimes(2)
  expect(applyPlan).toHaveBeenLastCalledWith('a','ask','bbbbbbbb')
  await act(async () => done({job:started}))
  expect(onStarted).toHaveBeenCalledExactlyOnceWith(started)
  expect(host.textContent).toContain('已创建执行回合')
  await render(view({...plan,planProposal:{...plan.planProposal!,executionJobId:'executed'}}))
  expect(named(host,'按计划执行')).toBeUndefined()
  await render(view({...plan,planProposal:{...plan.planProposal!}}))
  applyPlan.mockResolvedValueOnce({changedHead:'cccccccc'})
  await click(named(host,'按计划执行'))
  expect(applyPlan).toHaveBeenLastCalledWith('a','ask',undefined)
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('cccccccc')
})
it('合并前可见计划外文件，运行详情还原当次执行方式和整轮审批计数', async () => {
  const candidate:JobInfo={...job,status:'review',permissionMode:'ask',permissionSummary:{allowed:2,denied:0},
    subtasks:[{id:'t',key:'t',title:'内容',type:'docs',difficulty:1,acceptance:'',dependsOn:[],prompt:'',status:'passed',ladder:[ref],
      attempts:[{n:1,startedAt:1,ref,result:'passed',permissionNote:'整批确认后写入工作树',outOfPlanFiles:['extra.ts']}]}]}
  const onShowRecords = vi.fn()
  await render(<JobView job={candidate} models={null} strategies={[]} onInspectTask={vi.fn()} onShowRecords={onShowRecords}/>)
  expect(host.querySelector('[aria-label="计划外文件"]')?.textContent).toContain('extra.ts')
  // 运行详情 now opens on the panel's 记录 page, from the turn's 「⋯」 menu.
  await click(host.querySelector<HTMLButtonElement>('[aria-label="更多操作"]')!)
  await click([...host.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(b => b.textContent === '运行详情')!)
  expect(onShowRecords).toHaveBeenCalledOnce()
  expect(host.querySelector('.turn-panel, .run-records')).toBeNull()
  await render(<RunRecords job={candidate} models={null} strategies={[]}/>)
  expect(host.querySelector('.run-records')?.textContent).toContain('整批确认后写入工作树')
  expect(host.querySelector('.run-records')?.textContent).toContain('允许 2 项 · 拒绝 0 项')
  expect(host.querySelector('.run-records')?.textContent).toContain('手动确认')
})
