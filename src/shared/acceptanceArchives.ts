import history from './verifiedCandidates.json'
import type { OutcomeRecord, OutcomeStatus } from './acceptance'

function isOutcomeStatus(status:string): status is OutcomeStatus {
  return ['passed','rejected','unverified','host-pending','interrupted'].includes(status)
}

/** Historical evidence may block its exact commit, but cannot grant merge authority. */
export function archivedOutcomes(revision:string): OutcomeRecord[] {
  const reports: { revision: string; rows: Omit<OutcomeRecord, 'revision'>[] }[] = history
  const record = reports.find(report => report.revision === revision)
  return record?.rows.map(row => ({...row,revision,status:isOutcomeStatus(row.status) ? row.status : 'unverified'})) ?? []
}
