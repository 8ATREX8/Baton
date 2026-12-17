import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'
import { canOpenFile, canSaveFile, documentHeaderMatches, type ConversationFileRef } from '../shared/conversationFiles'

/** The background thread checks the reference against the turn and returns the file. */
export interface FileActionDeps {
  read(ref: ConversationFileRef): Promise<{ name: string; data: Uint8Array }>
  /** Electron's shell.openPath: resolves an error message, or '' when the application started. */
  openPath(path: string): Promise<string>
  /** Resolves the chosen path, or undefined when the user cancels. */
  chooseSavePath(name: string): Promise<string | undefined>
  /** A folder Baton owns for copies handed to other applications. */
  tempRoot: string
}

// The Windows shell resolves the handler from the final extension. Trailing dots and spaces are dropped
// by the file system, and a colon would name an alternate data stream.
export function checkedName(name: string) {
  const plain = basename(String(name)).replace(/[. ]+$/, '')
  if (!plain || plain !== name || /[:<>"|?*\x00-\x1f\\/]/.test(plain)) throw new Error('文件名无效')
  return plain
}

const extension = (name: string) => extname(name).slice(1).toLowerCase() || '无后缀'

export function fileActions(deps: FileActionDeps) {
  async function load(ref: ConversationFileRef) {
    const file = await deps.read(ref)
    return { name: checkedName(file.name), data: file.data }
  }
  return {
    async open(ref: ConversationFileRef) {
      const { name, data } = await load(ref)
      if (!canOpenFile(name)) throw new Error('出于安全考虑，Baton 不会用系统应用打开 .' + extension(name) + ' 文件，可以先另存为')
      if (!documentHeaderMatches(name, data)) throw new Error('文件内容与 .' + extension(name) + ' 格式不符，未打开')
      await mkdir(deps.tempRoot, { recursive: true })
      const dir = await mkdtemp(join(deps.tempRoot, 'f-'))
      const path = join(dir, name)
      await writeFile(path, data, { flag: 'wx' })
      const error = await deps.openPath(path)
      if (error) throw new Error('系统未能打开文件：' + error)
    },
    async save(ref: ConversationFileRef) {
      const { name, data } = await load(ref)
      if (!canSaveFile(name)) throw new Error('Baton 不支持另存 .' + extension(name) + ' 文件')
      const target = await deps.chooseSavePath(name)
      if (!target) return false
      // The dialog lets the user rename the copy, but not into a type that runs when opened.
      if (extension(target) !== extension(name)) throw new Error('请保留原来的 .' + extension(name) + ' 后缀')
      await writeFile(target, data)
      return true
    },
    /** Copies opened in earlier sessions are no longer in use. */
    clear: () => rm(deps.tempRoot, { recursive: true, force: true })
  }
}
