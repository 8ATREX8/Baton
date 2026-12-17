/// <reference types="electron-vite/node" />
import { app, BrowserWindow, dialog, ipcMain, nativeTheme, net, safeStorage, shell } from 'electron'
import { pathToFileURL } from 'node:url'
import { dirname, extname, join } from 'node:path'
import { lstatSync, mkdirSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import type { SoulTeamApply, SoulTeamRequest } from '../shared/soulTeamBuilder'
import { SoulTeamProposals } from './soulTeamProposals'
import type { DiscoveredModel, ModelConnection, Settings, StatsQuery } from '../shared/types'
import { getDriver } from './core/agents/registry'
import { checkMcpEnvPresence } from './core/agents/mcpConfig'
import { discoverConnectionModels } from './core/agents'
import { ConnectionRegistry } from './connections'
import { WebSearchKeyStore } from './webSearchKeys'
import { OCTATHLON_LEADERBOARD, OctathlonStore } from './octathlon'
import { ArcAgi2Store } from './arcAgi2'
import { registerArcAgi2Ipc } from './arcAgi2Ipc'
import { repository } from '../../package.json'
import { UpdateCheckStore } from './updateCheck'
import { registerUpdateCheckIpc } from './updateCheckIpc'
import { fetchUrlSnapshots } from './core/webSnapshot'
import { registerAttachmentPicker } from './chatIpc'
import { LocalSkills } from './skills'
import { checkFolder, createProject, initRepository, listRepoFiles } from './projects'
import { WINDOW_BACKGROUND, isThemeSource, readTheme, writeTheme } from './theme'
import createStateWorker from './storage/stateWorker?nodeWorker'
import type { WorkerServices } from './storage/stateWorker'
import type { HostServices } from './storage/runtimeProtocol'
import { WorkerRpc } from './storage/workerRpc'
import { attachPdfPreviewDownloads } from './pdfPreviewDownloads'
import { protectWindowNavigation } from './windowNavigation'
import { fileActions } from './fileActions'
import type { ConversationFileRef } from '../shared/conversationFiles'

let win: BrowserWindow | null = null
let pdfDownloads: ReturnType<typeof attachPdfPreviewDownloads> | undefined

if (process.env.BATON_DATA_DIR) {
  mkdirSync(process.env.BATON_DATA_DIR, { recursive: true })
  app.setPath('userData', process.env.BATON_DATA_DIR)
}

// A profile has one database writer and one queue consumer. A second launch should
// activate that window instead of recovering its still-running requests.
const ownsProfile = app.requestSingleInstanceLock()
if (!ownsProfile) app.quit()
else app.on('second-instance', () => {
  if (win?.isMinimized()) win.restore()
  win?.show()
  win?.focus()
})

const windowBackground = () => nativeTheme.shouldUseDarkColors ? WINDOW_BACKGROUND.dark : WINDOW_BACKGROUND.light

interface WindowClosePolicy {
  skipConfirmation(): boolean
  keptOpen(window: BrowserWindow): void
  closed(window: BrowserWindow): void
}

function createWindow(resetSubscriptions: () => void, closePolicy: WindowClosePolicy) {
  win = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 1000,
    minHeight: 640,
    title: 'Baton',
    backgroundColor: windowBackground(),
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      plugins: true
    }
  })
  const owner = win
  owner.webContents.on('will-prevent-unload', event => {
    if (closePolicy.skipConfirmation()) { event.preventDefault(); return }
    const choice = dialog.showMessageBoxSync(owner, {
      type: 'warning', title: '有内容未保留',
      message: '退出将丢失尚未发送的附件或未能保存的草稿。',
      detail: '可以返回 Baton，先复制草稿或记下需重新添加的附件。',
      buttons: ['返回 Baton', '仍然退出'], defaultId: 0, cancelId: 0, noLink: true
    })
    // Electron's preventDefault on this event means allowing the unload to proceed.
    if (choice === 1) event.preventDefault()
    else closePolicy.keptOpen(owner)
  })
  win.webContents.on('did-start-navigation', event => {
    if (event.isMainFrame && !event.isSameDocument) resetSubscriptions()
  })
  win.webContents.on('render-process-gone', resetSubscriptions)
  const rendererUrl = process.env.ELECTRON_RENDERER_URL
  const rendererFile = join(__dirname, '../renderer/index.html')
  protectWindowNavigation(win.webContents, rendererUrl || pathToFileURL(rendererFile).href)
  pdfDownloads = attachPdfPreviewDownloads(win.webContents, () => app.getPath('downloads'))
  if (rendererUrl) win.loadURL(rendererUrl)
  else win.loadFile(rendererFile)
  owner.on('closed', () => {
    resetSubscriptions(); pdfDownloads = undefined; win = null
    closePolicy.closed(owner)
  })
}

const ready = app.whenReady().then(async () => {
  if (!ownsProfile) return
  // Apply the saved theme before the window exists so the first frame is already the right colour.
  nativeTheme.themeSource = readTheme(app.getPath('userData'))
  nativeTheme.on('updated', () => win?.setBackgroundColor(windowBackground()))
  ipcMain.handle('baton:setTheme', (_e, theme: unknown) => {
    if (!isThemeSource(theme)) throw new Error('未知的主题：' + String(theme))
    nativeTheme.themeSource = theme
    writeTheme(app.getPath('userData'), theme)
  })
  const registry = new ConnectionRegistry(app.getPath('userData'), safeStorage)
  const updates = new UpdateCheckStore({
    userDataDir: app.getPath('userData'),
    currentVersion: app.getVersion(),
    repositoryUrl: repository.url,
    fetcher: (url, init) => net.fetch(url, init),
    onState: state => {
      if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return
      try { win.webContents.send('baton:updateState', state) }
      catch { /* A replacement renderer can read the current state through IPC. */ }
    }
  })
  registerUpdateCheckIpc(updates)
  const searchKeys = new WebSearchKeyStore(app.getPath('userData'), safeStorage)
  ipcMain.handle('baton:setWebSearchKey', (_event, provider, key) => searchKeys.set(provider, key))
  ipcMain.handle('baton:getWebSearchKeyStatus', () => searchKeys.status())
  const octathlon = new OctathlonStore(app.getPath('userData'), (url, init) => net.fetch(url, init))
  void octathlon.get()
  const claudeCatalogs = new Map<string, { at: number; rows: Promise<DiscoveredModel[]> }>()
  function claudeCatalog(c: ModelConnection, refresh: boolean) {
    const key = JSON.stringify([c.id, c.executable, c.args])
    const saved = claudeCatalogs.get(key)
    if (saved && !refresh && Date.now() - saved.at < 3600_000) return saved.rows
    const rows = discoverConnectionModels(c).catch(error => {
      if (claudeCatalogs.get(key)?.rows === rows) claudeCatalogs.delete(key)
      throw error
    })
    claudeCatalogs.set(key, { at:Date.now(), rows })
    return rows
  }
  ipcMain.handle('baton:getOctathlon', async (_e, refresh, connectionIds) => {
    const requested = Array.isArray(connectionIds) ? new Set(connectionIds) : undefined
    const connections = registry.list().filter(c => getDriver(c.protocol)?.capabilities.resolvesCatalogAliases && (!requested || requested.has(c.id)))
    const [snapshot, aliases] = await Promise.all([octathlon.get(refresh === true), Promise.all(connections.map(async c => {
      const rows = await claudeCatalog(c, refresh === true).catch(() => [])
      return [c.id, Object.fromEntries(rows.filter(m => !m.reasoning && m.benchmarkModel).map(m => [m.id, m.benchmarkModel]))]
    }))])
    return { ...snapshot, versions:Object.fromEntries(aliases) }
  })
  registerArcAgi2Ipc(new ArcAgi2Store(app.getPath('userData'), (url, init) => net.fetch(url, init)), async (refresh, connectionIds) => {
    const requested = connectionIds && new Set(connectionIds)
    const connections = registry.list().filter(c => getDriver(c.protocol)?.capabilities.resolvesCatalogAliases && (!requested || requested.has(c.id)))
    return Object.fromEntries(await Promise.all(connections.map(async c => {
      const rows = await claudeCatalog(c, refresh).catch(() => [])
      return [c.id, Object.fromEntries(rows.filter(m => !m.reasoning && m.benchmarkModel).map(m => [m.id, m.benchmarkModel]))]
    })))
  })
  // The renderer cannot supply a URL to the external opener.
  ipcMain.handle('baton:openOctathlon', () => shell.openExternal(OCTATHLON_LEADERBOARD))
  async function scoreOptions() {
    const options = registry.options()
    for (const c of registry.list()) {
      if (!getDriver(c.protocol)?.capabilities.resolvesCatalogAliases || !options[c.id]?.length) continue
      const aliases = await claudeCatalog(c, false).catch(() => [])
      for (const m of options[c.id]) {
        const base = m.reasoning?.model ?? m.id
        m.benchmarkModel = aliases.find(a => a.id === base)?.benchmarkModel
      }
    }
    return options
  }
  const appRoot = app.getAppPath()
  const sourceProject = lstatSync(join(appRoot, '.git'), {throwIfNoEntry:false})?.isDirectory() ? appRoot : undefined
  const services: HostServices = {
    webSearchKey: provider => searchKeys.get(provider),
    unlock(ciphertext) {
      if (!safeStorage.isEncryptionAvailable()) throw new Error('当前系统无法解锁该连接的 API Key')
      return safeStorage.decryptString(Buffer.from(ciphertext, 'base64'))
    },
    async scoreInputs() {
      const [catalog, snapshot] = await Promise.all([scoreOptions(), octathlon.get()])
      return {catalog,snapshot}
    }
  }
  const worker = createStateWorker({workerData:{dataDir:app.getPath('userData'),sourceProject}})
  const broadcasts = new Set(['approvals','availability','taskEventBatch','jobUpdate','jobsChanged'])
  const state = new WorkerRpc<WorkerServices>(worker, services, (topic, value) => {
    if (broadcasts.has(topic) && win && !win.isDestroyed()) win.webContents.send('baton:' + topic,value)
  })
  let closing = false
  let quitWindow: BrowserWindow | undefined
  let stopped = false
  let initialized = false
  worker.on('error', error => {
    stopped = true
    state.fail(error instanceof Error ? error : new Error(String(error)))
  })
  worker.on('exit', code => {
    stopped = true
    state.fail(new Error('Baton 后台存储已关闭，退出码 ' + code))
    if (initialized && !closing && win) {
      dialog.showErrorBox('Baton 后台意外退出','请重新打开 Baton，以恢复已保存的记录。退出码 ' + code)
      app.quit()
    }
  })
  const background = (command: 'refreshAccess' | 'refreshQuotas') => {
    if (initialized && !closing) void state.call(command).catch(err => console.warn('读取连接状态失败', err))
  }
  const quotaTimer = setInterval(() => { if (win?.isFocused()) background('refreshQuotas') }, 5 * 60_000)
  quotaTimer.unref()
  app.on('browser-window-focus', () => background('refreshAccess'))
  app.on('before-quit', event => {
    if (stopped) return
    event.preventDefault()
    if (closing) return
    if (win && !win.isDestroyed()) {
      const owner = win
      if (quitWindow === owner) return
      quitWindow = owner
      // Leave Electron's intercepted quit before requesting a normal close. A declined unload
      // must keep both the window and its state worker available.
      setImmediate(() => { if (quitWindow === owner && !owner.isDestroyed()) owner.close() })
      return
    }
    closing = true
    clearInterval(quotaTimer)
    const finish = async () => {
      while (!stopped) {
        try { await state.call('close'); break }
        catch (error) {
          if (stopped) break
          const choice = await dialog.showMessageBox({
            type:'error', title:'未能确认保存完成', message:String(error),
            detail:'可释放磁盘空间后重试。直接退出将只保留已经提交的记录。',
            buttons:['重试保存','直接退出'], defaultId:0, cancelId:0
          })
          if (choice.response === 1) break
        }
      }
      await worker.terminate()
      stopped = true
      app.quit()
    }
    void finish()
  })

  // Only public operations are registered with Electron. Credential unlock, shutdown
  // and path/CSV helpers are private messages between the main and state threads.
  const proposals = new SoulTeamProposals(registry,() => state.call('cancelSoulTeamDesign'))
  const resetSubscriptions = () => {
    if (stopped || closing) return
    void Promise.all([proposals.cancel(),state.call('watchLegacyJobs', false), state.call('invoke','setEventStreams',[[]])])
      .catch(error => console.warn('清理窗口订阅失败',error))
  }
  ipcMain.handle('baton:registerPdfPreviewDownload',(event,url,name) => {
    if (!pdfDownloads) throw new Error('PDF 预览窗口已关闭')
    pdfDownloads.register(event,url,name)
  })
  ipcMain.handle('baton:unregisterPdfPreviewDownload',(event,url) => pdfDownloads?.unregister(event,url))
  const closePolicy: WindowClosePolicy = {
    skipConfirmation: () => stopped,
    keptOpen(owner) { if (quitWindow === owner) quitWindow = undefined },
    closed(owner) {
      if (quitWindow !== owner) return
      quitWindow = undefined
      // A normal last-window close already requests shutdown on Windows and Linux.
      // Continue the original explicit Quit on macOS as well.
      setImmediate(() => app.quit())
    }
  }
  createWindow(resetSubscriptions, closePolicy)
  setImmediate(() => { if (!closing) void updates.check() })
  app.on('activate', () => {
    if (!closing && !stopped && BrowserWindow.getAllWindows().length === 0) createWindow(resetSubscriptions, closePolicy)
  })
  ipcMain.on('baton:watchLegacyJobs', (event, enabled: unknown) => {
    if (event.sender === win?.webContents && typeof enabled === 'boolean' && !closing)
      void state.call('watchLegacyJobs',enabled).catch(error => console.warn('更新作业订阅失败',error))
  })
  for (const name of await state.call('channels')) {
    ipcMain.handle('baton:' + name, async (_event, ...args) => {
      const invoke = () => state.call('invoke',name,args)
      const revision = proposals.settingsRevision
      if (name === 'getSettings') return {...await invoke() as Settings,settingsRevision:revision}
      if (name === 'saveSettings') {
        const saved = await proposals.saveSettings(invoke)
        return {...saved as Settings,settingsRevision:proposals.settingsRevision}
      }
      if (name === 'saveStrategy' || name === 'deleteStrategy') return proposals.saveSettings(invoke)
      return invoke()
    })
  }
  if (closing) return
  ipcMain.handle('baton:fetchUrlSnapshot', (_e, urls, count, bytes) => fetchUrlSnapshots(urls, count, bytes))
  registerAttachmentPicker()
  ipcMain.handle('baton:pickRepo', async () => {
    const r = await dialog.showOpenDialog(win!, { title: '选择项目文件夹', properties: ['openDirectory'] })
    return r.canceled ? null : r.filePaths[0]
  })
  ipcMain.handle('baton:createProject', (_e, name: string) => {
    const appPath = app.getAppPath()
    const root = extname(appPath).toLowerCase() === '.asar' ? dirname(app.getPath('exe')) : appPath
    return createProject(root, name)
  })
  const skills = new LocalSkills(app.getPath('userData'))
  ipcMain.handle('baton:listSkills', (_e, repoPath) => skills.list(repoPath))
  ipcMain.handle('baton:saveSkill', (_e, draft, repoPath) => skills.save(draft, repoPath))
  ipcMain.handle('baton:deleteSkill', (_e, trigger, scope, repoPath) => skills.delete(trigger, scope, repoPath))
  ipcMain.handle('baton:listRepoFiles', (_e, repoPath: string) => listRepoFiles(repoPath))
  ipcMain.handle('baton:checkFolder', (_e, path: string) => checkFolder(path))
  ipcMain.handle('baton:initRepo', (_e, path: string) => initRepository(path))
  ipcMain.handle('baton:designSoulTeam', (_event, request:SoulTeamRequest) =>
    proposals.design(request,() => state.call('designSoulTeam',request)))
  ipcMain.handle('baton:cancelSoulTeamDesign', () => proposals.cancel())
  ipcMain.handle('baton:applySoulTeam', async (_event, changes:SoulTeamApply) => {
    const updated = proposals.apply(changes)
    await state.call('connectionsChanged')
    return updated
  })
  ipcMain.handle('baton:listModels', () => registry.options())
  ipcMain.handle('baton:listConnections', () => registry.list())
  ipcMain.handle('baton:checkMcpEnvKeys', (_e, keys: unknown) => checkMcpEnvPresence(keys))
  ipcMain.handle('baton:getClaudeApprovalSupport', (_e, id: unknown) => {
    const connection = typeof id === 'string' && registry.get(id)
    const driver = connection && getDriver(connection.protocol)
    if (!connection || !driver || driver.runApi || !driver.approvals) throw new Error('请选择已保存的 Claude CLI 连接')
    return driver.approvals.supports(connection)
  })
  ipcMain.handle('baton:saveConnection', async (_e, c: ModelConnection, key?: string, edit?: import('../shared/types').ConnectionEdit) => {
    const result = registry.saveEdit(c, key, edit)
    await proposals.cancel()
    await state.call('connectionsChanged')
    return result
  })
  ipcMain.handle('baton:deleteConnection', async (_e, id: string) => {
    const result = registry.delete(id)
    await proposals.cancel()
    await state.call('connectionsChanged', id)
    return result
  })
  ipcMain.handle('baton:discoverModels', (_e, c: ModelConnection, key?: string) => {
    const {connection,apiKey} = registry.discovery(c, key)
    return getDriver(connection.protocol)?.capabilities.resolvesCatalogAliases ? claudeCatalog(connection, true) : discoverConnectionModels(connection, apiKey)
  })
  ipcMain.handle('baton:exportCsv', async (_e, q: StatsQuery) => {
    const csv = await state.call('csv',q)
    const result = await dialog.showSaveDialog(win!, { defaultPath: 'baton-calls.csv', filters: [{ name: 'CSV', extensions: ['csv'] }] })
    if (result.canceled || !result.filePath) return null
    await writeFile(result.filePath, csv, 'utf8')
    return result.filePath
  })
  ipcMain.handle('baton:openRunReport', async (_e, id: string) => {
    const error = await shell.openPath(await state.call('report',id))
    if (error) throw new Error('打开诊断报告失败：' + error)
  })
  // The window names a file by its turn and ID. The state thread finds it in the turn record; only then does
  // the main process write a copy for the shell or to the place the user picked.
  const files = fileActions({
    read: ref => state.call('conversationFile', ref),
    openPath: path => shell.openPath(path),
    async chooseSavePath(name) {
      const extension = extname(name).slice(1)
      const options = { defaultPath: join(app.getPath('downloads'), name), filters: [{ name: extension.toUpperCase() + ' 文件', extensions: [extension] }] }
      const result = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options)
      return result.canceled ? undefined : result.filePath
    },
    tempRoot: join(app.getPath('temp'), 'baton-open-files')
  })
  await files.clear().catch(err => console.warn('清理临时打开的文件失败', err))
  ipcMain.handle('baton:openConversationFile', (_e, ref: ConversationFileRef) => files.open(ref))
  ipcMain.handle('baton:saveConversationFile', (_e, ref: ConversationFileRef) => files.save(ref))
  await state.call('activate')
  initialized = true
})
ipcMain.handle('baton:whenReady', () => ready)
void ready.catch(error => {
  dialog.showErrorBox('无法打开 Baton 数据',error instanceof Error ? error.message : String(error))
  app.quit()
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
