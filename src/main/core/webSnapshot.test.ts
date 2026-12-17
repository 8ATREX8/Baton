import { EventEmitter } from 'node:events'
import type { RequestOptions } from 'node:https'
import { Readable } from 'node:stream'
import type { IncomingMessage } from 'node:http'
import { describe, expect, it, vi } from 'vitest'
import { fetchUrlSnapshots } from './webSnapshot'

const wire = vi.hoisted(() => ({ lookup:vi.fn(), request:vi.fn() }))
vi.mock('node:dns/promises', async actual => ({ ...await actual<typeof import('node:dns/promises')>(), lookup:wire.lookup }))
vi.mock('node:https', async actual => ({ ...await actual<typeof import('node:https')>(), request:wire.request }))

const url = 'https://docs.example/start'
function response(content: string | Buffer, type = 'text/html', statusCode = 200, location?: string) {
  return Object.assign(Readable.from([Buffer.from(content)]), {statusCode, headers:{'content-type':type, location}}) as IncomingMessage
}
function fake() {
  return {addresses:vi.fn(async (_host: string) => ['8.8.8.8']),
    openPage:vi.fn(async (_url: URL, _ip: string, _signal: AbortSignal) => response('测试正文','text/plain'))}
}

it('reads the main article, title, original URL and UTC time; ignores executable and navigation text', async () => {
  const io = fake()
  io.openPage.mockResolvedValue(response('<head><title>A &amp; B</title></head><nav>NOISE</nav><main><p>正文 &gt; ' +
    '正文'.repeat(65) + '</p><script>NOISE</script><iframe>NOISE</iframe><svg>NOISE</svg><style>NOISE</style></main>'))
  const [row] = await fetchUrlSnapshots([url,url],0,0,io)
  expect(io.openPage).toHaveBeenCalledTimes(1)
  expect(io.openPage).toHaveBeenCalledWith(new URL(url),'8.8.8.8',expect.anything(),false)
  expect(row).toMatchObject({ok:true, attachment:{name:'网页快照-docs.example-1.md',mimeType:'text/markdown'}})
  if (!row.ok) throw Error(row.message)
  const md = Buffer.from(row.attachment.data).toString()
  expect(md).toContain('# A & B')
  expect(md).toContain('来源 URL：' + url)
  expect(md).toMatch(/抓取时间（UTC）：\S+Z/)
  expect(md).toContain('正文 >')
  expect(md).not.toContain('NOISE')
})

it.each(['text/plain','text/markdown','application/json'])('includes UTF-8 %s unchanged', async type => {
  const io = fake(), source = type === 'application/json' ? '{"文":"😀"}' : '中文 **正文**\n下一行 😀'
  io.openPage.mockResolvedValue(response(source,type))
  const [row] = await fetchUrlSnapshots([url],1,0,io)
  expect(row.ok && Buffer.from(row.attachment.data).toString().endsWith(source+'\n')).toBe(true)
})
it.each([
  [200,'text/html','<div id="app"></div><noscript>开启 JavaScript</noscript><script src="/app.js"></script>','script-rendered'],
  [200,'text/html','<p>短页</p>','empty'],
  [200,'text/html','<title>Just a moment...</title><article>'+'Wait. '.repeat(50)+'</article>','auth-or-blocked'],
  [403,'text/html','请登录','auth-or-blocked'],[412,'text/html','拦截','auth-or-blocked'],
  [404,'text/plain','missing','http-error'],[200,'application/pdf','%PDF-','unsupported']
] as const)('reports %i %s %s', async (status,type,body,reason) => {
  const io = fake()
  io.openPage.mockResolvedValue(response(body,type,status))
  expect(await fetchUrlSnapshots([url],0,0,io)).toMatchObject([{ok:false, reason}])
})

describe('public connections only', () => {
  it('uses the next checked address when IPv6 is unreachable, without resolving the host again', async () => {
    const io = fake()
    const ipv6 = '2606:4700:4700::1111'
    io.addresses.mockResolvedValue([ipv6, ipv6, '1.1.1.1'])
    io.openPage.mockRejectedValueOnce(Object.assign(new Error('unreachable'), { code: 'ENETUNREACH' }))
    expect(await fetchUrlSnapshots([url],0,0,io)).toMatchObject([{ok:true}])
    expect(io.addresses).toHaveBeenCalledTimes(1)
    expect(io.openPage.mock.calls.map(([target, ip]) => [target.href, ip])).toEqual([[url, ipv6], [url, '1.1.1.1']])
  })
  it.each(['TLS', 'HTTP'])('does not try another IP after a %s rejection', async failure => {
    const io = fake()
    io.addresses.mockResolvedValue(['1.1.1.1','8.8.8.8'])
    if (failure === 'TLS') io.openPage.mockRejectedValueOnce(Object.assign(new Error('certificate'), { code: 'CERT_HAS_EXPIRED' }))
    else io.openPage.mockResolvedValueOnce(response('denied','text/html',403))
    expect(await fetchUrlSnapshots([url],0,0,io)).toMatchObject([{ok:false,reason:failure === 'TLS' ? 'network' : 'auth-or-blocked'}])
    expect(io.openPage).toHaveBeenCalledTimes(1)
  })
  it.each(['127.0.0.1','10.1.2.3','192.168.1.1','169.254.0.1','172.31.0.1','0.0.0.0','198.51.100.1','[::1]',
    '[fc00::1]','[fe80::1]','[2::1]','[300::1]','[::ffff:127.0.0.1]','[2001:db8::2]','localhost'])('rejects %s before connecting', async host => {
    const io = fake()
    expect(await fetchUrlSnapshots(['http://'+host+'/'],0,0,io)).toMatchObject([{ok:false,reason:'unsafe-address'}])
    expect(io.openPage).not.toHaveBeenCalled()
  })
  it.each(['data:text/plain,hello','file:///notes.txt','javascript:void(0)','https://user:password@docs.example/'])('rejects invalid source',async raw => {
    const io = fake()
    expect(await fetchUrlSnapshots([raw],0,0,io)).toMatchObject([{ok:false,reason:'invalid-url'}])
    expect(io.addresses).not.toHaveBeenCalled()
  })
  it('checks every resolved address on every redirect, including a repeated hostname', async () => {
    const io = fake()
    io.addresses.mockResolvedValueOnce(['8.8.8.8']).mockResolvedValueOnce(['8.8.8.8','10.0.0.1'])
    io.openPage.mockResolvedValueOnce(response('','text/html',302,'/moved'))
    expect(await fetchUrlSnapshots([url],0,0,io)).toMatchObject([{ok:false,reason:'unsafe-address'}])
    expect(io.addresses).toHaveBeenCalledTimes(2)
    expect(io.openPage).toHaveBeenCalledTimes(1)
  })
  it('stops after five redirects',async () => {
    const io = fake()
    io.openPage.mockImplementation(async () => response('','text/plain',307,'/next'))
    expect(await fetchUrlSnapshots([url],0,0,io)).toMatchObject([{ok:false,reason:'redirect-limit'}])
    expect(io.openPage).toHaveBeenCalledTimes(6)
  })
})
it('caps raw and extracted data without breaking UTF-8 characters',async () => {
  const io = fake()
  io.openPage.mockResolvedValue(response('图'.repeat(750_000),'text/plain'))
  const [row] = await fetchUrlSnapshots([url],0,0,io)
  if (!row.ok) throw new Error(row.message)
  const body = Buffer.from(row.attachment.data).toString().split('Z\n\n')[1].trimEnd()
  expect(body).toMatch(/^图+\n\n\[内容已截断\]$/)
  expect(Buffer.byteLength(body)).toBeLessThanOrEqual(40*1024)
})
it('enforces count and remaining attachment bytes',async () => {
  const io = fake()
  await expect(fetchUrlSnapshots(Array(4).fill(url),0,0,io)).rejects.toThrow()
  expect(await fetchUrlSnapshots([url],8,0,io)).toMatchObject([{reason:'attachment-limit'}])
  expect(io.openPage).not.toHaveBeenCalled()
  expect(await fetchUrlSnapshots([url],0,16*1024*1024-1,io)).toMatchObject([{reason:'attachment-limit'}])
})
it('times out even when DNS has not returned',async () => {
  vi.useFakeTimers()
  try {
    const io = fake()
    io.addresses.mockReturnValue(new Promise(() => {}))
    const result = fetchUrlSnapshots([url],0,0,io)
    await vi.advanceTimersByTimeAsync(12_000)
    expect(await result).toMatchObject([{reason:'timeout'}])
    expect(io.openPage).not.toHaveBeenCalled()
  } finally { vi.useRealTimers() }
})

it('abandons a stalled first TCP connection while preserving the original host and TLS identity on the second', async () => {
  vi.useFakeTimers()
  try {
    const ips = ['2606:4700:4700::1111','1.1.1.1']
    wire.lookup.mockResolvedValueOnce(ips.map((address, i) => ({address, family:i ? 4 : 6})))
    const socket = Object.assign(new EventEmitter(), {connecting:true})
    const stalled = Object.assign(new EventEmitter(), {
      end:() => stalled.emit('socket',socket),
      destroy:(err:Error) => { stalled.emit('error',err); stalled.emit('close') }
    })
    wire.request.mockImplementationOnce(() => stalled).mockImplementationOnce((_opts, receive) =>
      Object.assign(new EventEmitter(), {end:() => receive(response('fallback','text/plain'))}))
    const result = fetchUrlSnapshots([url],0,0)
    await vi.advanceTimersByTimeAsync(1000)
    expect(await result).toMatchObject([{ok:true}])
    expect(wire.lookup).toHaveBeenCalledTimes(1)
    expect(wire.request.mock.calls.map(([opts]) => [opts.hostname,opts.servername,opts.headers.Host]))
      .toEqual(ips.map(ip => [ip,'docs.example','docs.example']))
  } finally { vi.useRealTimers(); wire.lookup.mockClear(); wire.request.mockClear() }
})

it('uses the validated IP at the actual HTTP client boundary with the original TLS identity and no credentials',async () => {
  wire.lookup.mockResolvedValueOnce([{address:'1.1.1.1',family:4}])
  wire.request.mockImplementation((_options: RequestOptions, receive: (res: IncomingMessage) => void) =>
    Object.assign(new EventEmitter(), {end:() => receive(response('reference','text/plain'))}))
  const [result] = await fetchUrlSnapshots(['https://docs.example:8443/doc?q=1#section'],0,0)
  expect(result.ok).toBe(true)
  expect(wire.lookup).toHaveBeenCalledTimes(1)
  expect(wire.request).toHaveBeenCalledTimes(1)
  const [options] = wire.request.mock.calls[0]
  expect(options).toMatchObject({hostname:'1.1.1.1',port:'8443',path:'/doc?q=1',servername:'docs.example',agent:false})
  expect(options.headers).toEqual({Host:'docs.example:8443',Accept:expect.any(String),'Accept-Encoding':'identity'})
  expect(options.auth).toBeUndefined()
})
