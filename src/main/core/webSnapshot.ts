import { lookup } from 'node:dns/promises'
import { request as httpRequest, type IncomingMessage } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { BlockList, isIP } from 'node:net'
import { CHAT_ATTACHMENT_LIMITS as limits, checkAttachmentSize } from '../../shared/attachments'
import { MAX_SNAPSHOT_URLS, type SnapshotFailure, type SnapshotResult } from '../../shared/urlDetect'

const bodyLimit = 2 * 1024 * 1024
const textLimit = 40 * 1024
const toolTextLimit = 12 * 1024
const webTimeout = 12_000
const globalV6 = new BlockList()
globalV6.addSubnet('2000::', 3, 'ipv6')
const privateIPs = new BlockList()
for (const [ip, bits] of [
  ['0.0.0.0',8], ['10.0.0.0',8], ['100.64.0.0',10], ['127.0.0.0',8], ['169.254.0.0',16], ['172.16.0.0',12],
  ['192.0.0.0',24], ['192.0.2.0',24], ['192.31.196.0',24], ['192.52.193.0',24], ['192.88.99.0',24], ['192.175.48.0',24], ['192.168.0.0',16], ['198.18.0.0',15],
  ['168.63.129.16',32], ['198.51.100.0',24], ['203.0.113.0',24], ['224.0.0.0',3]
] as const) privateIPs.addSubnet(ip, bits, 'ipv4')
for (const [ip, bits] of [['2001::',23], ['2001:db8::',32], ['2002::',16], ['2620:4f:8000::',48], ['3fff::',20]] as const)
  privateIPs.addSubnet(ip, bits, 'ipv6')

function isPublic(ip: string) {
  const family = isIP(ip)
  if (family === 4) return !privateIPs.check(ip, 'ipv4')
  return family === 6 && globalV6.check(ip, 'ipv6') && !privateIPs.check(ip, 'ipv6')
}

export class SnapshotError extends Error {
  constructor(readonly reason: SnapshotFailure, message: string) { super(message) }
}

function parseUrl(raw: string, from?: URL) {
  let url: URL
  try { url = new URL(raw, from) } catch { throw new SnapshotError('invalid-url', '网址无效。') }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.href.length > 8192)
    throw new SnapshotError('invalid-url', '只支持不含登录凭据的 HTTP 或 HTTPS 网址。')
  return url
}

function hostOf(url: URL) { return url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '') }

async function addresses(host: string) {
  return (await lookup(host, { all: true, verbatim: true })).map(entry => entry.address)
}

async function publicAddresses(url: URL, signal: AbortSignal, resolveAddresses: typeof addresses) {
  const host = hostOf(url)
  if (!isIP(host) && (!host.includes('.') || /(?:^|\.)(?:localhost|local|internal|home\.arpa)$/i.test(host)))
    throw new SnapshotError('unsafe-address', '仅允许访问公网地址。')
  signal.throwIfAborted()
  const ips = isIP(host) ? [host] : await resolveAddresses(host)
  signal.throwIfAborted()
  if (!ips.length || !ips.every(isPublic)) throw new SnapshotError('unsafe-address', '网址解析到了受限地址。')
  return [...new Set(ips)]
}

/** Preflight the requested URL; a provider-hosted tool owns its subsequent connections and redirects. */
export async function validatePublicWebUrl(raw: string, signal: AbortSignal, resolveAddresses = addresses) {
  if (/[\x00-\x20\x7f]/.test(raw)) throw new SnapshotError('invalid-url', '网址不能包含空格或控制字符。')
  const url = parseUrl(raw)
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(5_000)])
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(new SnapshotError('unsafe-address', '网址公网地址校验未完成。'))
    if (deadline.aborted) return onAbort()
    deadline.addEventListener('abort', onAbort, { once: true })
    void publicAddresses(url, deadline, resolveAddresses).then(() => resolve(),
      () => reject(new SnapshotError('unsafe-address', '网址未通过公网地址校验。')))
      .finally(() => deadline.removeEventListener('abort', onAbort))
  })
  return url.href
}

export interface PublicWebRequest {
  method: 'GET' | 'POST'
  headers: Record<string, string>
  body?: string
}

// Connect directly to the checked address. Keep the original HTTP Host and TLS identity
// without letting the HTTP client resolve the name again or inherit a session/proxy.
function openPage(url: URL, ip: string, signal: AbortSignal, hasFallback: boolean, options?: PublicWebRequest): Promise<IncomingMessage> {
  const host = hostOf(url)
  const request = url.protocol === 'https:' ? httpsRequest : httpRequest
  return new Promise((resolve, reject) => {
    const req = request({ protocol: url.protocol, hostname: ip, port: url.port, path: url.pathname + url.search,
      ...(url.protocol === 'https:' && { rejectUnauthorized: true, ...(!isIP(host) && { servername: host }) }),
      method: options?.method ?? 'GET',
      headers: { Accept: 'text/html, text/plain, text/markdown, application/json', ...options?.headers, Host: url.host, 'Accept-Encoding': 'identity' },
      agent: false, signal }, resolve).on('error', reject)
    // Reserve time for another address if this TCP connection stalls. Once connected,
    // TLS, headers and body use the existing batch deadline.
    if (hasFallback) req.once('socket', socket => {
      if (!socket.connecting) return
      const timer = setTimeout(() => req.destroy(Object.assign(new Error('连接超时'), { code: 'ETIMEDOUT' })), 1000)
      socket.once('connect', () => clearTimeout(timer))
      req.once('close', () => clearTimeout(timer))
    })
    req.end(options?.body)
  })
}

const connectionErrors = new Set(['ENETUNREACH', 'EHOSTUNREACH', 'EADDRNOTAVAIL', 'ECONNREFUSED', 'ETIMEDOUT', 'ENETDOWN', 'EHOSTDOWN', 'ECONNRESET'])

export async function openPublicWeb(url: URL, signal: AbortSignal, io = network, options?: PublicWebRequest) {
  const checked = parseUrl(url.href)
  const ips = await publicAddresses(checked, signal, io.addresses)
  for (let i = 0; ; i++) {
    signal.throwIfAborted()
    // Avoid replaying a provider's billable POST after a partial response.
    const hasFallback = options?.method !== 'POST' && i + 1 < ips.length
    try {
      return options ? await io.openPage(checked, ips[i], signal, hasFallback, options) :
        await io.openPage(checked, ips[i], signal, hasFallback)
    } catch (error) {
      if (!hasFallback || !connectionErrors.has((error as NodeJS.ErrnoException)?.code ?? '')) throw error
    }
  }
}

export function decodeEntities(value: string) {
  const named: Record<string, string> = { amp:'&', lt:'<', gt:'>', quot:'"', apos:"'", nbsp:' ', ndash:'–', mdash:'—', hellip:'…' }
  return value.replace(/&(#x[\da-f]+|#\d+|\w{2,12});/gi, (original, key: string) => {
    if (!key.startsWith('#')) return named[key.toLowerCase()] ?? original
    const n = key[1].toLowerCase() === 'x' ? parseInt(key.slice(2), 16) : Number(key.slice(1))
    return n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : ''
  })
}

function htmlText(html: string) {
  const title = decodeEntities(/<title\b[^>]*>([^<]*)/i.exec(html)?.[1] ?? '').replace(/\s+/g, ' ').trim()
  const stripped = html.replace(/<!--[\s\S]*?(?:-->|$)/g, ' ').replace(
    /<(script|style|noscript|iframe|svg|head|nav|footer|template)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, ' ')
  const main = /<(article|main)\b[^>]*>([\s\S]*?)(?:<\/\1\s*>|$)/i.exec(stripped)?.[2] ?? stripped
  const body = decodeEntities(main.replace(/<\/?(?:p|div|br|li|section|article|h[1-6]|tr)\b[^>]*>/gi, '\n')
    .replace(/<[^<>]*>/g, ' ')).split(/\n+/).map(line => line.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n\n')
  const challenge = /^(?:just a moment|access denied|sign in|log in|login|captcha|security verification|登录|请先登录|安全验证|访问受限|验证码)(?:\b|\s|$|[丨|_-])/i
  if (challenge.test(title) || /(?:verify (?:that )?you are human|please (?:log|sign) in to (?:continue|view)|完成安全验证后继续访问|请先登录后(?:再)?查看|请完成验证码)/i.test(body.slice(0, 500)))
    throw new SnapshotError('auth-or-blocked', '网页要求登录或验证身份。')
  if (body.replace(/\s/g, '').length < 80) {
    if (/<script\b|(?:enable|开启|启用)\s*javascript|id=["'](?:app|root|__next)["']/i.test(html))
      throw new SnapshotError('script-rendered', '页面依赖脚本渲染，未能提取正文。')
    throw new SnapshotError('empty', '网页可读正文过短。')
  }
  return { title, body }
}

async function readPage(url: URL, signal: AbortSignal, io: PublicWebIo, contentLimit: number) {
  for (let hop = 0; ; hop++) {
    const response = await openPublicWeb(url, signal, io)
    try {
      const status = response.statusCode ?? 0
      if ([301,302,303,307,308].includes(status) && response.headers.location) {
        if (hop >= 5) throw new SnapshotError('redirect-limit', '网页重定向过多。')
        url = parseUrl(response.headers.location, url)
        continue
      }
      if ([401,403,407,412,429].includes(status)) throw new SnapshotError('auth-or-blocked', '网站限制访问（HTTP ' + status + '）。')
      if (status < 200 || status >= 300) throw new SnapshotError('http-error', '网页返回 HTTP ' + status + '。')
      const contentType = response.headers['content-type'] ?? ''
      const type = contentType.split(';')[0].trim().toLowerCase()
      if (!['text/html','text/plain','text/markdown','application/json'].includes(type) ||
          (response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity'))
        throw new SnapshotError('unsupported', '仅支持网页和文本资料。')
      const chunks: Buffer[] = []
      let size = 0, truncated = false
      for await (const part of response) {
        const bytes = Buffer.from(part)
        const keep = Math.min(bodyLimit - size, bytes.length)
        chunks.push(bytes.subarray(0, keep))
        size += keep
        if (keep < bytes.length) { truncated = true; break }
      }
      const charset = /charset\s*=\s*["']?([\w-]+)/i.exec(contentType)?.[1] ?? 'utf-8'
      let source: string
      try { source = new TextDecoder(charset).decode(Buffer.concat(chunks)) }
      catch { throw new SnapshotError('unsupported', '网页字符编码不受支持。') }
      if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(source)) throw new SnapshotError('unsupported', '响应含非文本数据。')
      const { title, body } = type === 'text/html' ? htmlText(source) : { title:'', body:source.trim() }
      if (!body) throw new SnapshotError('empty', '网页没有可读正文。')
      const bytes = Buffer.from(body)
      const marker = '\n\n[内容已截断]'
      truncated ||= bytes.length > contentLimit
      const text = truncated ? new TextDecoder().decode(bytes.subarray(0, contentLimit - Buffer.byteLength(marker)), {stream:true}) + marker : body
      return { url, title: title.slice(0, 300), text, truncated, fetchedAt: new Date().toISOString() }
    } finally { response.destroy() }
  }
}

const network = { addresses, openPage }
export type PublicWebIo = typeof network

/** Includes DNS latency in the deadline and aborts the pinned request on cancellation. */
export async function withWebTimeout<T>(signal: AbortSignal, timeout: number, run: (bounded: AbortSignal) => Promise<T>) {
  signal.throwIfAborted()
  const controller = new AbortController()
  const bounded = AbortSignal.any([signal, controller.signal])
  const timer = setTimeout(() => controller.abort(new SnapshotError('timeout', '公网请求超时。')), timeout)
  let cancel: () => void = () => {}
  try {
    const stopped = new Promise<never>((_, reject) => {
      cancel = () => reject(bounded.reason)
      bounded.addEventListener('abort', cancel, { once: true })
    })
    return await Promise.race([stopped, run(bounded)])
  } finally {
    clearTimeout(timer)
    bounded.removeEventListener('abort', cancel)
  }
}

export async function fetchPublicWebText(raw: string, signal: AbortSignal, io = network) {
  const source = parseUrl(raw)
  const page = await withWebTimeout(signal, webTimeout, bounded => readPage(source, bounded, io, toolTextLimit))
  return { title: page.title || '网页', sourceUrl: source.href, finalUrl: page.url.href, text: page.text,
    fetchedAt: page.fetchedAt, truncated: page.truncated }
}

export async function fetchUrlSnapshots(raw: string[], count: number, usedBytes: number, io = network): Promise<SnapshotResult[]> {
  if (!Array.isArray(raw) || raw.length > MAX_SNAPSHOT_URLS || raw.some(u => typeof u !== 'string' || u.length > 8192) ||
      !Number.isSafeInteger(count) || count < 0 || count > limits.count ||
      !Number.isSafeInteger(usedBytes) || usedBytes < 0 || usedBytes > limits.totalBytes)
    throw new Error('网页抓取数量或附件参数无效')
  const results: SnapshotResult[] = []
  const expiresAt = Date.now() + webTimeout
  for (const url of new Set(raw)) {
    let timer: ReturnType<typeof setTimeout> | undefined
    const controller = new AbortController()
    try {
      if (count >= limits.count || usedBytes >= limits.totalBytes) throw new SnapshotError('attachment-limit', '当前附件已达上限。')
      const remainingMs = expiresAt - Date.now()
      if (remainingMs <= 0) throw new SnapshotError('timeout', '本次抓取已超时。')
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(new SnapshotError('timeout', '抓取网页超时。')) }, remainingMs)
      })
      const page = await Promise.race([deadline, readPage(parseUrl(url), controller.signal, io, textLimit)])
      const header = '# ' + (page.title || '网页快照') + '\n\n来源 URL：' + url +
        (page.url.href === url ? '' : '\n最终 URL：' + page.url.href) + '\n抓取时间（UTC）：' + page.fetchedAt
      const name = '网页快照-' + hostOf(page.url).replace(/[^a-z0-9.-]/gi, '-').slice(0, 100) + '-' + (count + 1) + '.md'
      const attachment = { name, mimeType: 'text/markdown', data: Buffer.from(header + '\n\n' + page.text + '\n') }
      try { checkAttachmentSize(attachment.data.length, limits.totalBytes - usedBytes) }
      catch { throw new SnapshotError('attachment-limit', '快照超过剩余附件容量。') }
      usedBytes += attachment.data.length
      count++
      results.push({ url, ok:true, attachment })
    } catch (err) {
      const failure = err instanceof SnapshotError ? err : new SnapshotError('network', '无法连接网站或读取响应。')
      results.push({ url, ok:false, reason:failure.reason, message:failure.message })
    } finally { clearTimeout(timer) }
  }
  return results
}
