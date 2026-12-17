// @vitest-environment happy-dom
import { act, cloneElement, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { CHAT_ATTACHMENT_LIMITS as limits, type BatonApi, type JobInfo } from '../../shared/types'
import { AvailabilityContext } from './AvailabilityBar'
import Composer from './Composer'
import ConversationPane from './ConversationPane'
import type { Models } from './ui'

const astra = { agent: 'codex', model: 'astra@high' }
const sol = { agent: 'codex', model: 'sol@low' }
const models: Models = { codex: [
  { id: astra.model, label: '6.2 Astra · high', reasoning: { model: 'astra', effort: 'high' }, tier: 'strong', protocol:'codex-cli' },
  { id: sol.model, label: '6.2 Sol · low', reasoning: { model: 'sol', effort: 'low' }, tier: 'mid' },
  { id: 'sol@high', label: '6.2 Sol · high', reasoning: { model: 'sol', effort: 'high' }, tier: 'mid' }
] }
const first: JobInfo = { id: 'first', title: '开始对话', prompt: '检查项目', mode: 'manual', manual: astra,
  status: 'answered', repoPath: 'C:/work/shop', createdAt: 1, branch: '', baseBranch: 'main', worktreePath: '', subtasks: [] }
const note = { name: '说明.txt', mimeType: 'text/plain', data: new Uint8Array([65, 66]) }
const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])
const sentNote = { id: '1', kind: 'file' as const, name: note.name, size: note.data.length, mimeType: note.mimeType }

function mockApi() {
  return {
    checkFolder: vi.fn<BatonApi['checkFolder']>().mockResolvedValue({ exists: true, git: true }),
    fetchUrlSnapshots: vi.fn<BatonApi['fetchUrlSnapshots']>(),
    pickAttachments: vi.fn<BatonApi['pickAttachments']>().mockResolvedValue([note]),
    readAttachment: vi.fn<BatonApi['readAttachment']>().mockResolvedValue(note.data),
    run: vi.fn<BatonApi['run']>().mockResolvedValue(first),
    getClaudeApprovalSupport: vi.fn<BatonApi['getClaudeApprovalSupport']>(),
    getArcAgi2: vi.fn().mockRejectedValue(Error('offline')), getOctathlon: vi.fn<BatonApi['getOctathlon']>().mockRejectedValue(Error('offline')),
    followUp: vi.fn<BatonApi['followUp']>().mockResolvedValue({ ...first, id: 'second' }),
    cancel: vi.fn<BatonApi['cancel']>().mockResolvedValue(undefined),
    updateQueuedJob: vi.fn<BatonApi['updateQueuedJob']>().mockImplementation(async (id, prompt) => ({ ...first, id, prompt, status: 'queued' })),
    reorderQueuedJobs: vi.fn<BatonApi['reorderQueuedJobs']>().mockResolvedValue([]),
    sendQueuedNow: vi.fn<BatonApi['sendQueuedNow']>().mockResolvedValue(undefined),
    setQueueMode: vi.fn<BatonApi['setQueueMode']>().mockImplementation(async (_id, mode) => ({ ...first, conversationQueueMode: mode })),
    updateConversationPermissionMode: vi.fn<BatonApi['updateConversationPermissionMode']>().mockImplementation(async (_id, mode) =>
      ({ ...first, conversationPermissionMode: mode })),
    updateConversationModel: vi.fn<BatonApi['updateConversationModel']>().mockImplementation(async (_id, ref) =>
      ({ ...first, conversationModel: ref })),
    getEvents: vi.fn<BatonApi['getEvents']>().mockResolvedValue([]),
    onTaskEvent: vi.fn<BatonApi['onTaskEvent']>().mockReturnValue(() => {})
  }
}

let api: ReturnType<typeof mockApi>, host: HTMLDivElement, root: Root
beforeEach(() => {
  api = mockApi()
  vi.stubGlobal('baton', api)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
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
const home = () => <Composer repo={first.repoPath} models={models} connections={[]} strategies={[]}
  settings={null} onPickRepo={vi.fn()} onCreatedProject={vi.fn()} onStarted={vi.fn()} onOpenSettings={vi.fn()}/>
const chat = (turns = [first], onSent = vi.fn()) => <ConversationPane turns={turns} location={null} models={models}
  strategies={[]} workbenchTab={null} onWorkbenchTab={vi.fn()} onSent={onSent} onJump={vi.fn()}/>
const input = () => host.querySelector('textarea')!
const button = (name: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!
const click = (target: HTMLElement) => act(async () => target.click())
const press = (target: HTMLElement, key: string, init: KeyboardEventInit = {}) => act(async () => {
  target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }))
})
const effortTrigger = () => host.querySelector<HTMLButtonElement>('.reasoning-effort-trigger')!
const effortSlider = () => host.querySelector<HTMLInputElement>('input[aria-label="推理强度档位"]')!
async function chooseModel(family: string, option: number) {
  await click(button('模型'))
  await click(host.querySelector<HTMLElement>('.picker-group:not(.picker-recent) [role="option"][title^="' + family + '@"]')!)
  const trigger = effortTrigger()
  if (trigger && !trigger.disabled) {
    await click(trigger)
    await click(host.querySelectorAll<HTMLButtonElement>('.reasoning-effort-steps button')[option])
    await press(effortSlider(), 'Escape')
  }
}
async function type(value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input(), value)
    input().dispatchEvent(new Event('input', { bubbles: true }))
  })
}
it.each(['home','follow-up'])('preserves the %s draft through a budget stop and points to that connection', async view => {
  localStorage.setItem('baton.mode','manual')
  const editBudget = vi.fn()
  const page = (blocked: boolean) => <AvailabilityContext.Provider value={{
    connections:[], checked:true, error:'', update:vi.fn(), editBudget,
    rows:[{agent:'codex', state:blocked ? 'budget' : 'ok', reason:blocked ? '已达每日 Token 上限' : undefined}]
  }}>{view === 'home' ? home() : chat()}</AvailabilityContext.Provider>
  await render(page(true))
  await type('保留这条消息')
  expect(button('发送').disabled).toBe(true)
  await press(input(),'Enter')
  expect(api.run).not.toHaveBeenCalled()
  expect(api.followUp).not.toHaveBeenCalled()
  await click(host.querySelector<HTMLElement>('.composer-notes .link')!)
  expect(editBudget).toHaveBeenCalledWith('codex')
  await render(page(false))
  expect(input().value).toBe('保留这条消息')
  expect(button('发送').disabled).toBe(false)
})

it.each(['manual','auto'] as const)('新建 %s 作业时使用配置的完整默认档位 ID', async mode => {
  localStorage.setItem('baton.mode',mode)
  const catalog:Models = { vendor:[
    {id:'nova',label:'Nova',tier:'mid'},
    {id:'nova@low',label:'Nova · low',tier:'mid',reasoning:{model:'nova',effort:'low'}},
    {id:'nova@high',label:'Nova · high',tier:'mid',reasoning:{model:'nova',effort:'high'},familyDefault:true}
  ]}
  await render(cloneElement(home(),{models:catalog}))
  if (mode === 'auto') {
    await click(button('SOUL 队长'))
    await click(host.querySelector<HTMLElement>('[role=option][title="nova@high"]')!)
  }
  await type('验证默认档位')
  await click(button(mode === 'manual' ? '发送' : '运行'))
  expect(api.run).toHaveBeenCalledWith(expect.objectContaining({
    mode,[mode === 'manual' ? 'manual' : 'leader']:{agent:'vendor',model:'nova@high'}
  }))
})
it('首页将推理控制放到权限左边：原生滑块切档，只发送所选连接当前目录中真实提供的选项', async () => {
  const catalog: Models = {
    codex: [
      { id:'sol@low', label:'Sol · low', reasoning:{ model:'sol', effort:'low' }, tier:'mid' },
      { id:'sol@xhigh', label:'Sol · xhigh', reasoning:{ model:'sol', effort:'xhigh' }, tier:'mid', familyDefault:true }
    ],
    third: [
      { id:'encoded/low-v2', label:'第三方模型 · low', reasoning:{ model:'other-v2', effort:'low' }, tier:'strong', protocol:'openai-api' },
      { id:'encoded/long-thinking-beta', label:'第三方模型 · long-thinking', reasoning:{ model:'other-v2', effort:'long-thinking' }, tier:'strong', protocol:'openai-api' },
      { id:'literal@model', label:'固定档模型', tier:'strong', protocol:'openai-api' }
    ]
  }
  localStorage.setItem('baton.mode','manual')
  await render(cloneElement(home(),{models:catalog}))
  expect(effortTrigger().closest('.reasoning-effort')?.nextElementSibling?.querySelector('.permission-trigger')).toBeTruthy()
  await click(effortTrigger())
  expect(effortSlider().getAttribute('aria-valuetext')).toBe('极高 (xhigh)')
  expect(document.activeElement).toBe(effortSlider())
  await act(async () => {
    const slider = effortSlider()
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(slider,'0')
    slider.dispatchEvent(new Event('input',{ bubbles:true }))
  })
  expect(effortSlider().getAttribute('aria-valuetext')).toBe('低 (low)')
  await press(effortSlider(),'Escape')
  expect(document.activeElement).toBe(effortTrigger())
  await click(button('模型'))
  expect(host.querySelector('.picker-strength')).toBeNull()
  await click(host.querySelector<HTMLElement>('.picker-list [role="option"][title="sol@low"]')!)
  expect(effortTrigger().getAttribute('aria-label')).toContain('低 (low)')
  await click(button('模型'))
  await click(host.querySelector<HTMLElement>('.picker-list [role="option"][title="encoded/low-v2"]')!)
  await press(effortTrigger(), 'ArrowDown')
  expect([...host.querySelectorAll('.reasoning-effort-steps button')].map(x=>x.getAttribute('aria-label'))).toEqual(['选择 低 (low)','选择 long-thinking'])
  await press(effortSlider(), 'End')
  expect(effortSlider().getAttribute('aria-valuetext')).toBe('long-thinking')
  await press(effortSlider(),'Enter')
  expect(document.activeElement).toBe(effortTrigger())
  expect(api.run).not.toHaveBeenCalled()
  await type('用当前的档位发送')
  await click(button('发送'))
  expect(api.run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    mode:'manual', manual:{agent:'third',model:'encoded/long-thinking-beta'}
  }))
  await click(button('模型'))
  await click(host.querySelector<HTMLElement>('.picker-list [role="option"][title="literal@model"]')!)
  expect(effortTrigger().disabled).toBe(true)
  expect(effortTrigger().getAttribute('aria-label')).toBe('推理强度：不可调')
})

it('派单追问更改主导推理强度，只在发送前按现有流程确认和保存精确档位', async () => {
  await render(chat([{...first,mode:'auto',manual:undefined,leader:sol}]))
  expect(effortTrigger().getAttribute('aria-label')).toContain('低 (low)')
  await click(effortTrigger())
  await press(effortSlider(),'ArrowRight')
  expect(effortSlider().getAttribute('aria-valuetext')).toBe('高 (high)')
  await press(effortSlider(),'Escape')
  expect(api.updateConversationModel).not.toHaveBeenCalled()
  await type('使用高推理追问')
  await click(button('发送'))
  expect(api.updateConversationModel).toHaveBeenCalledExactlyOnceWith(first.id,{agent:sol.agent,model:'sol@high'})
  expect(api.followUp).toHaveBeenCalledTimes(1)
  expect(api.updateConversationModel.mock.invocationCallOrder[0]).toBeLessThan(api.followUp.mock.invocationCallOrder[0])
})

function transfer(type: 'drop' | 'paste', files: File[]) {
  const data = new DataTransfer()
  for (const file of files) data.items.add(file)
  const event = type === 'drop' ? new Event(type, { bubbles: true, cancelable: true })
    : new ClipboardEvent(type, { clipboardData: data, bubbles: true, cancelable: true })
  if (type === 'drop') Object.defineProperty(event, 'dataTransfer', { value: data })
  return act(async () => { input().dispatchEvent(event) })
}

it.each([
  { view: '新对话', node: home, min: 104, grip: 'bottom', d: 1 },
  { view: '追问', node: chat, min: 46, grip: 'top', d: -1 }
])('$view 的缩放角在会移动的那条边上（$grip），朝外拖增高、朝里拖降低，限制高度并支持方向键', async ({ node, min, grip, d }) => {
  vi.stubGlobal('innerHeight', 800)
  await render(node())
  const handle = host.querySelector<HTMLElement>('[aria-label="调整输入框高度"]')!
  expect(handle.parentElement!.classList.contains('grip-' + grip)).toBe(true)
  vi.spyOn(input(), 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, min + 10))
  const pointer = (type: string, clientY: number) => act(async () => {
    handle.dispatchEvent(new PointerEvent(type, { bubbles: true, clientY, pointerId: 1, button: 0 }))
  })
  await pointer('pointerdown', 400)
  await pointer('pointermove', 400 + d * 60)
  expect(input().style.height).toBe(min + 70 + 'px')
  await pointer('pointermove', 400 + d * 4000)
  expect(input().style.height).toBe('240px')
  await pointer('pointermove', 400 - d * 20)
  expect(input().style.height).toBe(min + 'px')
  await pointer('pointerup', 400 - d * 20)
  await pointer('pointermove', 400 + d * 100)
  expect(input().style.height).toBe(min + 'px')
  const grow = d > 0 ? 'ArrowDown' : 'ArrowUp', shrink = d > 0 ? 'ArrowUp' : 'ArrowDown'
  await press(handle, grow)
  expect(parseInt(input().style.height)).toBeGreaterThan(min)
  await press(handle, shrink)
  expect(input().style.height).toBe(min + 'px')
})

it('跳到待合并回合后，追问栏仍能发送先前拖入的附件', async () => {
  await render(chat([{ ...first, status: 'review', subtasks: [{ id: 't', key: 'edit', title: '编辑', prompt: '', type: 'simple_edit',
    difficulty: 1, acceptance: '', dependsOn: [], status: 'passed', ladder: [astra], attempts: [] }] }]))
  await transfer('drop', [new File(['内容'], '改动.txt')])
  await click(host.querySelector<HTMLButtonElement>('.followup-note-action')!)
  expect(document.activeElement).toBe(host.querySelector('#turn-first .turn-primary'))
  expect(api.followUp).not.toHaveBeenCalled()
  await click(button('发送'))
  expect(api.followUp).toHaveBeenCalledWith(first.id, '', [expect.objectContaining({ name: '改动.txt' })], 'plan', true)
})

it('旧手动计划仍可按计划执行，普通追问进入单模型聊天', async () => {
  const plan:JobInfo = {...first, permissionMode:'plan', planProposal:{summary:'历史计划',baseCommit:'abc1234'}}
  await render(chat([plan]))
  expect(host.querySelector('[aria-label="实施计划"]')?.textContent).toContain('按计划执行')
  expect(host.querySelector('.permission-trigger')?.getAttribute('aria-label')).toBe('权限模式：计划')
  await type('帮我解释第二步')
  await click(button('发送'))
  expect(api.followUp).toHaveBeenCalledExactlyOnceWith(plan.id,'帮我解释第二步',undefined,'plan',true)
})

it('正在执行时可切到 Sol 的指定推理程度，保存成功后才发送', async () => {
  let save!: (job: JobInfo) => void
  api.updateConversationModel.mockReturnValueOnce(new Promise(resolve => { save = resolve }))
  const onSent = vi.fn()
  await render(chat([{ ...first, status: 'running', conversationModel: astra }], onSent))
  const picker = button('模型')
  expect(picker.textContent).toContain('6.2 Astra')
  await chooseModel('sol', 0)
  expect(picker.textContent).toContain('6.2 Sol')
  expect(effortTrigger().getAttribute('aria-label')).toBe('推理强度：低 (low)')
  expect(host.querySelector('.turn-head')?.textContent).toContain('6.2 Astra')
  await type('下一条')
  await press(input(), 'Enter', { shiftKey: true })
  await press(input(), 'Enter', { isComposing: true })
  expect(api.followUp).not.toHaveBeenCalled()
  await press(input(), 'Enter')
  expect(api.updateConversationModel).toHaveBeenCalledWith(first.id, sol)
  expect(api.followUp).not.toHaveBeenCalled()
  await chooseModel('astra', 0)
  await act(async () => save({ ...first, conversationModel: sol }))
  expect(api.followUp).toHaveBeenCalledWith(first.id, '下一条', undefined, 'plan', true)
  expect(api.updateConversationModel).toHaveBeenCalledTimes(1)
  expect(onSent).toHaveBeenCalledTimes(1)
  await type('再下一条')
  await press(input(), 'Enter')
  expect(api.updateConversationModel).toHaveBeenLastCalledWith(first.id, astra)
  expect(api.followUp).toHaveBeenLastCalledWith(first.id, '再下一条', undefined, 'plan', true)
})

it('模型保存失败时提示原因，保留当前选择和输入以便重试', async () => {
  api.updateConversationModel.mockRejectedValueOnce(new Error('请选择已启用的模型及推理档位'))
  await render(chat([{ ...first, conversationModel: sol }]))
  const picker = button('模型')
  expect(picker.textContent).toContain('6.2 Sol')
  expect(effortTrigger().getAttribute('aria-label')).toBe('推理强度：低 (low)')
  await chooseModel('sol', 1)
  await type('保留消息')
  await click(button('发送'))
  expect(api.updateConversationModel).toHaveBeenCalledWith(first.id, { ...sol, model: 'sol@high' })
  expect(api.followUp).not.toHaveBeenCalled()
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('请选择已启用的模型')
  expect(picker.textContent).toContain('6.2 Sol')
  expect(effortTrigger().getAttribute('aria-label')).toBe('推理强度：高 (high)')
  expect(input().value).toBe('保留消息')
})

it('追问重选相同显示 ID 仍需确认，可单独授权同模型的已勾选档位', async () => {
  await render(chat([{...first,manual:sol,conversationModel:sol}]))
  await chooseModel('sol',0)
  const grant = [...host.querySelectorAll('label')].find(l=>l.textContent?.includes('当前已勾选'))!.querySelector('input')!
  expect(grant.checked).toBe(false)
  expect(host.textContent).toContain('适用于本次及后续追问')
  await click(grant)
  expect(api.updateConversationModel).not.toHaveBeenCalled()
  await type('按新选择继续')
  await click(button('发送'))
  expect(api.updateConversationModel).toHaveBeenCalledWith(first.id,sol,undefined,true)
  expect(api.followUp).toHaveBeenCalledTimes(1)
})

it('同名新品不会被预选，重选前显示原强度、原因和范围，发送才授权',async()=>{
  const selected = {connection:'codex',provider:'codex',protocol:'codex-cli' as const,
    optionId:'nova@high',modelId:'nova',effort:'high',rank:3,billing:'subscription' as const}
  const turns = [{...first,manual:{agent:'codex',model:'nova@high'},manualGrant:{selected}}]
  const inventory:Models = {codex:[{id:'nova@high',label:'同名独立模型',tier:'mid',protocol:'codex-cli'}]}
  await render(<ConversationPane turns={turns} location={null} models={inventory} strategies={[]} workbenchTab={null}
    onWorkbenchTab={vi.fn()} onSent={vi.fn()} onJump={vi.fn()}/>)
  expect(button('模型').textContent).toContain('请选择')
  expect(host.textContent).toContain('nova · high 同名选项的模型身份已变更')
  await click(button('模型'))
  await click(host.querySelector<HTMLButtonElement>('[role="option"][title="nova@high"]')!)
  expect(host.textContent).toContain('codex · 同名独立模型')
  expect(host.textContent).toContain('适用于本次及后续追问')
  expect(api.updateConversationModel).not.toHaveBeenCalled()
  expect(api.followUp).not.toHaveBeenCalled()
  await type('确认继续')
  await click(button('发送'))
  expect(api.updateConversationModel).toHaveBeenCalledWith(first.id,turns[0].manual)
  expect(api.followUp).toHaveBeenCalledTimes(1)
})

it('用主进程选择器、拖放和粘贴添加附件，显示缩略图与大小并可逐个移除', async () => {
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:preview')
  const revoke = vi.spyOn(URL, 'revokeObjectURL')
  localStorage.setItem('baton.mode', 'manual')
  await render(home())
  const send = button('发送')
  expect(send.disabled).toBe(true)
  await click(button('添加附件'))
  expect(api.pickAttachments).toHaveBeenCalledOnce()
  const list = host.querySelector('[aria-label="待发送附件"]')!
  expect(list.textContent).toContain('说明.txt')
  expect(list.textContent).toContain('2 B')
  await transfer('drop', [new File(['代码'], '代码.ts', { type: 'text/plain' })])
  await transfer('paste', [new File([png], '截图.png', { type: 'image/png' }),
    new File(['第三项'], '剪贴板.txt', { type: 'text/plain' })])
  expect(list.querySelector('img')?.getAttribute('src')).toBe('blob:preview')
  expect(list.textContent).toContain('截图.png')
  expect(list.textContent).toContain('剪贴板.txt')
  await click(button('移除 截图.png'))
  expect(revoke).toHaveBeenCalledWith('blob:preview')
  expect(list.textContent).not.toContain('截图.png')
  await press(input(), 'Enter')
  expect(api.run).toHaveBeenCalledWith(expect.objectContaining({ prompt: '', attachments: [
    note,
    { name: '代码.ts', mimeType: 'text/plain', data: new TextEncoder().encode('代码') },
    { name: '剪贴板.txt', mimeType: 'text/plain', data: new TextEncoder().encode('第三项') }
  ] }))
  expect(host.querySelector('[aria-label="待发送附件"]')).toBeNull()
})

it('超出单件、总大小、数量或图片格式限制时保留原附件并提示', async () => {
  api.pickAttachments.mockResolvedValueOnce([note])
  await render(home())
  await click(button('添加附件'))
  const alert = () => host.querySelector('[role="alert"]')?.textContent
  await transfer('drop', [new File([new Uint8Array(limits.fileBytes + 1)], '大文件.txt')])
  expect(alert()).toContain('5 MiB')
  const big = new File([new Uint8Array(limits.fileBytes)], '文件.bin')
  await transfer('drop', Array(4).fill(big))
  expect(alert()).toContain('16 MiB')
  await transfer('drop', Array(8).fill(new File(['a'], '小文件.txt')))
  expect(alert()).toContain('8 个文件')
  await transfer('paste', [new File(['<svg/>'], '未支持.svg', { type: 'image/svg+xml' })])
  expect(alert()).toContain('不支持')
  await transfer('paste', [new File(['<svg/>'], '未知格式.svg')])
  expect(alert()).toContain('未知格式.svg')
  api.pickAttachments.mockRejectedValueOnce(new Error("Error invoking remote method 'baton:pickAttachments': Error: 附件内容与文件类型不符"))
  await click(button('添加附件'))
  expect(alert()).toContain('附件内容与文件类型不符')
  expect(host.querySelector('[aria-label="待发送附件"]')?.textContent).toContain('说明.txt')
})

it('追问发送失败保留附件，可再次发送并在用户气泡中显示附件', async () => {
  const screenshot = { name: '截图.png', mimeType: 'image/png', data: png }
  const second: JobInfo = { ...first, id: 'second', createdAt: 2, prompt: '', attachments: [
    sentNote, { id: '2', kind: 'image', name: screenshot.name, mimeType: screenshot.mimeType, size: png.length }
  ] }
  api.followUp.mockRejectedValueOnce(new Error('发送失败')).mockResolvedValueOnce(second)
  const onSent = vi.fn()
  await render(chat([first], onSent))
  await click(button('添加附件'))
  await transfer('paste', [new File([png], screenshot.name, { type: screenshot.mimeType })])
  await click(button('发送'))
  expect(host.querySelector('[role="alert"]')?.textContent).toBe('发送失败')
  expect(host.querySelector('[aria-label="待发送附件"]')).not.toBeNull()
  await click(button('发送'))
  expect(api.followUp).toHaveBeenLastCalledWith(first.id, '', [note, screenshot], 'plan', true)
  expect(onSent).toHaveBeenCalledWith(second)
  expect(host.querySelector('[aria-label="待发送附件"]')).toBeNull()
  await render(chat([first, second]))
  const sent = host.querySelector('#turn-second .turn-question [aria-label="已发送附件"]')
  expect(sent?.textContent).toContain('说明.txt')
  expect(sent?.textContent).toContain('2 B')
  expect(sent?.textContent).toContain('截图.png')
})

it('读完附件后才允许发送，保留普通文本粘贴', async () => {
  let picked!: (files: typeof note[]) => void
  api.pickAttachments.mockReturnValueOnce(new Promise(resolve => { picked = resolve }))
  await render(chat())
  const data = new DataTransfer()
  data.setData('text/plain', '跟进')
  const paste = new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true })
  await act(async () => { input().dispatchEvent(paste) })
  expect(paste.defaultPrevented).toBe(false)

  await type('跟进')
  await click(button('添加附件'))
  expect(button('发送').disabled).toBe(true)
  await press(input(), 'Enter')
  expect(api.followUp).not.toHaveBeenCalled()
  await act(async () => picked([note]))
  await click(button('发送'))
  expect(api.followUp).toHaveBeenCalledWith(first.id, '跟进', [note], 'plan', true)
})

it('重试只有附件的失败消息时读取原文件', async () => {
  await render(chat([{ ...first, status: 'failed', prompt: '', attachments: [sentNote] }]))
  await click(host.querySelector<HTMLElement>('.turn-action[title="把这个问题重新发一遍"]')!)
  expect(api.readAttachment).toHaveBeenCalledWith(first.id, sentNote.id)
  expect(api.followUp).toHaveBeenCalledWith(first.id, '', [note], 'plan', true)
})

const autoTurn: JobInfo = {...first, mode:'auto', manual:undefined, leader:astra}
it.each([['新对话', home], ['追问', () => chat([autoTurn])]] as const)('自动模式%s 权限菜单紧邻回形针，支持四个中文选项、键盘与焦点返回', async (_name, view) => {
  await render(view())
  const trigger = button('权限模式：自动')
  expect(trigger.parentElement?.nextElementSibling).toBe(button('添加附件'))
  expect(trigger.getAttribute('aria-haspopup')).toBe('menu')
  await click(trigger)
  const options = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'))
  expect(options.map(o => o.querySelector('b')?.textContent)).toEqual(['自动', '手动确认', '接受编辑', '计划'])
  expect(options.map(o => o.querySelector('kbd')?.textContent)).toEqual(['1', '2', '3', '4'])
  expect(document.activeElement).toBe(options[0])
  await press(options[0], 'ArrowUp')
  expect(document.activeElement).toBe(options[3])
  await press(options[3], 'ArrowDown')
  expect(document.activeElement).toBe(options[0])
  await press(options[0], '2', {isComposing:true})
  expect(trigger.getAttribute('aria-expanded')).toBe('true')
  await press(options[0], 'Escape')
  expect(document.activeElement).toBe(trigger)
  await click(trigger)
  await act(async () => { document.body.dispatchEvent(new PointerEvent('pointerdown', {bubbles:true})) })
  expect(trigger.getAttribute('aria-expanded')).toBe('false')
  await click(trigger)
  const tab = new KeyboardEvent('keydown', {key:'Tab',shiftKey:true,bubbles:true,cancelable:true})
  await act(async () => { document.activeElement!.dispatchEvent(tab) })
  expect(tab.defaultPrevented).toBe(false)
  await press(document.activeElement as HTMLElement, '4')
  expect(button('权限模式：计划')).toBe(trigger)
  expect(input().placeholder).toBe('描述要做的事，先出计划，不改代码…')
})

it('自动派单首次发送锁定权限，讨论模式只能只读', async () => {
  await render(home())
  await click(button('权限模式：自动'))
  await press(document.activeElement as HTMLElement, 'ArrowDown')
  await press(document.activeElement as HTMLElement, ' ')
  await type('检查权限')
  await click(button('运行'))
  expect(api.run).toHaveBeenCalledWith(expect.objectContaining({mode:'auto',permissionMode:'ask'}))
  await click(button('工作方式：派单'))
  const discussion = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')).find(el => el.textContent?.includes('讨论'))!
  await click(discussion)
  expect(button('工作方式：讨论')).not.toBeNull()
  expect(button('权限模式：讨论只读').disabled).toBe(true)
  expect(host.querySelector('[role="menuitemradio"]')).toBeNull()
})

it('权限修改仅用于下一条消息，已排队回合保留发送时快照', async () => {
  await render(chat([{ ...autoTurn, permissionMode:'plan', conversationPermissionMode:'ask' },
    { ...autoTurn, id:'queued', createdAt:2, status:'queued', permissionMode:'acceptEdits' }]))
  const snapshot = host.querySelector('#turn-queued .turn-permission')
  expect(snapshot?.textContent).toContain('接受编辑')
  await click(button('权限模式：手动确认'))
  await press(document.activeElement as HTMLElement, 'ArrowDown')
  await press(document.activeElement as HTMLElement, 'ArrowDown')
  await press(document.activeElement as HTMLElement, 'Enter')
  expect(api.updateConversationPermissionMode).toHaveBeenCalledWith('first','plan')
  expect(snapshot?.textContent).toContain('接受编辑')
  await type('继续')
  await press(input(), 'Enter')
  expect(api.followUp).toHaveBeenCalledWith('queued','继续',undefined,'plan')
})

it('手动新对话直接发送给选中的模型和推理档，可显式同意调整强度', async () => {
  localStorage.setItem('baton.mode','manual')
  await render(home())
  await chooseModel('sol', 0)
  expect(host.querySelector('.permission-trigger')?.getAttribute('aria-label')).toBe('权限模式：自动')
  expect(host.querySelector('.chat-strategy')).toBeNull()
  const grant = [...host.querySelectorAll('label')].find(l => l.textContent?.includes('当前已勾选'))!.querySelector('input')!
  expect(grant.checked).toBe(false)
  await click(grant)
  await type('请只读介绍项目')
  await click(button('发送'))
  expect(api.run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({manualChat:true, mode:'manual',
    manual:sol, prompt:'请只读介绍项目', allowEffortFallback:true}))
  expect(api.run.mock.calls[0][0]).toHaveProperty('permissionMode', 'auto')
  expect(api.getClaudeApprovalSupport).not.toHaveBeenCalled()
})

it('聊天回合只订阅这一轮的回复，能停止并列队的消息，重开直接显示已保存的答复', async () => {
  const running:JobInfo = {...first, manualChat:true, status:'running', permissionMode:'ask'}
  const queued:JobInfo = {...running, id:'second', createdAt:2, status:'queued'}
  await render(cloneElement(chat([running,queued]),{workbenchTab:'tasks'}))
  expect(api.getEvents).toHaveBeenCalledExactlyOnceWith(running.id)
  // A saved progress page falls back to the chat's files page while retaining the unified workbench entry.
  expect(host.querySelector('.turn-controls, .strategy-chip, #wb-tab-tasks')).toBeNull()
  expect(host.querySelector('.panel-toggle')).not.toBeNull()
  expect(host.querySelector('#wb-tab-files')?.getAttribute('aria-selected')).toBe('true')
  // Recorded as 'ask' before chat permissions took effect: the turn ran read-only and the next message starts there.
  expect(host.querySelector('.permission-trigger')?.getAttribute('aria-label')).toBe('权限模式：计划')
  expect(host.textContent).toContain('正在回复')
  expect(host.textContent).toContain('已排队')
  const [notify] = api.onTaskEvent.mock.calls[0]
  await act(async () => notify({taskId:'other', ts:1, event:{kind:'text',text:'别人的答复'}}))
  await act(async () => notify({taskId:running.id, ts:2, event:{kind:'text',text:'我的**答复**'}}))
  expect(host.textContent).not.toContain('别人的答复')
  expect(host.querySelector('.turn-answer strong')?.textContent).toBe('答复')
  await click(button('停止当前回复，并取消排队中的 1 条消息'))
  expect(api.cancel.mock.calls).toEqual([['second'],['first']])
  await render(chat([{...running,status:'answered',answer:'我的**答复**',planUsage:{inputTokens:10,outputTokens:3}}]))
  expect(host.querySelectorAll('.turn-answer')).toHaveLength(1)
  expect(host.querySelector('.turn-answer strong')?.textContent).toBe('答复')
  expect(host.textContent).toContain('10 输入 / 3 输出')
})

it('显示当前动作、可展开的思考和增量 Markdown，清除工具预告；中断后仅保留思考记录', async () => {
  const job:JobInfo = {...first,manualChat:true,status:'running'}
  const thinking = {text:'已检查依赖',elapsedMs:2000}
  Object.assign(api,{getChatPreview:async () => ({body:'先看看',thinking})})
  await render(chat([job]))
  const publish = async (event:Parameters<Parameters<BatonApi['onTaskEvent']>[0]>[0]['event']) => {
    await act(async () => { for (const [notify] of api.onTaskEvent.mock.calls) notify({taskId:job.id,ts:1,event}) })
  }
  expect(host.querySelector('.turn-answer')?.textContent).toBe('先看看')
  const fold = host.querySelector<HTMLDetailsElement>('.chat-thinking')!
  expect(fold.open).toBe(false)
  expect(fold.querySelector('summary')?.textContent).toContain('2 秒')
  await click(fold.querySelector('summary')!)
  expect(fold.textContent).toContain('已检查依赖')
  await publish({kind:'tool',name:'Read',detail:'{"file_path":"src/AGENTS.md"}'})
  await publish({kind:'chat_preview',preview:{body:'',thinking}})
  expect(host.querySelector('.turn-answer')).toBeNull()
  expect(host.querySelector('.chat-process summary')?.textContent).toContain('1 步 · 读取 AGENTS.md')
  await click(host.querySelector('.chat-process summary')!)
  expect(host.querySelector('.chat-process li')?.textContent).toContain('AGENTS.md')
  await publish({kind:'chat_preview',preview:{body:'现在**可见**',thinking}})
  expect(host.querySelector('.turn-answer strong')?.textContent).toBe('可见')
  await render(chat([{...job,status:'cancelled',chatThinking:thinking}]))
  expect(host.querySelector('.turn-answer')).toBeNull()
  expect(host.querySelector('.chat-thinking')?.textContent).toContain('已检查依赖')
})

it('复制原始 Markdown，编辑提问后发送新回合，并从回复定位项目文件行范围', async () => {
  const source = '**源码** [定位](src/a.ts#L10-L20) [网页](https://example.test) [越界](../b)'
  const job = {...first,manualChat:true,answer:source}
  const copied = vi.spyOn(navigator.clipboard,'writeText').mockResolvedValue()
  const read = vi.fn().mockResolvedValue({text:Array.from({length:25},(_,i)=>'行'+(i+1)).join('\n')})
  Object.assign(api,{workbenchRead:read,workbenchFiles:async()=>({entries:[]})})
  const onTab = vi.fn()
  const page = (opened:boolean) => cloneElement(chat([job]),{workbenchTab:opened?'files':null,onWorkbenchTab:onTab})
  await render(page(false))
  const action = (text:string) => [...host.querySelectorAll('button')].find(b=>b.textContent===text)!
  await click(action('复制'))
  expect(copied).toHaveBeenLastCalledWith(source)
  expect(action('已复制')).toBeDefined()
  await click(action('复制提问'))
  expect(copied).toHaveBeenLastCalledWith(job.prompt)
  await click(action('编辑重发'))
  expect(document.activeElement).toBe(input())
  expect(input().value).toBe(job.prompt)
  await type('修改后的提问')
  expect(host.querySelector('.turn-question')?.textContent).toContain(job.prompt)
  expect(host.querySelectorAll('.turn-answer button.repo-link')).toHaveLength(1)
  await click(action('定位'))
  expect(onTab).toHaveBeenCalledWith('files')
  await render(page(true))
  expect(read).toHaveBeenCalledWith({jobId:job.id,target:'project'},'src/a.ts')
  const highlighted = host.querySelectorAll('.wb-line[data-highlighted]')
  expect(highlighted).toHaveLength(11)
  expect(highlighted[0].textContent).toContain('行10')
  expect(highlighted[10].textContent).toContain('行20')
  await press(input(),'Enter')
  expect(api.followUp.mock.calls.map(args => args.slice(0,2))).toEqual([[job.id,'修改后的提问']])
})

it('旧手动回合显示实际被拒绝的操作，保留原始提示，重新发送走聊天', async () => {
  const detail = '本轮的命令请求未获授权。Baton 后台无法弹出确认框。若要分析项目外的文件，可将所需文件加入当前项目并提交。'
  const failed:JobInfo = {...first,status:'failed', failureCode:'subtasks-incomplete', error:'子任务未完成', subtasks:[
    {key:'one',id:'t',title:'功能',type:'feature',prompt:'',acceptance:'',dependsOn:[],difficulty:3,status:'failed',ladder:[astra],
      attempts:[{n:1,startedAt:1,ref:astra,feedback:detail,result:'failed'}]}
  ]}
  await render(chat([failed]))
  expect(host.querySelector('[role=alert]')?.textContent).toBe('本轮的命令请求未获授权。')
  expect(host.querySelector('details')?.textContent).toContain(detail)
  expect(host.querySelector('.panel-toggle[data-tab],.strategy-chip')).toBeNull()
  expect(host.querySelector('.permission-trigger')?.getAttribute('aria-label')).toBe('权限模式：计划')
  await click(host.querySelector<HTMLElement>('button[title="把这个问题重新发一遍"]')!)
  expect(api.followUp).toHaveBeenCalledExactlyOnceWith(first.id,first.prompt,undefined,'plan',true)
})

it('停止期间不能再发送追问，草稿与附件保留；停止完成或失败后可继续，运行中仍可排队', async () => {
  const running: JobInfo = { ...first, manualChat: true, status: 'running' }
  let finishCancel!: () => void, failCancel!: (err: Error) => void
  api.cancel.mockImplementation(() => new Promise<void>((resolve, reject) => { finishCancel = resolve; failCancel = reject }))
  await render(chat([running]))
  await type('停止后再说')
  await click(button('添加附件'))
  await click(button('停止当前回复'))
  expect(api.cancel).toHaveBeenCalledTimes(1)
  expect(host.textContent).toContain('正在停止')
  expect(button('发送').disabled).toBe(true)
  await click(button('发送'))
  await press(input(), 'Enter')
  await act(async () => { host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) })
  expect(api.followUp).not.toHaveBeenCalled()
  expect(input().value).toBe('停止后再说')
  expect(host.querySelector('[aria-label="待发送附件"]')?.textContent).toContain('说明.txt')

  // Cancel fails: the turn keeps running, the error shows, and the draft can still be queued behind it.
  await act(async () => failCancel(new Error('停止失败')))
  expect(host.querySelector('[role="alert"]')?.textContent).toBe('停止失败')
  expect(button('发送').disabled).toBe(false)
  await click(button('发送'))
  expect(api.followUp).toHaveBeenCalledExactlyOnceWith(running.id, '停止后再说', [note], 'plan', true)

  // Stop again and let it finish: once the turn is cancelled the composer is free again.
  await type('第二条')
  await click(button('停止当前回复'))
  await press(input(), 'Enter')
  expect(api.followUp).toHaveBeenCalledTimes(1)
  await act(async () => finishCancel())
  await render(chat([{ ...running, status: 'cancelled' }]))
  expect(host.textContent).not.toContain('正在停止')
  await press(input(), 'Enter')
  expect(api.followUp).toHaveBeenCalledTimes(2)
  expect(api.followUp).toHaveBeenLastCalledWith(running.id, '第二条', undefined, 'plan', true)
})

it('输入框下的说明共用一个容器并逐条分行，没有说明时不渲染容器', async () => {
  localStorage.setItem('baton.mode', 'auto')
  await render(home())
  expect(host.querySelector('.composer-notes')).toBeNull()
  await act(async () => root.unmount())
  root = createRoot(host)
  localStorage.setItem('baton.mode', 'manual')
  await render(home())
  await chooseModel('sol', 0)
  const homeNotes = host.querySelectorAll('.composer .composer-notes')
  expect(homeNotes).toHaveLength(1)
  expect([...homeNotes[0].children].map(c => c.textContent)).toEqual(['允许在同一模型当前已勾选的推理档内调整'])
  await act(async () => root.unmount())
  root = createRoot(host)

  await render(chat())
  expect(host.querySelector('.composer-notes')).toBeNull()
  await chooseModel('sol', 0)
  const notes = host.querySelector('.followup-form .composer-notes')!
  expect([...notes.children].map(c => c.tagName)).toEqual(['P', 'LABEL'])
  expect(notes.children[0].textContent).toContain('原选择')
  const label = notes.querySelector<HTMLLabelElement>('label.composer-note-check')!
  await click(label.querySelector('span')!)
  expect(label.querySelector('input')!.checked).toBe(true)
  expect(api.updateConversationModel).not.toHaveBeenCalled()
  expect(api.followUp).not.toHaveBeenCalled()
  await type('换档继续')
  await click(button('发送'))
  expect(api.updateConversationModel).toHaveBeenCalledExactlyOnceWith(first.id, sol, undefined, true)
  expect(host.querySelector('.composer-notes')).toBeNull()

  const selected = { connection: 'codex', provider: 'codex', protocol: 'codex-cli' as const,
    optionId: 'nova@high', modelId: 'nova', effort: 'high', rank: 3, billing: 'subscription' as const }
  await render(chat([{ ...first, manual: { agent: 'codex', model: 'nova@high' }, manualGrant: { selected } }]))
  const saved = host.querySelector('.followup-form .composer-notes')!
  expect([...saved.children].map(c => c.tagName)).toEqual(['P'])
  expect(saved.textContent).toContain('原选择')
})

const webUrl = 'https://docs.example/article'
const snapshot = { ...note, name:'网页快照-docs.example-1.md', mimeType:'text/markdown' }
const discussionChat = () => <AvailabilityContext.Provider value={{connections:[],rows:[],checked:true,error:'',update:vi.fn()}}>
  {chat([discussion])}
</AvailabilityContext.Provider>
const discussion = { ...first, mode:'consensus' as const, consensus:{opinions:[]} }
const noteAction = (label: string) => Array.from(host.querySelectorAll('button')).find(b => b.textContent === label)!
const fetchLabel = '抓取网页作为共享附件'
const ignoreLabel = '忽略链接，仍然发送'

it.each(['auto','manual'] as const)('普通 %s 消息里的链接不触发讨论提醒或抓取',async mode => {
  localStorage.setItem('baton.mode',mode)
  await render(home())
  await type(webUrl)
  expect(noteAction(fetchLabel)).toBeUndefined()
  await click(button(mode === 'manual' ? '发送' : '运行'))
  expect(api.fetchUrlSnapshots).not.toHaveBeenCalled()
  expect(api.run).toHaveBeenCalledTimes(1)
})
it('首页预览和移除网页快照；发送时补抓并附上当前附件',async () => {
  api.fetchUrlSnapshots.mockResolvedValue([{ok:true,url:webUrl,attachment:snapshot}])
  localStorage.setItem('baton.mode','consensus')
  await render(home())
  await type(webUrl)
  expect(host.textContent).toContain('讨论参与者无法联网')
  await click(noteAction(fetchLabel))
  expect(api.run).not.toHaveBeenCalled()
  expect(noteAction(fetchLabel)).toBeUndefined()
  expect(host.querySelector('[aria-label="待发送附件"]')?.textContent).toContain(snapshot.name)
  await click(button('移除 ' + snapshot.name))
  expect(noteAction(fetchLabel)).toBeDefined()
  await click(button('运行'))
  expect(api.fetchUrlSnapshots).toHaveBeenCalledTimes(2)
  expect(api.run).toHaveBeenCalledWith(expect.objectContaining({mode:'consensus',attachments:[snapshot]}))
})
it('追问成功预抓后按 Enter，随 followUp 发送同一附件，只抓一次',async () => {
  api.fetchUrlSnapshots.mockResolvedValue([{ok:true,url:webUrl,attachment:snapshot}])
  await render(discussionChat())
  await type(webUrl)
  await click(noteAction(fetchLabel))
  await press(input(),'Enter')
  expect(api.fetchUrlSnapshots).toHaveBeenCalledTimes(1)
  expect(api.followUp).toHaveBeenCalledWith(first.id,webUrl,[snapshot],undefined)
})
it.each(['首页','追问'])('%s 自动抓取部分失败时保留成功附件和草稿，明确忽略后才发',async view => {
  localStorage.setItem('baton.mode','consensus')
  const blocked = 'https://media.example/article'
  api.fetchUrlSnapshots.mockResolvedValue([{ok:true,url:webUrl,attachment:snapshot},
    {ok:false,url:blocked,reason:'script-rendered',message:'页面依赖脚本渲染。'}])
  await render(view === '首页' ? home() : discussionChat())
  const prompt = webUrl + '\n' + blocked
  await type(prompt)
  await click(button(view === '首页' ? '运行' : '发送'))
  expect(api.run).not.toHaveBeenCalled()
  expect(api.followUp).not.toHaveBeenCalled()
  expect(input().value).toBe(prompt)
  expect(host.textContent).toContain('请粘贴正文或附截图')
  expect(host.textContent).toContain(blocked)
  await click(noteAction(ignoreLabel))
  expect(api.fetchUrlSnapshots).toHaveBeenCalledTimes(1)
  if (view === '首页') expect(api.run).toHaveBeenCalledWith(expect.objectContaining({prompt,attachments:[snapshot]}))
  else expect(api.followUp).toHaveBeenCalledWith(first.id,prompt,[snapshot],undefined)
})
it.each(['首页','追问'])('%s 单链接直接发送截图及对应网址',async view => {
  localStorage.setItem('baton.mode','consensus')
  api.pickAttachments.mockResolvedValue([{name:'网页截图.png',mimeType:'image/png',data:png}])
  await render(view === '首页' ? home() : discussionChat())
  await type(webUrl)
  await click(button('添加附件'))
  expect(noteAction(fetchLabel)).toBeUndefined()
  await click(button(view === '首页' ? '运行' : '发送'))
  expect(api.fetchUrlSnapshots).not.toHaveBeenCalled()
  const attachments = [{name:'网页截图.png',mimeType:'image/png',data:png,sourceUrl:webUrl}]
  if (view === '首页') expect(api.run).toHaveBeenCalledWith(expect.objectContaining({attachments}))
  else expect(api.followUp).toHaveBeenCalledWith(first.id,webUrl,attachments,undefined)
})

it('删去网址后发送草稿时不带旧的截图关联',async () => {
  api.pickAttachments.mockResolvedValue([{name:'网页截图.png',mimeType:'image/png',data:png}])
  await render(discussionChat())
  await type(webUrl)
  await click(button('添加附件'))
  await type('讨论截图')
  await click(button('发送'))
  expect(api.followUp.mock.calls[0][2]?.[0]).not.toHaveProperty('sourceUrl')
  expect(api.fetchUrlSnapshots).not.toHaveBeenCalled()
})

it('有多个链接时可指定截图对应网页，其余链接仍须单独抓取',async () => {
  const other = 'https://other.example/docs'
  api.pickAttachments.mockResolvedValue([{name:'截图.png',mimeType:'image/png',data:png}])
  api.fetchUrlSnapshots.mockResolvedValue([{ok:true,url:other,attachment:snapshot}])
  await render(discussionChat())
  await type(webUrl + ' ' + other)
  await click(button('添加附件'))
  const source = host.querySelector<HTMLSelectElement>('[aria-label="截图对应的网址：截图.png"]')!
  await act(async () => {
    source.value = webUrl
    source.dispatchEvent(new Event('change',{bubbles:true}))
  })
  await click(button('发送'))
  expect(api.fetchUrlSnapshots).toHaveBeenCalledWith([other],1,png.length)
  expect(api.followUp.mock.calls[0][2]?.map(item => item.name)).toEqual(['截图.png',snapshot.name])
  expect(api.followUp.mock.calls[0][2]?.[0]).toMatchObject({sourceUrl:webUrl,data:png})
})

it('重新附上 Baton 已保存的 Markdown 快照时识别来源，直接随追问发送',async () => {
  const saved = { ...snapshot, data:new TextEncoder().encode('# 标题\n\n来源 URL：' + webUrl + '\n抓取时间（UTC）：2026-11-25T22:00:00Z\n\n网页正文') }
  api.pickAttachments.mockResolvedValue([saved])
  await render(discussionChat())
  await click(button('添加附件'))
  await type(webUrl)
  expect(noteAction(fetchLabel)).toBeUndefined()
  await click(button('发送'))
  expect(api.fetchUrlSnapshots).not.toHaveBeenCalled()
  expect(api.followUp).toHaveBeenCalledWith(first.id,webUrl,[saved],undefined)
})


// ---------- send drafts box ----------
const runningTurn: JobInfo = { ...first, id: 'run', createdAt: 2, status: 'running', parentId: first.id }
const draft = (id: string, prompt: string, createdAt: number, extra: Partial<JobInfo> = {}): JobInfo =>
  ({ ...first, id, prompt, title: prompt, createdAt, status: 'queued', parentId: first.id, ...extra })
const drafts = () => [draft('q1', '先补单元测试', 3), draft('q2', '再整理日志模块，顺便把旧的配置读取迁移到新格式，并补充说明文档', 4,
  { attachments: [{ id: '1', kind: 'file', name: '需求.txt', size: 3, mimeType: 'text/plain' }] }), draft('q3', '最后跑一遍全量测试', 5)]
const box = () => host.querySelector<HTMLElement>('section[aria-label="待发送草稿箱"]')

it('草稿箱：有排队消息时出现在输入框上方，默认展开，可收起为单行；没有排队时不显示', async () => {
  await render(chat([first]))
  expect(box()).toBeNull()
  await render(chat([first, runningTurn, ...drafts()]))
  const panel = box()!
  // Directly above the composer, inside the footer.
  expect(panel.nextElementSibling?.classList.contains('composer-core')).toBe(true)
  expect(panel.querySelector('.drafts-title')!.textContent).toBe('待发送草稿箱（3）')
  const items = [...panel.querySelectorAll<HTMLElement>('.draft')]
  expect(items.map(i => i.querySelector('.draft-n')!.textContent)).toEqual(['1', '2', '3'])
  expect(items[1].querySelector('.draft-text')!.getAttribute('title')).toContain('并补充说明文档')
  expect(items[1].querySelector('.draft-files')!.textContent).toBe('1')
  expect(items[0].querySelector('.draft-files')).toBeNull()
  for (const name of ['立即发送第 1 条', '编辑第 1 条', '删除第 1 条']) {
    expect(button(name), name).not.toBeNull()
    expect(button(name).title, name).not.toBe('')
  }
  const toggle = panel.querySelector<HTMLButtonElement>('.drafts-toggle')!
  expect(toggle.getAttribute('aria-expanded')).toBe('true')
  await click(toggle)
  expect(toggle.getAttribute('aria-expanded')).toBe('false')
  expect(panel.querySelector('.draft')).toBeNull()
  expect(panel.querySelector('.drafts-peek')!.textContent).toBe('先补单元测试')
  // The status strip keeps its running line and the Esc hint.
  expect(host.querySelector('.status-strip')!.textContent).toContain('还有 3 条排队')
  expect(host.querySelector('.status-strip .strip-hint')).not.toBeNull()
})

it('草稿箱：立即发送、行内编辑保存、删除分别调用队列接口，编辑可用 Esc 取消', async () => {
  await render(chat([first, runningTurn, ...drafts()]))
  expect(button('立即发送第 2 条').title).toContain('停止正在运行的回合')
  await click(button('立即发送第 2 条'))
  expect(api.sendQueuedNow).toHaveBeenCalledExactlyOnceWith('q2')
  await click(button('编辑第 1 条'))
  const editor = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="编辑第 1 条"]')!
  expect(document.activeElement).toBe(editor)
  expect(editor.value).toBe('先补单元测试')
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(editor, '先补集成测试')
    editor.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await press(editor, 'Enter', { ctrlKey: true })
  expect(api.updateQueuedJob).toHaveBeenCalledExactlyOnceWith('q1', '先补集成测试')
  expect(host.querySelector('textarea[aria-label="编辑第 1 条"]')).toBeNull()
  // Esc leaves the edit without saving and without stopping the running reply.
  await click(button('编辑第 3 条'))
  await press(host.querySelector('textarea[aria-label="编辑第 3 条"]')!, 'Escape')
  expect(host.querySelector('textarea[aria-label="编辑第 3 条"]')).toBeNull()
  expect(api.updateQueuedJob).toHaveBeenCalledOnce()
  expect(api.cancel).not.toHaveBeenCalled()
  await click(button('删除第 3 条'))
  expect(api.cancel).toHaveBeenCalledExactlyOnceWith('q3')
  // A rejected call shows its reason in the box.
  api.sendQueuedNow.mockRejectedValueOnce(Error('只能立即发送排队中的消息'))
  await click(button('立即发送第 1 条'))
  expect(box()!.querySelector('[role=alert]')!.textContent).toContain('只能立即发送排队中的消息')
})

it('草稿箱：上移、下移、Alt+方向键和拖拽都按新顺序调用 reorderQueuedJobs', async () => {
  await render(chat([first, runningTurn, ...drafts()]))
  expect(button('上移第 1 条').disabled).toBe(true)
  expect(button('下移第 3 条').disabled).toBe(true)
  await click(button('下移第 1 条'))
  expect(api.reorderQueuedJobs).toHaveBeenLastCalledWith('first', ['q2', 'q1', 'q3'])
  await click(button('上移第 3 条'))
  expect(api.reorderQueuedJobs).toHaveBeenLastCalledWith('first', ['q1', 'q3', 'q2'])
  const rows = () => [...host.querySelectorAll<HTMLElement>('.draft')]
  await press(rows()[1], 'ArrowUp', { altKey: true })
  expect(api.reorderQueuedJobs).toHaveBeenLastCalledWith('first', ['q2', 'q1', 'q3'])
  // Without Alt the arrow keys do nothing here.
  await press(rows()[1], 'ArrowDown')
  expect(api.reorderQueuedJobs).toHaveBeenCalledTimes(3)
  // Drag the third draft onto the first.
  const data = new Map<string, string>()
  const transfer = { setData: (k: string, v: string) => data.set(k, v), getData: (k: string) => data.get(k) ?? '', effectAllowed: '', dropEffect: '' }
  const dragEvent = (type: string) => {
    const e = new Event(type, { bubbles: true, cancelable: true })
    Object.defineProperty(e, 'dataTransfer', { value: transfer })
    return e
  }
  await act(async () => { rows()[2].dispatchEvent(dragEvent('dragstart')) })
  expect(rows()[2].classList.contains('dragging')).toBe(true)
  await act(async () => { rows()[0].dispatchEvent(dragEvent('dragover')) })
  expect(rows()[0].classList.contains('drop-target')).toBe(true)
  await act(async () => { rows()[0].dispatchEvent(dragEvent('drop')) })
  expect(api.reorderQueuedJobs).toHaveBeenLastCalledWith('first', ['q3', 'q1', 'q2'])
  expect(host.querySelector('.draft.dragging, .draft.drop-target')).toBeNull()
})

it('草稿箱：自动/手动开关调用 setQueueMode，清空全部需要二次确认后逐条取消', async () => {
  await render(chat([first, runningTurn, ...drafts()]))
  const radio = (name: string) => [...host.querySelectorAll<HTMLButtonElement>('[role=radiogroup][aria-label="排队发送方式"] [role=radio]')]
    .find(b => b.textContent === name)!
  expect(radio('自动').getAttribute('aria-checked')).toBe('true')
  expect(radio('手动').title).toContain('不会自动发送')
  expect(box()!.querySelector('.drafts-hint')!.textContent).toContain('依次发送')
  await click(radio('手动'))
  expect(api.setQueueMode).toHaveBeenCalledExactlyOnceWith('first', 'manual')
  // Choosing the mode already in force does nothing.
  await click(radio('自动'))
  expect(api.setQueueMode).toHaveBeenCalledOnce()
  await click(host.querySelector<HTMLElement>('.drafts-clear')!)
  expect(api.cancel).not.toHaveBeenCalled()
  const confirm = host.querySelector<HTMLElement>('[role=group][aria-label="确认清空"]')!
  expect(confirm.textContent).toContain('清空全部 3 条？')
  await click([...confirm.querySelectorAll<HTMLElement>('button')].find(b => b.textContent === '取消')!)
  expect(host.querySelector('[aria-label="确认清空"]')).toBeNull()
  await click(host.querySelector<HTMLElement>('.drafts-clear')!)
  await click([...host.querySelectorAll<HTMLElement>('button')].find(b => b.textContent === '确认清空')!)
  // Newest first, and only the drafts: the running reply keeps going.
  expect(api.cancel.mock.calls).toEqual([['q3'], ['q2'], ['q1']])
})

it('手动模式暂存草稿时没有正在运行的回复：不显示停止按钮，Esc 不清空草稿，新消息加入草稿箱', async () => {
  const held = { ...first, conversationQueueMode: 'manual' as const }
  await render(chat([held, ...drafts()]))
  const strip = host.querySelector('.status-strip')!
  expect(strip.textContent).toContain('3 条消息暂存在草稿箱')
  expect(strip.querySelector('.strip-hint')).toBeNull()
  expect(host.querySelector('.send-turn.stop')).toBeNull()
  expect(host.querySelector<HTMLElement>('[role=radio][aria-checked=true]')!.textContent).toBe('手动')
  expect(button('立即发送第 1 条').title).toBe('立即发送这一条')
  await press(input(), 'Escape')
  expect(api.cancel).not.toHaveBeenCalled()
  expect(button('发送').title).toContain('加入草稿箱')
  await type('再加一条')
  await click(button('发送'))
  expect(api.followUp).toHaveBeenCalledOnce()
  // While a reply runs in manual mode, the strip says the rest wait instead of counting down a queue.
  await render(chat([held, runningTurn, ...drafts()]))
  expect(host.querySelector('.status-strip')!.textContent).toContain('3 条暂存，不会自动发送')
  expect(host.querySelector('.send-turn.stop')).not.toBeNull()
})

it('推理强度浮层顶栏同排展示标题与档位胶囊，滑块进度、等宽分段按钮与键盘操作保持同步', async () => {
  const catalog: Models = {
    agy: [
      { id: 'neon-low', label: 'Gemini 4 Neon (Low)', connectionName: 'Antigravity', reasoning: { model: 'gemini-4-neon', effort: 'low', effortInId: true }, tier: 'mid', protocol: 'antigravity-cli' },
      { id: 'neon-medium', label: 'Gemini 4 Neon (Medium)', connectionName: 'Antigravity', reasoning: { model: 'gemini-4-neon', effort: 'medium', effortInId: true }, tier: 'mid', protocol: 'antigravity-cli' },
      { id: 'neon-xhigh', label: 'Gemini 4 Neon (XHigh)', connectionName: 'Antigravity', reasoning: { model: 'gemini-4-neon', effort: 'xhigh', effortInId: true }, tier: 'strong', protocol: 'antigravity-cli', familyDefault: true }
    ]
  }
  localStorage.setItem('baton.mode', 'manual')
  await render(cloneElement(home(), { models: catalog }))
  await click(effortTrigger())

  const pop = host.querySelector('.reasoning-effort-pop')!
  expect(pop.querySelector('.reasoning-effort-top strong')?.textContent).toBe('推理强度')
  expect(pop.querySelector('.reasoning-effort-top .reasoning-effort-value')?.textContent).toBe('极高 (xhigh)')
  expect(pop.querySelector('.reasoning-effort-model')?.textContent).toBe('Antigravity · Gemini 4 Neon')
  expect(pop.querySelector('.reasoning-effort-foot')?.textContent).toBe('从下一条消息起生效，不改连接默认档位。')

  const slider = effortSlider()
  const steps = pop.querySelector<HTMLElement>('.reasoning-effort-steps')!
  const stepButtons = [...steps.querySelectorAll<HTMLButtonElement>('button')]
  expect(steps.style.getPropertyValue('--effort-cols')).toBe('3')
  expect(slider.style.getPropertyValue('--effort-progress')).toBe('100%')
  expect(stepButtons.map(b => b.getAttribute('aria-pressed'))).toEqual(['false', 'false', 'true'])

  // Clicking middle step updates pill, slider progress (50%), and pressed state
  await click(stepButtons[1])
  expect(pop.querySelector('.reasoning-effort-value')?.textContent).toBe('中 (medium)')
  expect(slider.style.getPropertyValue('--effort-progress')).toBe('50%')
  expect(stepButtons.map(b => b.getAttribute('aria-pressed'))).toEqual(['false', 'true', 'false'])

  // Keyboard Home jumps to first step (0%)
  await press(slider, 'Home')
  expect(pop.querySelector('.reasoning-effort-value')?.textContent).toBe('低 (low)')
  expect(slider.style.getPropertyValue('--effort-progress')).toBe('0%')
  expect(stepButtons.map(b => b.getAttribute('aria-pressed'))).toEqual(['true', 'false', 'false'])
})
