import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { WebSearchKeyStore } from './webSearchKeys'

it('stores only OS-encrypted data, exposes status without decrypting, and supports removing keys', () => {
  const dir = mkdtempSync(join(tmpdir(), 'baton-web-search-keys-'))
  const testKey = 'synthetic-search-key'
  const encryption = {
    isEncryptionAvailable: vi.fn(() => true),
    encryptString: vi.fn(() => Buffer.from([13,0,2,255])),
    decryptString: vi.fn(() => testKey)
  }
  try {
    const keys = new WebSearchKeyStore(dir, encryption)
    expect(keys.status()).toEqual({ tavily:false, brave:false })
    keys.set('brave', ' ' + testKey + ' ')
    expect(encryption.encryptString).toHaveBeenCalledExactlyOnceWith(testKey)
    expect(readFileSync(join(dir,'web-search-keys.json'),'utf8')).not.toContain(testKey)
    const reopened = new WebSearchKeyStore(dir, encryption)
    expect(reopened.status()).toEqual({ tavily:false, brave:true })
    expect(encryption.decryptString).not.toHaveBeenCalled()
    expect(reopened.get('tavily')).toBeUndefined()
    expect(reopened.get('brave')).toBe(testKey)
    expect(encryption.decryptString).toHaveBeenCalledExactlyOnceWith(Buffer.from([13,0,2,255]))

    encryption.isEncryptionAvailable.mockReturnValue(false)
    expect(() => reopened.get('brave')).toThrow('无法解锁联网搜索 API Key')
    expect(() => reopened.set('tavily', testKey)).toThrow('无法加密或保存联网搜索 API Key')
    expect(() => reopened.set('tavily', 'abc\nxyz')).toThrow('格式无效')
    reopened.set('brave', null)
    expect(new WebSearchKeyStore(dir, encryption).status()).toEqual({ tavily:false, brave:false })
  } finally { rmSync(dir, { recursive:true, force:true }) }
})
