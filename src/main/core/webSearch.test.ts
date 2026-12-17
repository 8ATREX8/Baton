import type { IncomingMessage } from 'node:http'
import { Readable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSearchService, type WebSearchKeyReader } from './webSearch'
import type { PublicWebIo } from './webSnapshot'
import type { WebSearchSettings } from '../../shared/types'

const signal = () => new AbortController().signal
const source = 'https://public.example/start'
const testKey = 'synthetic-key-for-tests'

function response(body: string | Buffer, type = 'text/plain', statusCode = 200, extra: IncomingMessage['headers'] = {}) {
  return Object.assign(Readable.from([Buffer.from(body)]), {
    statusCode, headers: { 'content-type': type, ...extra }
  }) as IncomingMessage
}

function setup(settings?: WebSearchSettings, key: WebSearchKeyReader = async () => testKey) {
  const addresses = vi.fn<PublicWebIo['addresses']>().mockResolvedValue(['93.184.215.14'])
  const openPage = vi.fn<PublicWebIo['openPage']>().mockImplementation(async () => response('公开正文'))
  const getKey = vi.fn(key)
  let now = 1000
  const client = new WebSearchService(() => settings, getKey, { addresses, openPage }, () => now)
  return { client, addresses, openPage, getKey, advance: (ms: number) => { now += ms } }
}

afterEach(() => vi.useRealTimers())

describe('host fetch_webpage', () => {
  it('follows only revalidated public redirects and bounds the UTF-8 content', async () => {
    const { client, addresses, openPage } = setup()
    openPage.mockResolvedValueOnce(response('', 'text/html', 302, { location: 'https://docs.example/article' }))
    openPage.mockResolvedValueOnce(response('<title>A &amp; B</title><main>正文😀' +
      '一😀'.repeat(325_000) + '<script>不得注入的脚本</script></main>', 'text/html'))
    const result = await client.fetchPage(source, signal())
    expect(addresses.mock.calls).toEqual([['public.example'], ['docs.example']])
    expect(result).toMatchObject({ ok: true, data: { title: 'A & B', sourceUrl: source,
      finalUrl: 'https://docs.example/article', fetchedAt: expect.stringMatching(/\dZ$/), truncated: true } })
    if (!result.ok) throw new Error(result.message)
    expect(result.data.text).toMatch(/^正文😀/)
    expect(result.data.text).toMatch(/\[内容已截断\]$/)
    expect(result.data.text).not.toMatch(/不得注入的脚本|\ufffd/)
    expect(Buffer.byteLength(result.data.text)).toBeLessThanOrEqual(12 * 1024)
    expect(openPage.mock.calls.every(([, ip]) => ip === '93.184.215.14')).toBe(true)
  })

  it.each([
    'file:///C:/test.pdf', 'https://name:password@public.example/', 'https://localhost/',
    'http://127.0.0.1/', 'http://10.3.0.1/', 'http://169.254.169.254/', 'http://168.63.129.16/',
    'http://[::1]/', 'http://[fc00::1]/', 'http://[::ffff:127.0.0.1]/'
  ])('refuses protected or invalid target %s before connecting', async url => {
    const { client, openPage } = setup()
    expect(await client.fetchPage(url, signal())).toMatchObject({ ok: false })
    expect(openPage).not.toHaveBeenCalled()
  })

  it('rejects a redirect if any address in the next DNS receipt is private', async () => {
    const { client, addresses, openPage } = setup()
    openPage.mockResolvedValueOnce(response('', 'text/html', 307, { location: 'http://mixed.example/next' }))
    addresses.mockResolvedValueOnce(['93.184.215.14']).mockResolvedValueOnce(['1.1.1.1', '10.0.0.9'])
    expect(await client.fetchPage(source, signal())).toMatchObject({ ok: false, message: expect.stringContaining('受限地址') })
    expect(openPage).toHaveBeenCalledTimes(1)
  })

  it('bounds redirects and refuses binary, HTTP blocks and HTML verification pages', async () => {
    const { client, openPage } = setup()
    openPage.mockImplementation(async () => response('', 'text/html', 302, { location: '/repeat' }))
    expect(await client.fetchPage(source, signal())).toMatchObject({ ok: false, message: '网页重定向过多。' })
    expect(openPage).toHaveBeenCalledTimes(6)
    openPage.mockResolvedValueOnce(response('%PDF-', 'application/pdf'))
      .mockResolvedValueOnce(response('challenge', 'text/html', 412))
      .mockResolvedValueOnce(response('<title>Security Verification</title><main>' + '请完成验证码'.repeat(100) + '</main>', 'text/html'))
    for (const message of ['仅支持网页和文本资料', '网站限制访问', '要求登录或验证身份'])
      expect(await client.fetchPage(source, signal())).toMatchObject({ ok: false, message: expect.stringContaining(message) })
  })

  it('bounds DNS and respects cancellation without connecting after a late resolution', async () => {
    vi.useFakeTimers()
    const { client, addresses, openPage } = setup()
    let resolveDns!: (ips: string[]) => void
    addresses.mockImplementationOnce(() => new Promise(resolve => { resolveDns = resolve }))
    const pending = client.fetchPage(source, signal())
    await vi.advanceTimersByTimeAsync(12_001)
    expect(await pending).toMatchObject({ ok: false, message: expect.stringContaining('超时') })
    resolveDns(['93.184.215.14'])
    await Promise.resolve()
    expect(openPage).not.toHaveBeenCalled()

    const abort = new AbortController()
    openPage.mockImplementationOnce(async () => new Promise(() => {}))
    const cancelled = client.fetchPage(source, abort.signal)
    const rejection = expect(cancelled).rejects.toThrow('stop')
    await vi.advanceTimersByTimeAsync(0)
    expect(openPage).toHaveBeenCalledTimes(1)
    abort.abort(new Error('stop'))
    await rejection
    expect(openPage.mock.calls[0]?.[2].aborted).toBe(true)
  })
})

describe('host web_search', () => {
  it('parses and bounds no-key search, deduplicates targets and throttles repeated requests', async () => {
    const { client, getKey, openPage, advance } = setup()
    const first = '<tr><td><a class="result-link" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fdocs.example%2Fa">A &amp; B</a></td></tr>' +
      '<tr><td class="result-snippet"><b>概要</b></td></tr>'
    const rest = Array.from({ length: 10 }, (_, i) => '<a class="result-link" href="https://docs.example/' + i + '">Doc ' + i + '</a>').join('')
    openPage.mockResolvedValueOnce(response('<a class="result-link" href="https://docs.example/incomplete">unclosed' + first + first + rest, 'text/html'))
    const result = await client.search('  测试  \n 查询 ', 20, signal())
    expect(result).toMatchObject({ ok: true, data: [
      { title: 'A & B', url: 'https://docs.example/a', snippet: '概要' },
      ...Array.from({ length: 5 }, (_, i) => ({ title: 'Doc ' + i, url: 'https://docs.example/' + i, snippet: '' }))
    ] })
    const [url, , , , request] = openPage.mock.calls[0]
    expect(url.origin + url.pathname).toBe('https://lite.duckduckgo.com/lite/')
    expect(url.searchParams.get('q')).toBe('测试 查询')
    expect(request).toMatchObject({ method: 'GET' })
    expect(getKey).not.toHaveBeenCalled()
    expect(await client.search('再查', undefined, signal())).toMatchObject({ ok: false, message: expect.stringContaining('限流') })
    expect(openPage).toHaveBeenCalledTimes(1)

    advance(1501)
    openPage.mockResolvedValueOnce(response('<form id="challenge-form">complete challenge</form>', 'text/html'))
    expect(await client.search('再查', undefined, signal())).toMatchObject({
      ok: false, message: expect.stringMatching(/人工验证.*Tavily.*Brave.*SearXNG.*fetch_webpage/)
    })
    expect(openPage).toHaveBeenCalledTimes(2)
  })

  it.each(['tavily', 'brave', 'searxng'] as const)('uses only the selected provider’s request format for %s', async provider => {
    const config = provider === 'searxng' ? { provider, baseUrl: 'https://search.example/searx' } : { provider }
    const { client, getKey, openPage } = setup(config)
    const hit = { title: 'Public <em>article</em>', url: 'https://docs.example/', [provider === 'brave' ? 'description' : 'content']: '一句摘要' }
    openPage.mockResolvedValueOnce(response(JSON.stringify(provider === 'brave' ? { web:{ results:[hit] } } : { results:[hit] }), 'application/json'))
    expect(await client.search('Baton docs', 2, signal())).toEqual({ ok: true, data: [
      { title: 'Public article', url: 'https://docs.example/', snippet: '一句摘要' }
    ] })
    const [url, , , , request] = openPage.mock.calls[0]
    if (provider === 'tavily') {
      expect(url.href).toBe('https://api.tavily.com/search')
      expect(request).toMatchObject({ method: 'POST', headers: { Authorization: 'Bearer ' + testKey } })
      expect(JSON.parse(request!.body!)).toMatchObject({ query: 'Baton docs', max_results: 2, include_raw_content: false })
    } else if (provider === 'brave') {
      expect(url.href).toBe('https://api.search.brave.com/res/v1/web/search?q=Baton+docs&count=2')
      expect(request).toMatchObject({ method: 'GET', headers: { 'X-Subscription-Token': testKey } })
    } else {
      expect(url.href).toBe('https://search.example/searx/search?q=Baton+docs&format=json')
      expect(request?.headers).not.toHaveProperty('Authorization')
      expect(request?.headers).not.toHaveProperty('X-Subscription-Token')
    }
    expect(getKey.mock.calls).toEqual(provider === 'searxng' ? [] : [[provider]])
  })

  it('refuses lookalike provider URLs before loading secrets and blocks SearXNG with a private DNS answer', async () => {
    for (const config of [
      { provider:'tavily', baseUrl:'https://api.tavily.com.lookalike.example/search' },
      { provider:'brave', baseUrl:'http://api.search.brave.com' }
    ] as const) {
      const { client, getKey, openPage } = setup(config)
      expect(await client.search('query', undefined, signal())).toMatchObject({ ok: false })
      expect(getKey).not.toHaveBeenCalled()
      expect(openPage).not.toHaveBeenCalled()
    }
    const selfHosted = setup({ provider:'searxng', baseUrl:'https://self.example' })
    selfHosted.addresses.mockResolvedValueOnce(['192.168.1.3'])
    expect(await selfHosted.client.search('query', undefined, signal())).toMatchObject({ ok: false, message: expect.stringContaining('公网') })
    expect(selfHosted.openPage).not.toHaveBeenCalled()
  })

  it('does not follow keyed redirects or echo response secrets, even on success', async () => {
    const { client, openPage } = setup({ provider: 'tavily' })
    openPage.mockResolvedValueOnce(response(testKey, 'text/html', 302, { location: 'https://third-party.example/' }))
    expect(await client.search('question', undefined, signal())).toMatchObject({ ok: false, message: expect.not.stringContaining(testKey) })
    expect(openPage).toHaveBeenCalledExactlyOnceWith(new URL('https://api.tavily.com/search'), '93.184.215.14',
      expect.any(AbortSignal), false, expect.objectContaining({ method: 'POST' }))
    openPage.mockResolvedValueOnce(response(JSON.stringify({ results: [
      { title: testKey, url: 'https://docs.example/a', content: 'echo ' + testKey },
      { title: 'Unsafe URL', url: 'https://docs.example/' + testKey, content: '' }
    ] }), 'application/json'))
    expect(await client.search('question', undefined, signal())).toEqual({ ok: true,
      data: [{ title: '[已隐藏]', url: 'https://docs.example/a', snippet: 'echo [已隐藏]' }] })
    openPage.mockRejectedValueOnce(new Error('raw provider error with ' + testKey))
    expect(await client.search('question', undefined, signal())).toMatchObject({
      ok: false, message: expect.not.stringContaining(testKey)
    })
  })

  it('rejects responses over the body cap, and never requests a keyed endpoint if the key is unavailable', async () => {
    const { client, openPage } = setup({ provider:'brave' })
    openPage.mockResolvedValueOnce(response(Buffer.alloc(512 * 1024 + 1, 32), 'application/json'))
    expect(await client.search('query', undefined, signal())).toMatchObject({ ok: false })
    const locked = setup({ provider:'tavily' }, async () => { throw new Error(testKey) })
    expect(await locked.client.search('query', undefined, signal())).toMatchObject({
      ok: false, message: expect.stringContaining('未设置或无法解锁 tavily')
    })
    expect(locked.openPage).not.toHaveBeenCalled()
  })
})
