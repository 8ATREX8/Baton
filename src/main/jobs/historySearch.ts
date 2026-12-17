import type { JobInfo } from '../../shared/types'

type SearchableTurn = Pick<JobInfo, 'id' | 'conversationId' | 'deletedAt' | 'archivedAt' | 'title' | 'prompt' | 'answer'>

/** Searches full local turns but returns IDs only, never sending reply bodies to the history sidebar. */
export function searchHistory(turns: ReadonlyMap<string, SearchableTurn>, query: string): string[] {
  const needle = query.trim().toLowerCase()
  if (!needle) return []
  const matches: string[] = []
  for (const turn of turns.values()) {
    const root = turns.get(turn.conversationId ?? turn.id)
    if (turn.deletedAt !== undefined || root?.deletedAt !== undefined || root?.archivedAt !== undefined) continue
    if (turn.title.toLowerCase().includes(needle) || turn.prompt.toLowerCase().includes(needle) ||
      turn.answer?.toLowerCase().includes(needle)) matches.push(turn.id)
  }
  return matches
}
