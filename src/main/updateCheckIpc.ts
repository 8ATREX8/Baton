import { ipcMain, shell } from 'electron'
import { validateReleaseUrl, type UpdateCheckStore } from './updateCheck'

export function registerUpdateCheckIpc(store: UpdateCheckStore): void {
  ipcMain.handle('baton:getUpdateState', () => store.getState())
  ipcMain.handle('baton:checkForUpdates', () => store.check(true))
  ipcMain.handle('baton:setUpdateCheckEnabled', (_event, enabled: unknown) => {
    if (typeof enabled !== 'boolean') throw new Error('Invalid update check setting')
    return store.setEnabled(enabled)
  })
  ipcMain.handle('baton:dismissUpdateVersion', (_event, version: unknown) => {
    if (version !== null && typeof version !== 'string') throw new Error('Invalid release version')
    return store.dismissVersion(version)
  })
  ipcMain.handle('baton:openUpdateRelease', (_event, requestedUrl: unknown) => {
    const { latest, repoSlug } = store.getState()
    if (!latest || (requestedUrl !== undefined && requestedUrl !== latest.releaseUrl) ||
        !validateReleaseUrl(latest.releaseUrl, repoSlug, latest.tag))
      throw new Error('No verified update release URL')
    return shell.openExternal(latest.releaseUrl)
  })
}
