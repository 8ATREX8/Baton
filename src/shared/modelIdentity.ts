import type { BillingKind, ConnectionProtocol, DiscoveredModel, ModelConnection, ModelOption, ModelRef, TokenPrices } from './types'
import { billingKind, modelPrices, priceFields } from './billing'
import { modelRank } from './dispatchPresets'

/** optionId is the selectable catalog key. Ordinary API efforts use the base modelId on the wire. */
export interface SavedModelIdentity {
  connection: string
  provider: string
  protocol?: ConnectionProtocol
  optionId: string
  modelId: string
  effort?: string
  effortInId?: true
}

export interface ManualGrant {
  connectionRevision?: string // Frozen for dispatch captains, independent of their display name.
  selected: SavedModelIdentity & ModelTerms
  alternatives?: (SavedModelIdentity & ModelTerms)[]
}

export interface ModelTerms {
  rank: number
  billing: BillingKind
  prices?: TokenPrices
}

export function modelTerms(option:ModelOption, connection?:ModelConnection):ModelTerms {
  return {rank:modelRank(option),billing:billingKind(connection ?? (option.protocol ? {protocol:option.protocol} : undefined)),
    prices:modelPrices(connection, option)}
}

export function withinBillingLimit(old:ModelTerms, next:ModelTerms) {
  return old.billing === next.billing && priceFields.every(key=>old.prices?.[key] === undefined ?
    next.prices?.[key] === undefined : next.prices?.[key] !== undefined && next.prices[key]! <= old.prices[key]!)
}

export function identifyModel(ref: ModelRef, model: DiscoveredModel, provider: string, protocol?: ConnectionProtocol): SavedModelIdentity {
  const reasoning = model.reasoning
  return {connection:ref.agent, provider, protocol, optionId:ref.model, modelId:reasoning?.model ?? model.id,
    ...(reasoning && {effort:reasoning.effort, effortInId:reasoning.effortInId})}
}

function generated(identity: SavedModelIdentity) {
  return identity.effort !== undefined && !identity.effortInId &&
    identity.optionId.replace(/@+$/, '') === identity.modelId + '@' + identity.effort
}

export function matchesModelIdentity(a: SavedModelIdentity, b: SavedModelIdentity): boolean {
  return a.connection === b.connection && a.provider === b.provider && a.protocol === b.protocol &&
    a.modelId === b.modelId && a.effort === b.effort && a.effortInId === b.effortInId &&
    (a.optionId === b.optionId || (generated(a) && generated(b)))
}
