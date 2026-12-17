import { useCallback, useEffect, useState } from 'react'
import type { HistoryRow } from '../../../shared/jobSync'
import { loadDismissedNeeds, pruneResumedDismissals, saveDismissedNeeds, type DismissedNeeds } from '../historyGroups'

/** Persists sidebar attention dismissals per conversation so unwanted merge/failure items stop pinning to the top. */
export function useDismissedNeeds(conversations?: readonly HistoryRow[][]) {
  const [dismissed, setDismissed] = useState<DismissedNeeds>(loadDismissedNeeds)

  useEffect(() => {
    if (!conversations?.length) return
    setDismissed(prev => {
      const next = pruneResumedDismissals(prev, conversations)
      if (next === prev) return prev
      saveDismissedNeeds(next)
      return next
    })
  }, [conversations])

  const dismiss = useCallback((id: string, tokens: readonly string[]) => {
    if (!tokens.length) return
    setDismissed(prev => {
      const next = { ...prev, [id]: [...tokens] }
      saveDismissedNeeds(next)
      return next
    })
  }, [])

  const restore = useCallback((id: string) => {
    setDismissed(prev => {
      if (!(id in prev)) return prev
      const next = { ...prev }
      delete next[id]
      saveDismissedNeeds(next)
      return next
    })
  }, [])

  return { dismissed, dismiss, restore }
}
