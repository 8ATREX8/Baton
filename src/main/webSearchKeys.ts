import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { WebSearchKeyProvider } from '../shared/types'
import { isWebSearchKeyProvider } from '../shared/webSearch'
import type { KeyEncryption } from './connections'

type Stored = Partial<Record<WebSearchKeyProvider, string>>

/** Search credentials are separate from model connections and never exposed through settings or preload. */
export class WebSearchKeyStore {
  private readonly file: string

  constructor(dataDir: string, private readonly encryption: KeyEncryption) {
    this.file = join(dataDir, 'web-search-keys.json')
  }

  private read(): Stored {
    try {
      const saved: unknown = existsSync(this.file) ? JSON.parse(readFileSync(this.file, 'utf8')) : {}
      if (!saved || typeof saved !== 'object' || Array.isArray(saved)) throw new Error('invalid store')
      const { tavily, brave } = saved as Record<string, unknown>
      if ([tavily, brave].some(value => value !== undefined && (typeof value !== 'string' || !/^[A-Za-z0-9+/=]{1,32768}$/.test(value))))
        throw new Error('invalid ciphertext')
      return { tavily: tavily as string | undefined, brave: brave as string | undefined }
    } catch { throw new Error('无法读取联网搜索凭据存储') }
  }

  status(): Record<WebSearchKeyProvider, boolean> {
    const { tavily, brave } = this.read()
    return { tavily: !!tavily, brave: !!brave }
  }

  get(provider: WebSearchKeyProvider): string | undefined {
    if (!isWebSearchKeyProvider(provider)) throw new Error('联网搜索提供方无效')
    const ciphertext = this.read()[provider]
    if (!ciphertext) return
    try {
      if (!this.encryption.isEncryptionAvailable()) throw new Error('keyring unavailable')
      return this.encryption.decryptString(Buffer.from(ciphertext, 'base64'))
    } catch { throw new Error('无法解锁联网搜索 API Key') }
  }

  set(provider: WebSearchKeyProvider, key: string | null): void {
    if (!isWebSearchKeyProvider(provider)) throw new Error('此搜索提供方不接受 API Key')
    if (key !== null && (typeof key !== 'string' || !/^[\x21-\x7e]{1,4096}$/.test(key.trim())))
      throw new Error('联网搜索 API Key 格式无效，清除时请传入 null')
    const next = this.read()
    try {
      if (key === null) delete next[provider]
      else {
        if (!this.encryption.isEncryptionAvailable()) throw new Error('keyring unavailable')
        next[provider] = this.encryption.encryptString(key.trim()).toString('base64')
      }
      writeFileSync(this.file + '.tmp', JSON.stringify(next, null, 2), { mode: 0o600 })
      renameSync(this.file + '.tmp', this.file)
    } catch { throw new Error('无法加密或保存联网搜索 API Key') }
  }
}
