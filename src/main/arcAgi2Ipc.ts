import { ipcMain, shell } from 'electron'
import { ARC_AGI_2_SOURCE, type ArcAgi2Snapshot } from '../shared/arcAgi2Data'
import type { ArcAgi2Store } from './arcAgi2'

export function registerArcAgi2Ipc(store: ArcAgi2Store,
  versions: (refresh: boolean, connectionIds?: string[]) => Promise<ArcAgi2Snapshot['versions']>) {
  ipcMain.handle('baton:getArcAgi2', async (_event, refresh: unknown, connectionIds: unknown) => {
    const ids = Array.isArray(connectionIds) ? connectionIds.filter((id): id is string => typeof id === 'string') : undefined
    const [snapshot, aliases] = await Promise.all([store.get(refresh === true), versions(refresh === true, ids)])
    return { ...snapshot, versions: aliases }
  })
  ipcMain.handle('baton:openArcAgi2', () => shell.openExternal(ARC_AGI_2_SOURCE.url))
}
