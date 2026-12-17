import { expect, it } from 'vitest'
import type { Attempt } from '../../shared/types'
import { diagnosisCheckpoint } from './diagnostics'

it('requires successive actual quality failures, or a quality failure before the automatic final repair', () => {
  const failed: Attempt = {n:1,ref:{agent:'codex',model:'sol'},startedAt:1,result:'failed',cause:'quality'}
  const skipped: Attempt = {...failed,result:'skipped',cause:'quota'}
  const again = {...failed,n:3}
  expect(diagnosisCheckpoint([failed],'retry')).toBeUndefined()
  expect(diagnosisCheckpoint([failed],'self-repair')).toBe(failed)
  expect(diagnosisCheckpoint([failed,skipped,again],'retry')).toBe(again)
  expect(diagnosisCheckpoint([failed,again],'stop')).toBe(again)
  expect(diagnosisCheckpoint([{...failed,expertDiagnosis:{startedAt:1}},again],'stop')).toBeUndefined()
  expect(diagnosisCheckpoint([failed,again,skipped],'stop')).toBeUndefined()
  for (const cause of ['quota','environment','permission','merge-conflict'] as const) {
    expect(diagnosisCheckpoint([failed,{...failed,cause},again],'retry')).toBeUndefined()
    expect(diagnosisCheckpoint([{...failed,cause}],'self-repair')).toBeUndefined()
  }
  expect(diagnosisCheckpoint([failed,{...again,fallbackDraftSha:'draft'}],'self-repair')).toBeUndefined()
})
