import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import type { ConsensusInfo, JobInfo } from '../../shared/types'
import { AvailabilityProvider } from './AvailabilityBar'
import ConsensusView from './ConsensusView'

const partial: ConsensusInfo = {
  opinions: [
    { streamId: 'a', ref: { agent: 'codex', model: 'astra' }, status: 'done' },
    { streamId: 'b', ref: { agent: 'claude', model: 'opus' }, status: 'error', error: 'OAuth session expired' },
    { streamId: 'c', ref: { agent: 'codex', model: 'sol' }, status: 'done' }
  ],
  synthesis: { decision: '原有结论', agreement: '', dissent: '', nextSteps: [] }
}
function render(consensus: ConsensusInfo, status: JobInfo['status']) {
  const job: JobInfo = { id: 'discussion', prompt: '问题', title: '问题', repoPath: 'repo', baseBranch: 'main', branch: '',
    worktreePath: '', subtasks: [], mode: 'consensus', createdAt: 1, status, consensus }
  return renderToStaticMarkup(<AvailabilityProvider connections={[]}>
    <ConsensusView job={job} models={null} conversationBusy={false} onExecute={() => {}} onRetry={() => {}}/>
  </AvailabilityProvider>)
}

it('counts successful and failed participants separately in an older saved discussion', () => {
  const html = render(partial, 'answered')
  expect(html).toContain('2 个已答、1 个失败')
  expect(html).toContain('原有结论')
  expect(html).not.toContain('重新发起讨论')
})

it('identifies a previous synthesis and offers only synthesis after the new answer arrives', () => {
  const opinions = partial.opinions.map(o => ({ ...o, status: 'done' as const, error: undefined }))
  const html = render({ ...partial, opinions, needsSynthesis: true }, 'failed')
  expect(html).toContain('3 个已答')
  expect(html).toContain('上次汇总')
  expect(html).toContain('原有结论')
  expect(html).toContain('仅重新汇总')
  expect(html).not.toContain('按结论执行')
  expect(html).not.toContain('重新发起讨论')
})
