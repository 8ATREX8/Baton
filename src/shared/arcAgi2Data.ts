// Preview-only evidence. Automatic routing continues to use Octathlon.
export const ARC_AGI_2_SOURCE = {
  name: 'ARC Prize · ARC-AGI-2 (Semi-Private)',
  url: 'https://arcprize.org/leaderboard',
  dataUrl: 'https://arcprize.org/media/data/leaderboard/v2.json',
  datasetId: 'v2_Semi_Private'
} as const

export interface ArcAgi2Row {
  id: string
  model: string
  label: string
  provider: string
  providerLabel: string
  modelType: 'Base LLM' | 'CoT'
  modelGroup: string | null
  // null means unreported; token budgets are retained as e.g. thinking-16k.
  effort: string | null
  score: number | null // percent, 0–100
  costPerTaskUsd: number | null // USD per task, never a suite total
  resultsUrl: string | null
}

export interface ArcAgi2Error {
  code: 'network' | 'http' | 'timeout' | 'parse' | 'cache'
  message: string
}

export interface ArcAgi2Snapshot {
  source: typeof ARC_AGI_2_SOURCE
  updatedAt: string | null // upstream generatedAt
  fetchedAt: string | null // last successful download
  fromCache: boolean
  status: 'ready' | 'stale' | 'error'
  rows: ArcAgi2Row[]
  error?: ArcAgi2Error
  versions?: Record<string, Record<string, string>> // resolved native CLI aliases
}

export function arcAgi2Identity(id: string, modelType: ArcAgi2Row['modelType']) {
  const normalized = id.trim().replace(/[\s_]+/g, '-')
  const effort = /-(none|minimal|low|medium|high|xhigh|max|ultra|default)$/i.exec(normalized)
  const budget = /-thinking-([\d]+k?)$/i.exec(normalized)
  const model = normalized.slice(0, effort?.index ?? budget?.index ?? normalized.length).replace(/-thinking$/i, '')
  return { model, effort: effort?.[1].toLowerCase() ?? (budget ? 'thinking-' + budget[1].toLowerCase() :
    modelType === 'Base LLM' ? 'none' : null) }
}
