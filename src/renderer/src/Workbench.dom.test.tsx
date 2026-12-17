// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import type { BatonApi, JobInfo } from '../../shared/types'
import JobView from './JobView'
import AcceptancePanel from './AcceptancePanel'
import Workbench from './Workbench'
import { WorkbenchFiles, diffRows, splitRows } from './WorkbenchFiles'

vi.mock('../../shared/verifiedCandidates.json', async () => ({
  default: [{ revision: 'f'.repeat(40), rows: (await import('./acceptance-example.json')).default }]
}))

it('pairs each run of deletions with the additions that replaced it, leaving blanks where one side is longer', () => {
  const rows = diffRows(['@@ -1,4 +1,4 @@', ' keep', '-old one', '-old two', '+new one', ' tail', '+only new', ''].join('\n'))
  expect(splitRows(rows).map(row => row.kind === 'pair'
    ? [row.left?.text ?? '', row.right?.text ?? ''] : row.text)).toEqual([
    '@@ -1,4 +1,4 @@', [' keep', ' keep'], ['-old one', '+new one'], ['-old two', ''], [' tail', ' tail'], ['', '+only new']
  ])
})

const job: JobInfo = { id: 'round', title: '改文件', prompt: '', repoPath: 'C:/work/shop', mode: 'manual', status: 'review',
  createdAt: 1, worktreePath: '', branch: '', baseBranch: 'main', subtasks: [] }
const files = [
  { path: 'src/app/cart.ts', status: 'M' as const, additions: 3, deletions: 1 },
  { path: 'README.md', status: 'A' as const, additions: 2, deletions: 0 }
]

it('reopens the archived sample candidate with independent outcomes, reasons and an incomplete batch',async()=>{
  const revision = 'ffffffffffffffffffffffffffffffffffffffff'
  const snapshot:JobInfo = {...job,mode:'auto',status:'failed',subtasks:[{id:'sub',key:'sub',type:'feature',title:'模型设置',
    status:'failed',difficulty:2,prompt:'',acceptance:'',dependsOn:[],ladder:[],attempts:[{n:1,startedAt:1,
      ref:{agent:'fixture',model:'test'},result:'failed',candidateRevision:revision}]}]}
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true)
  vi.stubGlobal('baton',{events:async()=>[],onEvent:()=>()=>{}})
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const saved = JSON.parse(JSON.stringify(snapshot)) as JobInfo
  await act(async()=>root.render(<Workbench job={saved} turns={[saved]} tab="tasks" value="job" models={null}
    onJump={vi.fn()} onTab={vi.fn()} onScope={vi.fn()} onInspectTask={vi.fn()} onClose={vi.fn()}/>))
  const panel = host.querySelector('[aria-label="分项验收"]')!
  expect(panel.textContent).toContain('部分通过 · 整批暂不可合并')
  const rows = [...panel.querySelectorAll('li details')]
  expect(rows.map(r=>r.querySelector('summary')?.textContent)).toEqual(['勾选、保存与重开 · 已通过','Gemini 目录暂缺后恢复 · 已通过',
    '新任务首派及改派 · 待验证','旧会话追问的模型身份 · 退回修复','旧自动任务续跑 · 退回修复','双审只补缺票 · 已通过'])
  await act(async()=>rows[3].querySelector('summary')!.click())
  expect(rows[3].textContent).toContain('误投字面 nova@high 一次')
  expect(rows.every(r=>r.textContent?.includes(revision))).toBe(true)
  await act(async()=>root.unmount())
})

afterEach(() => {
  localStorage.clear()
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})

async function mount() {
  const api = {
    workbenchChanges: vi.fn(async () => ({ files, truncated: false })),
    workbenchPatch: vi.fn(async (_scope, path: string) => ({ text: '@@ -1 +1 @@\n-' + path + ' before\n+' + path + ' after\n', truncated: false }))
  } satisfies Pick<BatonApi, 'workbenchChanges' | 'workbenchPatch'>
  vi.stubGlobal('baton', api)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const onClose = vi.fn()
  const node = document.body.appendChild(document.createElement('div'))
  const root = createRoot(node)
  await act(async () => root.render(<Workbench job={job} turns={[job]} models={null} tab="changes" value="job"
    onJump={vi.fn()} onTab={vi.fn()} onScope={vi.fn()} onInspectTask={vi.fn()} onClose={onClose}/>))
  await act(async () => {})
  const aside = node.querySelector<HTMLElement>('.wb')!
  const button = (label: string) => node.querySelector<HTMLButtonElement>('button[aria-label="' + label + '"]')!
  const press = (key: string, init: KeyboardEventInit = {}) =>
    act(async () => { (document.activeElement ?? aside).dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, ...init })) })
  return { node, aside, button, press, onClose, api }
}

it('goes full screen from the header or Ctrl+Shift+F, and Esc leaves full screen before it closes the panel', async () => {
  const { aside, button, press, onClose } = await mount()
  expect(aside.classList.contains('full')).toBe(false)
  expect(aside.querySelector('.wb-resize')).not.toBeNull()

  await act(async () => button('全屏查看').click())
  expect(aside.classList.contains('full')).toBe(true)
  expect(aside.querySelector('.wb-resize')).toBeNull()
  expect(localStorage.getItem('baton.workbench.size')).toBe('full')

  button('退出全屏').focus()
  await press('Escape')
  expect(aside.classList.contains('full')).toBe(false)
  expect(onClose).not.toHaveBeenCalled()

  await press('F', { ctrlKey: true, shiftKey: true })
  expect(aside.classList.contains('full')).toBe(true)
  await press('Escape')
  await press('Escape')
  expect(onClose).toHaveBeenCalledTimes(1)
})

it('steps through changed files, shows the name before its folder, and can hide the list for the diff', async () => {
  const { node, button, press, api } = await mount()
  const current = () => node.querySelector('.wb-change[aria-current]')?.getAttribute('data-path')
  expect(node.querySelector('.wb-list-head')?.textContent).toBe('2 个文件+5−1')
  expect(node.querySelector('.wb-change .wb-filename b')?.textContent).toBe('cart.ts')
  expect(node.querySelector('.wb-change .wb-filename i')?.textContent).toBe('src/app')
  expect(current()).toBe('src/app/cart.ts')
  expect(button('上一个文件').disabled).toBe(true)

  await act(async () => button('下一个文件').click())
  await act(async () => {})
  expect(current()).toBe('README.md')
  expect(node.querySelector('.wb-patch')?.getAttribute('data-path')).toBe('README.md')
  expect(api.workbenchPatch).toHaveBeenLastCalledWith(expect.anything(), 'README.md')

  node.querySelector<HTMLElement>('.wb-patch')!.focus()
  await press('ArrowUp', { altKey: true })
  expect(current()).toBe('src/app/cart.ts')

  await act(async () => button('收起文件列表').click())
  expect(node.querySelector('.wb-change-list')).toBeNull()
  expect(node.querySelector('.wb-split')?.getAttribute('data-list')).toBe('hidden')
  expect(localStorage.getItem('baton.workbench.list')).toBe('hidden')
  await act(async () => button('显示文件列表').click())
  expect(node.querySelector('.wb-change-list')).not.toBeNull()
})

it('keeps a dragged width and lets the arrow keys adjust it', async () => {
  localStorage.setItem('baton.workbench.width', '640')
  const { aside, press } = await mount()
  expect(aside.style.getPropertyValue('--wb-width')).toBe('640px')
  const handle = aside.querySelector<HTMLElement>('.wb-resize')!
  expect(handle.getAttribute('aria-valuenow')).toBe('640')
  handle.focus()
  await act(async () => handle.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })))
  expect(aside.style.getPropertyValue('--wb-width')).toBe('')
  expect(localStorage.getItem('baton.workbench.width')).toBe('')
  await press('ArrowLeft')
  expect(Number(localStorage.getItem('baton.workbench.width'))).toBeGreaterThanOrEqual(320)
})

it('marks each sample outcome with a glyph and words, and counts only the current candidates', async () => {
  const archived = 'ffffffffffffffffffffffffffffffffffffffff'
  const spec = {key:'save',title:'新提交的保存',steps:'保存后重开',rejectWhen:'重开后丢失',protocols:[]}
  const attempt = (n:number, revision:string) => ({n,startedAt:n,ref:{agent:'fixture',model:'test'},result:'failed' as const,candidateRevision:revision})
  const snapshot:JobInfo = {...job,mode:'auto',status:'failed',subtasks:[
    {id:'sub',key:'sub',type:'feature',title:'模型设置',status:'failed',difficulty:2,prompt:'',acceptance:'',dependsOn:[],ladder:[],
      attempts:[attempt(1,archived)]},
    {id:'next',key:'next',type:'feature',title:'保存',status:'failed',difficulty:2,prompt:'',acceptance:'',dependsOn:[],ladder:[],
      outcomes:[spec],attempts:[attempt(1,'aaaaaaa1111111'),attempt(2,'bbbbbbb2222222')]}]}
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true)
  vi.stubGlobal('baton',{events:async()=>[],onEvent:()=>()=>{}})
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  await act(async()=>root.render(<Workbench job={snapshot} turns={[snapshot]} tab="tasks" value="job" models={null}
    onJump={vi.fn()} onTab={vi.fn()} onScope={vi.fn()} onInspectTask={vi.fn()} onClose={vi.fn()}/>))
  const panel = host.querySelector('[aria-label="分项验收"]')!
  const verdict = panel.querySelector('.wb-verdict')!
  expect(verdict.textContent).toBe('部分通过 · 整批暂不可合并')
  expect(verdict.getAttribute('data-verdict')).toBe('partial')
  // Three passed, two rejected and one unverified from sample, plus the newest 保存 candidate; the older 保存 candidate stays out.
  expect([...panel.querySelectorAll('.wb-counts span')].map(s => s.textContent)).toEqual(['已通过 3','退回修复 2','待验证 2'])
  const current = panel.querySelector(':scope > details[open]')!
  expect(current.querySelector(':scope > summary')?.textContent).toBe('当前候选分项（7）')
  const rows = [...current.querySelectorAll(':scope > ul > li')]
  expect(rows.map(r => r.getAttribute('data-status'))).toEqual(['passed','passed','unverified','rejected','rejected','passed','unverified'])
  expect(rows.map(r => r.querySelector(':scope > details > summary')?.textContent)).toEqual(['勾选、保存与重开 · 已通过',
    'Gemini 目录暂缺后恢复 · 已通过','新任务首派及改派 · 待验证','旧会话追问的模型身份 · 退回修复','旧自动任务续跑 · 退回修复','双审只补缺票 · 已通过',
    '新提交的保存 · 待验证'])
  expect(rows.every(r => !r.querySelector('details')!.open)).toBe(true)
  const history = [...panel.querySelectorAll<HTMLDetailsElement>(':scope > details')].find(d => d.querySelector('summary')?.textContent?.startsWith('历史候选验收'))!
  expect(history.querySelector('summary')?.textContent).toBe('历史候选验收（1）')
  expect(history.open).toBe(false)
  expect(history.textContent).toContain('aaaaaaa1111111')
  await act(async()=>root.unmount())
})

const passedAttempt = (revision:string) => ({n:1,startedAt:1,ref:{agent:'codex',model:'astra'},result:'passed' as const,phase:'integrated' as const,
  candidateRevision:revision,baseRevision:'base000',checkedRevision:revision,reviewers:[{agent:'codex',model:'sol'}],
  reviews:[{ref:{agent:'codex',model:'sol'},pass:true,feedback:''}]})
const partialJob:JobInfo = {...job,id:'partial',mode:'auto',status:'failed',worktreePath:'C:/drafts/partial',branch:'baton/partial',subtasks:[
  {id:'good',key:'good',type:'feature',title:'独立的好改动',status:'passed',difficulty:2,prompt:'',acceptance:'',dependsOn:[],ladder:[],
    attempts:[passedAttempt('1a37f4c0aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')]},
  {id:'bad',key:'bad',type:'feature',title:'被退回的改动',status:'failed',difficulty:2,prompt:'',acceptance:'',dependsOn:[],ladder:[],
    attempts:[{n:1,startedAt:1,ref:{agent:'codex',model:'astra'},result:'failed',phase:'rejected',candidateRevision:'ec85414bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'}]}]}

async function mountTurn(turn:JobInfo) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true)
  vi.stubGlobal('baton',{getEvents:vi.fn(async()=>[]),onTaskEvent:vi.fn(()=>()=>{}),getDiff:vi.fn(async()=>[]),merge:vi.fn()})
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  await act(async()=>root.render(<JobView job={turn} models={null} strategies={[]} onInspectTask={vi.fn()}/>))
  return { host, root }
}

it('when only one part can go first, says the batch cannot merge in a warning card and names the part the merge button publishes', async () => {
  const { host, root } = await mountTurn(partialJob)
  const card = host.querySelector('section.merge-feedback.partial-delivery[aria-label="部分交付"]')!
  expect(card.textContent).toContain('整批暂不可合并，可先合并已独立验收的部分')
  expect([...card.querySelectorAll('li')].map(li => li.textContent)).toEqual(['独立的好改动 · good'])
  const merge = host.querySelector<HTMLButtonElement>('[data-merge-action]')!
  expect(merge.textContent).toBe('合并已通过部分')
  expect(host.querySelector('[aria-label="已合并通过部分"]')).toBeNull()
  await act(async()=>root.unmount())
})

it('after a partial merge lists each published part with its short SHA in a success card and keeps the remaining draft in view', async () => {
  const turn = {...partialJob,partialMerges:[{revision:'1a37f4c0aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',subtaskKey:'good',
    files:[{path:'good.txt',status:'A' as const,additions:1,deletions:0}]}]}
  const { host, root } = await mountTurn(turn)
  const done = host.querySelector('section.merge-feedback.success[aria-label="已合并通过部分"]')!
  expect(done.querySelector('h3')?.textContent).toBe('已合并通过部分到 main')
  expect([...done.querySelectorAll('li')].map(li => li.textContent)).toEqual(['独立的好改动 · good · 1a37f4c0 · 1 个文件'])
  expect(done.textContent).toContain('仍有 1 项未合并：被退回的改动。草稿保留')
  const blocked = host.querySelector('p.merge-feedback.partial-delivery')!
  expect(blocked.textContent).toBe('整批暂不可合并。请拆分交付或补齐当前提交的依赖和验收证据，剩余草稿保留。')
  expect(host.querySelector('[data-merge-action]')).toBeNull()
  await act(async()=>root.unmount())
})

it('highlights source files in WorkbenchFiles across multi-line tokens while keeping exact source lines', async () => {
  const source = '/* multi-line\ncomment */\nconst count = 7'
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('baton', {
    workbenchFiles: vi.fn(async () => ({ entries: [{ name: 'sample.ts', path: 'src/sample.ts', kind: 'file' as const }], truncated: false })),
    workbenchRead: vi.fn(async () => ({ text: source, truncated: false }))
  })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  await act(async () => root.render(<WorkbenchFiles scope={{ jobId: 'round', target: 'job' }} live={false} open={{ path: 'src/sample.ts', nonce: 1 }}/>))
  await act(async () => {})
  const codes = [...host.querySelectorAll('.wb-source .wb-line code')]
  expect(codes.map(c => c.textContent)).toEqual(['/* multi-line', 'comment */', 'const count = 7'])
  expect(codes[0].querySelector('.syntax-comment')?.textContent).toBe('/* multi-line')
  expect(codes[1].querySelector('.syntax-comment')?.textContent).toBe('comment */')
  expect(codes[2].querySelector('.syntax-keyword')?.textContent).toBe('const')
  expect(codes[2].querySelector('.syntax-number')?.textContent).toBe('7')
  const clipboard = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue()
  const copy = host.querySelector<HTMLButtonElement>('button[aria-label="复制相对路径"]')!
  await act(async () => copy.click())
  expect(clipboard).toHaveBeenCalledExactlyOnceWith('src/sample.ts')
  expect(copy.textContent).toContain('已复制')
  clipboard.mockRestore()
  await act(async () => root.unmount())
})

it('separates the edited candidate from old votes and shows its own verified SHA on reopen',async()=>{
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true)
  const ref={agent:'test',model:'test'}
  const spec={key:'scope',title:'范围',protocols:['fixtures'],steps:'检查',rejectWhen:'越界',requiresHostCheck:true}
  const vote=(revision:string)=>({ref,pass:true,feedback:'ok',outcomes:[{...spec,delivery:'scope',revision,evidence:revision+' evidence',status:'passed' as const}]})
  const original:JobInfo={...job,mode:'auto',dispatchSoul:'SOUL',reviewMode:'cross',
    workbench:{base:'base',head:'edited'},workbenchCheck:{revision:'edited',status:'pending'},
    subtasks:[{id:'step',key:'scope',title:'范围',type:'feature',difficulty:1,prompt:'',acceptance:'',outcomes:[spec],
      dependsOn:[],ladder:[ref],status:'passed',attempts:[{n:1,ref,startedAt:1,phase:'integrated',result:'passed',
        candidateRevision:'first',checkedRevision:'first',reviewers:[ref],reviews:[vote('first')]}]}]}
  const host=document.body.appendChild(document.createElement('div'))
  const root=createRoot(host)
  const current=()=>host.querySelector('details[open]')!
  const render=()=>act(async()=>root.render(<AcceptancePanel job={structuredClone(original)}/>))
  await render()
  expect(host.querySelector('.wb-verdict')!.textContent).toContain('工作台版本待验证')
  expect(current().textContent).toContain('edited')
  expect(current().textContent).not.toContain('first evidence')
  expect(host.textContent).toContain('first evidence')
  original.workbenchCheck!.status='passed'
  await render()
  expect(host.querySelector('.wb-verdict')!.textContent).toContain('暂不可合并')
  original.subtasks[0].attempts[0].reviewHistory=[{
    workbenchEdit:true,n:1,ref,startedAt:2,revision:'edited',candidateRevision:'edited',checkedRevision:'edited',
    checkedTree:'edited-tree',reviewers:[ref],reviews:[vote('edited')]}]
  await render()
  expect(current().textContent).toContain('edited evidence')
  expect(current().textContent).not.toContain('first evidence')
  expect(host.querySelector('.wb-verdict')!.textContent).toBe('分项验收通过')
  await act(async()=>root.unmount())
})
