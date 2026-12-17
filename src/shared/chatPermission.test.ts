import { expect, it } from 'vitest'
import { effectivePermission, inheritedPermission, isReadOnlyChat } from './jobs'
import type { JobInfo } from './types'

type Turn = Pick<JobInfo, 'mode' | 'manualChat' | 'chatPermissionApplied' | 'permissionMode'>

it('runs a chat with its own permission only when it carries the chat-permission marker', () => {
  const cases: [Turn, string, boolean][] = [
    [{ mode: 'manual', manualChat: true, chatPermissionApplied: true, permissionMode: 'auto' }, 'auto', false],
    [{ mode: 'manual', manualChat: true, chatPermissionApplied: true, permissionMode: 'ask' }, 'ask', false],
    [{ mode: 'manual', manualChat: true, chatPermissionApplied: true, permissionMode: 'plan' }, 'plan', true],
    // Saved before chat permissions: whatever it recorded, it ran and stays read-only.
    [{ mode: 'manual', manualChat: true, permissionMode: 'auto' }, 'plan', true],
    [{ mode: 'manual', manualChat: true }, 'plan', true],
    [{ mode: 'manual', permissionMode: 'acceptEdits' }, 'acceptEdits', false],
    [{ mode: 'auto' }, 'auto', false],
    [{ mode: 'consensus', permissionMode: 'auto' }, 'plan', false]
  ]
  for (const [turn, permission, readOnly] of cases) {
    expect(effectivePermission(turn), JSON.stringify(turn)).toBe(permission)
    expect(isReadOnlyChat(turn), JSON.stringify(turn)).toBe(readOnly)
  }
})

it('starts the next chat message read-only after any single-model turn saved before chat permissions', () => {
  expect(inheritedPermission({ mode: 'manual', manualChat: true, permissionMode: 'auto' })).toBe('plan')
  expect(inheritedPermission({ mode: 'manual', permissionMode: 'auto' })).toBe('plan')
  expect(inheritedPermission({ mode: 'manual', manualChat: true, chatPermissionApplied: true, permissionMode: 'acceptEdits' })).toBe('acceptEdits')
  expect(inheritedPermission({ mode: 'auto', permissionMode: 'ask' })).toBe('ask')
  expect(inheritedPermission({ mode: 'consensus' })).toBe('plan')
})
