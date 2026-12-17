import type { BillingKind, ModelConnection, ModelRef, Settings, Strategy } from './types'
import { billingKind } from './billing'
import { groupConnectionModels, modelReasoning } from './modelReasoning'

export interface SoulTeamRequest extends Pick<Settings, 'captainRef' | 'dispatchSoul' | 'settingsRevision'>,
  Pick<Strategy, 'allowedProvider' | 'allowedConnection'> {
  constraints: string
  allowWebSearch: boolean
  overwriteNotes: boolean
  connectionSnapshot: ModelConnection[]
}

export interface TeamFamily {
  agent: string
  family: string
  name: string
  provider: string
  billing: BillingKind
  options: { id: string; label: string; level: string; effort?: string; note?: string }[]
}

export interface TeamRow extends TeamFamily {
  selected: boolean
  captain: boolean
  reason: string
}

export interface SoulTeamPreview extends SoulTeamPlan { proposalId: string }
export type SoulTeamApply = SoulTeamRequest & SoulTeamChanges & { proposalId: string }

// Keep request identity separate from the captain the worker ultimately selects.
export function teamDraftKey(request:SoulTeamRequest) {
  return JSON.stringify([request.settingsRevision,request.captainRef?.agent,request.captainRef?.model,
    request.dispatchSoul,request.allowedConnection,request.allowedProvider,request.constraints,
    request.allowWebSearch,request.overwriteNotes])
}

export interface SoulTeamPlan {
  skippedCaptains?: string[]
  captain: ModelRef
  rows: TeamRow[]
  references: { family: string; title: string; snippet: string; url: string }[]
}

export interface SoulTeamChanges {
  connectionSnapshot: ModelConnection[]
  captain: ModelRef
  allowedProvider?: string
  allowedConnection?: string
  rows: {
    agent: string
    family: string
    selected: boolean
    confirmedBilling?: boolean
    options: { id: string; note?: string }[]
  }[]
}

export const needsConfirmation = (billing: BillingKind) => billing !== 'subscription' && billing !== 'local'

export function teamCatalog(connections: ModelConnection[], bounds: Pick<SoulTeamRequest,'allowedConnection'|'allowedProvider'>): TeamFamily[] {
  return connections.flatMap(connection => {
    if ((bounds.allowedConnection && bounds.allowedConnection !== connection.id) ||
        (bounds.allowedProvider && bounds.allowedProvider !== connection.provider)) return []
    return groupConnectionModels(connection,true).flatMap(group => {
      const options = group.options.filter(option => !option.unlisted).map(option => ({
        id:option.id, label:option.label, level:option.level, note:option.note,
        effort:modelReasoning(option,connection.protocol)?.effort
      }))
      return options.length ? [{ agent:connection.id, family:group.id, name:connection.name,
        provider:connection.provider, billing:billingKind(connection), options }] : []
    })
  })
}

export function containsCaptain(row: TeamFamily, captain: ModelRef) {
  return row.agent === captain.agent && row.options.some(option => option.id === captain.model)
}
