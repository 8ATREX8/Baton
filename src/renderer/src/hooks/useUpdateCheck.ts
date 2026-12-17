import { useCallback, useEffect, useRef, useState } from 'react'
import type { BatonApi, UpdateCheckState } from '../../../shared/types'
import { cleanError } from '../ui'

export type UpdateCheckApi = Partial<Pick<
  BatonApi,
  'getUpdateState' | 'checkForUpdates' | 'setUpdateCheckEnabled' | 'dismissUpdateVersion' | 'openUpdateRelease' | 'onUpdateState'
>>

export interface UpdateCheckController {
  state: UpdateCheckState | null
  available: boolean
  busy: boolean
  error: string
  checkNow: () => Promise<UpdateCheckState | null>
  setEnabled: (enabled: boolean) => Promise<UpdateCheckState | null>
  dismissVersion: (version: string | null) => Promise<UpdateCheckState | null>
  openRelease: () => Promise<void>
}

function defaultApi(): UpdateCheckApi | undefined {
  return typeof window !== 'undefined' ? window.baton : undefined
}

export function useUpdateCheck(api: UpdateCheckApi | undefined = defaultApi()): UpdateCheckController {
  const [state, setState] = useState<UpdateCheckState | null>(null)
  const [pendingCount, setPendingCount] = useState(0)
  const [actionError, setActionError] = useState('')
  const liveRef = useRef(true)
  const stateRef = useRef<UpdateCheckState | null>(null)
  const checkingRef = useRef(false)
  stateRef.current = state

  const available = typeof api?.getUpdateState === 'function'

  useEffect(() => {
    let live = true
    let receivedPush = false
    liveRef.current = true
    setActionError('')
    const off = api?.onUpdateState?.(next => {
      receivedPush = true
      if (!live) return
      stateRef.current = next
      setState(next)
    })
    const initial = api?.getUpdateState?.()
    if (initial) {
      void initial.then(next => {
        if (!live || receivedPush) return
        stateRef.current = next
        setState(next)
      }, err => {
        if (live) setActionError(cleanError(err))
      })
    }
    return () => {
      live = false
      liveRef.current = false
      off?.()
    }
  }, [api])

  const runAction = useCallback(async <T,>(fn: () => Promise<T>, onValue?: (value: T) => void): Promise<T | null> => {
    if (liveRef.current) {
      setActionError('')
      setPendingCount(count => count + 1)
    }
    try {
      const value = await fn()
      if (liveRef.current) onValue?.(value)
      return value
    } catch (err) {
      if (liveRef.current) setActionError(cleanError(err))
      return null
    } finally {
      if (liveRef.current) setPendingCount(count => Math.max(0, count - 1))
    }
  }, [])

  const applyState = useCallback((next: UpdateCheckState) => {
    stateRef.current = next
    setState(next)
  }, [])

  const checkNow = useCallback(async (): Promise<UpdateCheckState | null> => {
    const current = stateRef.current
    if (current?.envDisabled || current?.enabled === false) return current
    if (checkingRef.current || current?.status === 'checking') return current
    const fn = api?.checkForUpdates
    if (!fn) return null
    checkingRef.current = true
    try {
      return await runAction(() => fn(), applyState)
    } finally {
      checkingRef.current = false
    }
  }, [api, applyState, runAction])

  const setEnabled = useCallback(async (enabled: boolean): Promise<UpdateCheckState | null> => {
    const current = stateRef.current
    if (current?.envDisabled) return current
    const fn = api?.setUpdateCheckEnabled
    if (!fn) return null
    return runAction(() => fn(enabled), applyState)
  }, [api, applyState, runAction])

  const dismissVersion = useCallback(async (version: string | null): Promise<UpdateCheckState | null> => {
    const fn = api?.dismissUpdateVersion
    if (!fn) return null
    return runAction(() => fn(version), applyState)
  }, [api, applyState, runAction])

  const openRelease = useCallback(async (): Promise<void> => {
    const releaseUrl = stateRef.current?.latest?.releaseUrl
    const fn = api?.openUpdateRelease
    if (!releaseUrl || !fn) return
    await runAction(() => fn(releaseUrl))
  }, [api, runAction])

  const busy = pendingCount > 0 || state?.status === 'checking'
  const error = actionError || (state?.status === 'error' ? state.error ?? '' : '')

  return { state, available, busy, error, checkNow, setEnabled, dismissVersion, openRelease }
}
