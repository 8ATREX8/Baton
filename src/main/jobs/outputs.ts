import type { JobInfo, ModelRef } from '../../shared/types'
import { harvestOutputs, OUTPUT_LIMITS } from '../artifacts'
import { errMsg, type JobContext } from './context'

/**
 * Moves the files a chat model delivered in `<worktree>/.baton-outputs/` into the turn's saved outputs,
 * within what is left of the turn's quota. Returns how many were saved. A failure is reported, never thrown:
 * the answer itself still counts.
 */
export async function collectOutputs(ctx: JobContext, job: JobInfo, worktree: string, producer: ModelRef, stream = job.id) {
  const saved = job.outputs ?? []
  const used = saved.reduce((sum, o) => sum + o.size, 0)
  try {
    const { files, skipped } = await harvestOutputs(worktree, {
      count: Math.max(0, OUTPUT_LIMITS.count - saved.length), fileBytes: OUTPUT_LIMITS.fileBytes, totalBytes: Math.max(0, OUTPUT_LIMITS.totalBytes - used)
    })
    for (const note of skipped) ctx.store.push(stream, { kind: 'phase', text: '未保存的生成文件 · ' + note })
    if (!files.length) return 0
    const outputs = ctx.store.artifacts.save(job, files.map(f => ({ ...f, producer })))
    job.outputs = [...saved, ...outputs]
    ctx.store.save(job)
    ctx.store.push(stream, { kind: 'phase', text: '已保存 ' + outputs.length + ' 个生成文件：' + outputs.map(o => o.name).join('、') })
    return outputs.length
  } catch (error) {
    ctx.store.push(stream, { kind: 'phase', text: '保存生成文件失败 · ' + errMsg(error) })
    return 0
  }
}
