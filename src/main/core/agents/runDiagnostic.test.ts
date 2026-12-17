import { expect, it } from 'vitest'
import { ModelError } from './failure'
import { LOCAL_DEADLINE, deadlineSummary, observeRun, stoppedRun } from './runDiagnostic'

it('distinguishes an actual local deadline from ordinary cancellation without reporting the reason body', async () => {
  const deadline = AbortSignal.timeout(0)
  await new Promise<void>(resolve => { setTimeout(resolve,5) })
  expect(stoppedRun(deadline)).toEqual({kind:'deadline',message:LOCAL_DEADLINE})
  expect(stoppedRun(AbortSignal.any([AbortSignal.abort(),deadline]))).toEqual({kind:'cancelled',message:'已取消'})
  expect(stoppedRun(AbortSignal.abort(new Error('user-private-reason')))).toEqual({kind:'cancelled',message:'已取消'})
  expect(stoppedRun(AbortSignal.abort(new ModelError('quota','连接不可用')))).toEqual({kind:'quota',message:'连接不可用'})
  expect(stoppedRun(new AbortController().signal)).toBeUndefined()
})

it('uses first timestamps, excludes thinking and raw content, and attributes the local deadline to the right scope', () => {
  let now = 10
  const trace = observeRun('http', () => 42, () => now)
  trace.mark('launchMs')
  now += 4
  trace.status(200)
  trace.preview({type:'thinking',text:'private-thinking'})
  trace.preview({type:'replace',text:''})
  now += 6
  trace.text('private-assistant-message')
  trace.text('also-private')
  now += 2
  trace.mark('closeMs')
  const reason = {kind:'deadline',message:LOCAL_DEADLINE} as const
  const summary = trace.finish(false,reason,{localRequestDeadline:true})
  expect(summary).toEqual({transport:'http',outcome:'local-deadline',startedAt:42,elapsedMs:12,launchMs:0,
    firstEventMs:4,firstTextMs:10,closeMs:12,httpStatus:200,deadlineScope:'http-request'})
  expect(deadlineSummary(reason,summary)).toContain('已收到正文，结果未完成')
})
