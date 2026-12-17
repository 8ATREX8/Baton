import type { SavedModelIdentity } from './modelIdentity'
import type { BillingKind, ModelRef, TokenPrices } from './types'

export interface RoleModel {
  connectionRevision?: string
  identity: SavedModelIdentity
  rank: number
  billing: BillingKind
  prices?: TokenPrices
}

export interface RoleAuthorization {
  policy: 'current-pool' | 'fixed'
  models: RoleModel[]
}

export interface RoleReselection {
  role: 'executor' | 'reviewer'
  seat: number
  original: ModelRef
  target: RoleModel
  revision?: string
  label?: string
  group?: string
  description: string
}
