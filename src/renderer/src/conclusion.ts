import { msg } from '../../shared/locale'
import type { JobInfo } from '../../shared/types'

/** The message 按结论执行 starts from: the question, the discussion's decision and its next steps. */
export function conclusionPrompt(job: Pick<JobInfo, 'prompt' | 'consensus'>): string {
  const s = job.consensus?.synthesis
  return s ? [job.prompt, msg('讨论结论\n') + s.decision, msg('下一步\n') + s.nextSteps.join('\n')].join('\n\n') : ''
}
