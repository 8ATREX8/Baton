import { readdirSync, readFileSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { AgentEvent, ModelConnection } from '../../../shared/types'
import { parseBlocks, parseInline, imageSource } from '../../../shared/markdown'
import { apiRun, imageLines } from './httpApi'

// fetch is replaced, so these cases send nothing over the network and start no process.
const connection = (protocol: 'openai-api' | 'anthropic-api'): ModelConnection => ({
  id: 'fixture', name: '测试', provider: 'fixture', protocol, baseUrl: 'http://127.0.0.1:9/v1', tierCount: 1, models: []
})
const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').toString('base64')

afterEach(() => vi.unstubAllGlobals())

async function reply(protocol: 'openai-api' | 'anthropic-api', body: object, schema?: object) {
  const fetch = vi.fn(async () => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } }))
  vi.stubGlobal('fetch', fetch)
  const events: AgentEvent[] = []
  const run = apiRun(connection(protocol), 'test-key', 'demo', '.', '画一只猫', schema, AbortSignal.timeout(5000), e => events.push(e))
  return { run, events, fetch }
}
const texts = (events: AgentEvent[]) => events.flatMap(e => e.kind === 'text' ? [e.text] : [])

it('accepts an OpenAI-compatible reply that returns only an image and says the original was not saved', async () => {
  const { run, events, fetch } = await reply('openai-api', { choices: [{ finish_reason: 'stop', message: {
    role: 'assistant', content: null, images: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,' + png } }]
  } }] })
  await expect(run).resolves.toBeUndefined()
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(texts(events)).toEqual(['![模型返回的图片 1（PNG，16 B）](baton:unsaved-image)'])
  const [part] = parseInline(texts(events)[0])
  expect(part).toEqual({ image: '模型返回的图片 1（PNG，16 B）', url: 'baton:unsaved-image' })
  expect(imageSource('baton:unsaved-image').kind).toBe('unsaved')
  // Inline bytes never reach the answer text that is replayed as conversation history.
  expect(texts(events)[0]).not.toContain(png)
})

it('reads text parts and image parts from array content, keeping hosted image addresses visible but unfetched', async () => {
  const { run, events, fetch } = await reply('openai-api', { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: [
    { type: 'text', text: '这是草图：' },
    { type: 'image_url', image_url: { url: 'https://cdn.example.test/cat.png' } },
    { type: 'output_image', b64_json: png, mime_type: 'image/webp' }
  ] } }] })
  await run
  expect(fetch).toHaveBeenCalledTimes(1)
  const [text] = texts(events)
  expect(text).toBe('这是草图：\n\n![模型返回的图片 1](<https://cdn.example.test/cat.png>)\n\n![模型返回的图片 2（WEBP，16 B）](baton:unsaved-image)')
  const images = parseBlocks(text).flatMap(b => b.kind === 'para' ? parseInline(b.text) : []).filter(p => typeof p === 'object' && 'image' in p)
  expect(images.map(p => imageSource((p as { url: string }).url).kind)).toEqual(['remote', 'unsaved'])
})

it('accepts an Anthropic reply whose only content block is an image', async () => {
  const { run, events } = await reply('anthropic-api', { stop_reason: 'end_turn', content: [
    { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: png } }
  ] })
  await run
  expect(texts(events)).toEqual(['![模型返回的图片 1（JPEG，16 B）](baton:unsaved-image)'])
})

it('still reports a reply with neither text nor images, and an image cannot stand in for a structured answer', async () => {
  const empty = await reply('openai-api', { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: [] } }] })
  await expect(empty.run).rejects.toThrow('模型未返回答案')
  const schema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] }
  const structured = await reply('anthropic-api', { stop_reason: 'end_turn', content: [
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png } }
  ] }, schema)
  await expect(structured.run).rejects.toThrow()
})

it('labels images by type and size and refuses to turn unusual addresses into links', () => {
  expect(imageLines([{ mimeType: 'image/png', bytes: 3 * 1024 * 1024 }, { url: 'sandbox:/mnt/data/a.png' }, { url: 'https://x.test/a b.png' }, {}]))
    .toBe(['![模型返回的图片 1（PNG，3.0 MiB）](baton:unsaved-image)', '![模型返回的图片 2](baton:unsaved-image)',
      '![模型返回的图片 3](baton:unsaved-image)', '![模型返回的图片 4](baton:unsaved-image)'].join('\n\n'))
})

it('saves returned image bytes for a chat turn under .baton-outputs and points the answer there', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'http-images-'))
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: [
    { type: 'text', text: '画好了' },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,' + png } },
    // Bytes that are not an image stay unsaved, whatever type they claim.
    { type: 'output_image', b64_json: Buffer.from('<script>').toString('base64'), mime_type: 'image/png' }
  ] } }] })))
  const events: AgentEvent[] = []
  await apiRun(connection('openai-api'), 'k', 'demo', cwd, '画一只猫', undefined, AbortSignal.timeout(5000), e => events.push(e),
    undefined, undefined, 'plan', undefined, true)
  const saved = readdirSync(join(cwd, '.baton-outputs'))
  expect(saved).toHaveLength(1)
  expect(saved[0]).toMatch(/^model-image-[0-9a-f]{8}\.png$/)
  expect(readFileSync(join(cwd, '.baton-outputs', saved[0]))).toEqual(Buffer.from(png, 'base64'))
  expect(texts(events)).toEqual(['画好了\n\n![模型返回的图片 1](<.baton-outputs/' + saved[0] + '>)\n\n![模型返回的图片 2（PNG，8 B）](baton:unsaved-image)'])
  expect(imageSource('.baton-outputs/' + saved[0])).toEqual({ kind: 'local', path: '.baton-outputs/' + saved[0] })
})
