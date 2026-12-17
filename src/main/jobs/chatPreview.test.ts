import { afterEach, expect, it, vi } from 'vitest'
import type { JobInfo } from '../../shared/types'
import { ChatPreviews } from './chatPreview'

afterEach(() => vi.useRealTimers())
it('hides the write-chat answer marker while it arrives in pieces',async () => {
  const job = {id:'turn',manualChat:true} as JobInfo
  const streams = new ChatPreviews(() => {})
  await streams.run(job,'task',async preview => {
    preview!({type:'append',text:'BATON_'})
    expect(streams.get('task')?.body).toBe('')
    preview!({type:'append',text:'ANSWER\r\n完成'})
    expect(streams.get('task')?.body).toBe('完成')
    preview!({type:'replace',text:'有文件改动'})
    expect(streams.get('task')?.body).toBe('有文件改动')
  })
})
it('coalesces live updates, resets a tool preamble and retains only one thinking block, even on interruption',async () => {
  vi.useFakeTimers()
  const notify = vi.fn(), streams = new ChatPreviews(notify), job = {manualChat:true} as JobInfo
  await expect(streams.run(job,'turn',async preview => {
    preview!({type:'thinking',text:'依据'})
    await vi.advanceTimersByTimeAsync(1040)
    preview!({type:'append',text:'先去读取'})
    preview!({type:'replace',text:''})
    preview!({type:'append',text:'半段'})
    expect(job.answer).toBeUndefined()
    await vi.advanceTimersByTimeAsync(40)
    expect(notify).toHaveBeenCalledTimes(2)
    expect(streams.get('turn')).toEqual({body:'半段',thinking:{text:'依据',elapsedMs:1040}})
    expect(notify.mock.calls[1][0]).toMatchObject({taskId:'turn',event:{kind:'chat_preview',preview:{body:'半段'}}})
    throw Error('interrupted')
  })).rejects.toThrow('interrupted')
  expect(streams.get('turn')).toBeUndefined()
  expect(job).toEqual({manualChat:true,chatThinking:{text:'依据',elapsedMs:1040}})
})
