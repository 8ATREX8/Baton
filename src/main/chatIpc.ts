import { BrowserWindow, dialog, ipcMain } from 'electron'
import { readPickedAttachments } from './attachments'
import type { JobManager } from './jobManager'
import { chatOperations } from './jobs/chatOperations'

export function registerChatIpc(jobs: JobManager) {
  for (const [name, operation] of Object.entries(chatOperations(jobs))) {
    ipcMain.handle('baton:' + name, (_event, ...args) => Reflect.apply(operation, undefined, args))
  }
  registerAttachmentPicker()
}

export function registerAttachmentPicker() {
  ipcMain.handle('baton:pickAttachments', async event => {
    const result = await dialog.showOpenDialog(BrowserWindow.fromWebContents(event.sender)!, {
      title: '选择聊天附件', properties: ['openFile', 'multiSelections']
    })
    return result.canceled ? [] : readPickedAttachments(result.filePaths)
  })
}
