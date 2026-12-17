import { msg } from './locale'
import type { WebSearchKeyProvider, WebSearchSettings } from './types'

export const webSearchKeyProviders = ['tavily', 'brave'] as const
export const isWebSearchKeyProvider = (value: unknown): value is WebSearchKeyProvider =>
  value === 'tavily' || value === 'brave'

export const webSearchEndpoints = {
  auto: 'https://lite.duckduckgo.com/lite/',
  tavily: 'https://api.tavily.com/search',
  brave: 'https://api.search.brave.com/res/v1/web/search'
} as const

/** Only these two fields may enter the settings file. Credentials have a separate OS-encrypted store. */
export function validateWebSearchSettings(value: unknown): WebSearchSettings | undefined {
  if (value === undefined) return
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(msg('联网搜索设置无效'))
  const { provider, baseUrl } = value as Record<string, unknown>
  if (provider !== 'auto' && provider !== 'searxng' && !isWebSearchKeyProvider(provider))
    throw new Error(msg('联网搜索提供方无效'))
  if (provider === 'auto') {
    if (baseUrl !== undefined) throw new Error(msg('自动搜索使用固定的公开入口'))
    return { provider }
  }
  if (baseUrl === undefined && provider !== 'searxng') return { provider }
  if (typeof baseUrl !== 'string' || baseUrl.length > 2048 || /[\x00-\x20\x7f]/.test(baseUrl))
    throw new Error(msg('请输入有效的联网搜索地址'))
  let url: URL
  try { url = new URL(baseUrl) }
  catch { throw new Error(msg('请输入有效的联网搜索地址')) }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash)
    throw new Error(msg('搜索服务地址须为无凭据、查询参数或片段的 HTTP(S) 地址'))
  if (provider !== 'searxng') {
    const official = new URL(webSearchEndpoints[provider])
    if (url.origin !== official.origin || (url.pathname !== '/' && url.pathname !== official.pathname))
      throw new Error(msg('此搜索提供方只接受官方 HTTPS 地址'))
  }
  return { provider, baseUrl: url.href }
}
