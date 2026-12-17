import { useEffect, useRef } from 'react'
import type { JobMode } from '../../shared/types'
import type { PermissionMode } from '../../shared/permissionMode'

/**
 * Settings the command palette can change on the message box that is on screen. The box owns those settings,
 * so the palette sends a request and the box applies it the same way its own chips would.
 */
export type ComposerCommand = { permission: PermissionMode } | { mode: JobMode }

const EVENT = 'baton:composer-command'

export function sendComposerCommand(command: ComposerCommand) {
  window.dispatchEvent(new CustomEvent<ComposerCommand>(EVENT, { detail: command }))
}

/** Calls `handle` for each request while the component is mounted. */
export function useComposerCommands(handle: (command: ComposerCommand) => void) {
  const latest = useRef(handle)
  latest.current = handle
  useEffect(() => {
    const listener = (e: Event) => latest.current((e as CustomEvent<ComposerCommand>).detail)
    window.addEventListener(EVENT, listener)
    return () => window.removeEventListener(EVENT, listener)
  }, [])
}
