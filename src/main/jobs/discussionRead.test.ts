import { resolve, join } from 'node:path'
import { beforeEach, expect, it, vi } from 'vitest'
import { ApprovalBroker } from '../core/approvalBroker'
import { runStructured, type StructuredRunOptions } from '../core/agents'
import { discussionSnapshotText } from '../core/workbench'
import { runDiscussionReader } from './discussionRead'

vi.mock('../core/agents',()=>({runStructured:vi.fn()}))
vi.mock('../core/workbench',()=>({discussionSnapshotText:vi.fn()}))
const cwd = resolve('fixture','discussion')
const opts: StructuredRunOptions = {agent:'agy',model:'reader',cwd,prompt:'question',schema:{},permissionMode:'plan',
  signal:new AbortController().signal,onEvent:vi.fn()}
const denied = (paths:string[]) => ({ok:false,error:'read request',failure:{kind:'permission' as const,message:'read request',readPaths:paths}})
beforeEach(()=>vi.resetAllMocks())

it('never offers external paths, parent traversal or Git metadata for approval',async()=>{
  const broker = new ApprovalBroker()
  const request = vi.spyOn(broker,'request')
  vi.mocked(runStructured).mockResolvedValue(denied([join(cwd,'..','elsewhere.txt'),'../private','.git/config','C:relative.txt']))
  const result = await runDiscussionReader(opts,'job','participant','abc',broker)
  expect(result.ok).toBe(false)
  expect(request).not.toHaveBeenCalled()
  expect(discussionSnapshotText).not.toHaveBeenCalled()
})

it('keeps each grant with its own participant and never reopens a consumed request for a repeated refusal',async()=>{
  const broker = new ApprovalBroker()
  vi.mocked(runStructured).mockResolvedValue(denied(['README.md']))
  vi.mocked(discussionSnapshotText).mockResolvedValue({text:'authorized contents',truncated:false})
  const a = runDiscussionReader(opts,'job','a','abc',broker)
  const b = runDiscussionReader({...opts,model:'another'},'job','b','abc',broker)
  await vi.waitFor(()=>expect(broker.list()).toHaveLength(2))
  expect(discussionSnapshotText).not.toHaveBeenCalled()
  const [first,second] = broker.list()
  broker.resolve(first.id,'allow_once')
  broker.resolve(second.id,'deny')
  expect((await a).error).toContain('没有可追加授权')
  expect((await b).error).toContain('拒绝')
  expect(discussionSnapshotText).toHaveBeenCalledTimes(1)
  const calls = vi.mocked(runStructured).mock.calls.map(([c])=>[c.model,c.prompt.includes('authorized contents')])
  expect(calls).toEqual([['reader',false],['another',false],['reader',true]])
  expect(()=>broker.resolve(first.id,'allow_once')).toThrow()
})
