import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { BatonApi } from '../shared/types'
import { ARC_AGI_2_SOURCE } from '../shared/arcAgi2Data'
import { ArcAgi2Store } from './arcAgi2'
import { registerArcAgi2Ipc } from './arcAgi2Ipc'
import sample from './__fixtures__/arc-agi-2-v2.json'
import '../preload'

const bridge = vi.hoisted(() => ({ expose: vi.fn(), open: vi.fn(async () => {}),
  handlers: new Map<string, (...args: any[]) => unknown>() }))
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: bridge.expose }, shell: { openExternal: bridge.open },
  ipcMain: { handle: (channel: string, handler: (...args: any[]) => unknown) => bridge.handlers.set(channel, handler) },
  ipcRenderer: { on: vi.fn(), invoke: async (channel: string, ...args: unknown[]) =>
    structuredClone(await bridge.handlers.get(channel)!({}, ...structuredClone(args))) }
}))
const api: BatonApi = bridge.expose.mock.calls[0][1]
let directory: string
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'baton-arc2-ipc-'))
  bridge.handlers.set('baton:whenReady', async () => {})
  bridge.open.mockClear()
})
afterEach(async () => { await rm(directory, { recursive: true, force: true }) })

it('uses the renderer-facing preload API through real IPC handlers to refresh, read cache and degrade offline', async () => {
  const fetcher = vi.fn(async () => Response.json(sample))
  const aliases = vi.fn(async () => ({ native: { fable: 'claude-fable-5-2' } }))
  registerArcAgi2Ipc(new ArcAgi2Store(directory, fetcher), aliases)
  expect(await api.getArcAgi2()).toMatchObject({ status: 'ready', fromCache: false, rows: expect.any(Array), versions: { native: { fable: 'claude-fable-5-2' } } })
  expect(await api.getArcAgi2()).toMatchObject({ status: 'ready', fromCache: true })
  expect(fetcher).toHaveBeenCalledTimes(1)
  fetcher.mockRejectedValueOnce(new Error('offline'))
  expect(await api.getArcAgi2(true, ['native'])).toMatchObject({ status: 'stale', fromCache: true, error: { code: 'network', message: 'offline' } })
  expect(aliases).toHaveBeenLastCalledWith(true, ['native'])
  expect(await api.getArcAgi2(true)).toMatchObject({ status: 'ready', fromCache: false })
  expect(fetcher).toHaveBeenCalledTimes(3)
})

it('opens only the fixed official source through preload and returns structured first-run failures', async () => {
  registerArcAgi2Ipc(new ArcAgi2Store(directory, async () => { throw new Error('offline') }), async () => ({}))
  expect(await api.getArcAgi2()).toMatchObject({ status: 'error', fromCache: false, rows: [], source: ARC_AGI_2_SOURCE, error: { code: 'network' } })
  await api.openArcAgi2()
  expect(bridge.open).toHaveBeenCalledExactlyOnceWith(ARC_AGI_2_SOURCE.url)
  expect([...bridge.handlers.keys()]).not.toContain('baton:getOctathlon')
})
