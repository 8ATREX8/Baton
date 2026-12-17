import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { BatonApi, UpdateCheckState } from '../shared/types'
import { UpdateCheckStore } from './updateCheck'
import { registerUpdateCheckIpc } from './updateCheckIpc'
import '../preload'

const bridge = vi.hoisted(() => ({
  expose: vi.fn(),
  open: vi.fn(async () => {}),
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  listeners: new Map<string, Set<(event: unknown, value: UpdateCheckState) => void>>()
}))

vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: bridge.expose },
  shell: { openExternal: bridge.open },
  ipcMain: { handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) =>
    bridge.handlers.set(channel, handler) },
  ipcRenderer: {
    async invoke(channel: string, ...args: unknown[]) {
      return structuredClone(await bridge.handlers.get(channel)!({}, ...structuredClone(args)))
    },
    on(channel: string, listener: (event: unknown, value: UpdateCheckState) => void) {
      if (!bridge.listeners.has(channel)) bridge.listeners.set(channel, new Set())
      bridge.listeners.get(channel)!.add(listener)
    },
    removeListener(channel: string, listener: (event: unknown, value: UpdateCheckState) => void) {
      bridge.listeners.get(channel)?.delete(listener)
    }
  }
}))

const api: BatonApi = bridge.expose.mock.calls[0][1]
const now = () => Date.UTC(2026, 10, 2)
const URL = 'https://github.com/8ATREX8/Baton/releases/tag/v0.2.0'
let userDataDir: string

beforeEach(async () => {
  userDataDir = await mkdtemp(join(tmpdir(), 'baton-update-ipc-'))
  bridge.handlers.clear()
  bridge.handlers.set('baton:whenReady', async () => {})
  bridge.listeners.delete('baton:updateState')
  bridge.open.mockClear()
})
afterEach(async () => { await rm(userDataDir, { recursive: true, force: true }) })

function setup(env: NodeJS.ProcessEnv = {}) {
  const fetcher = vi.fn(async () => Response.json({ tag_name: 'v0.2.0', html_url: URL }))
  const store = new UpdateCheckStore({
    userDataDir, currentVersion: '0.1.0', now, fetcher, env,
    onState: state => {
      for (const listener of bridge.listeners.get('baton:updateState') ?? []) listener({}, structuredClone(state))
    }
  })
  registerUpdateCheckIpc(store)
  return { store, fetcher }
}

it('exposes cached state, manual checks, preference writes, push and unsubscribe through preload', async () => {
  const { store, fetcher } = setup()
  expect(await api.getUpdateState()).toMatchObject({ status: 'idle', updateAvailable: false })
  expect(fetcher).not.toHaveBeenCalled()
  const listener = vi.fn<(state: UpdateCheckState) => void>()
  const remove = api.onUpdateState(listener)
  await store.check()
  expect(listener.mock.calls.map(([state]) => state.status)).toEqual(['checking', 'update-available'])
  expect(await api.checkForUpdates()).toMatchObject({ status: 'update-available', checkedAt: now() })
  expect(fetcher).toHaveBeenCalledTimes(2)
  remove()
  expect(await api.dismissUpdateVersion('v0.2.0')).toMatchObject({ status: 'dismissed', updateAvailable: false })
  expect((await api.dismissUpdateVersion(null)).status).toBe('update-available')
  expect(await api.setUpdateCheckEnabled(false)).toMatchObject({ enabled: false, status: 'disabled' })
  expect((await api.checkForUpdates()).status).toBe('disabled')
  expect(fetcher).toHaveBeenCalledTimes(2)
  expect(listener).toHaveBeenCalledTimes(4)
})

it('blocks invalid IPC inputs and permits opening only the currently verified release URL', async () => {
  setup()
  await expect(api.openUpdateRelease()).rejects.toThrow('No verified update release URL')
  await expect(api.setUpdateCheckEnabled('false' as unknown as boolean)).rejects.toThrow('Invalid update check setting')
  await expect(api.dismissUpdateVersion(2 as unknown as string)).rejects.toThrow('Invalid release version')
  await api.checkForUpdates()
  for (const target of [URL + '?next=external', URL.replace('v0.2.0', 'v0.3.0'),
    URL.replace('github.com', 'github.com.example.invalid'), 'file:///C:/Baton.exe', null]) {
    await expect(api.openUpdateRelease(target as string)).rejects.toThrow('No verified update release URL')
  }
  expect(bridge.open).not.toHaveBeenCalled()
  await api.openUpdateRelease()
  await api.openUpdateRelease(URL)
  expect(bridge.open.mock.calls).toEqual([[URL], [URL]])
})

it('blocks network access under the environment override and refuses unverified disk URLs', async () => {
  await writeFile(join(userDataDir, 'update-check-v1.json'), JSON.stringify({
    latest: { tag: 'v0.2.0', version: '0.2.0', releaseUrl: 'https://example.invalid/releases/tag/v0.2.0' }
  }))
  const { fetcher } = setup({ BATON_DISABLE_UPDATE_CHECK: '1' })
  expect(await api.setUpdateCheckEnabled(true)).toMatchObject({ enabled: true, envDisabled: true, status: 'disabled' })
  expect((await api.checkForUpdates()).status).toBe('disabled')
  await expect(api.openUpdateRelease(URL)).rejects.toThrow('No verified update release URL')
  expect(fetcher).not.toHaveBeenCalled()
  expect(bridge.open).not.toHaveBeenCalled()
})
