// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import Markdown from './Markdown'
import { highlight } from './codeHighlight'
import { parseBlocks } from '../../shared/markdown'

vi.mock('./codeHighlight', async original => {
  const module = await original<typeof import('./codeHighlight')>()
  return { ...module, highlight: vi.fn(module.highlight) }
})
vi.mock('../../shared/markdown', async original => {
  const module = await original<typeof import('../../shared/markdown')>()
  return { ...module, parseBlocks: vi.fn(module.parseBlocks) }
})

it('does not parse a stable answer on parent edits or re-highlight finished code on stream updates', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const source = '```ts\nconst done = true\n```\n\n'
  const render = (body: string, draft: string) => act(async () => {
    root.render(<><output>{draft}</output><Markdown source={body}/></>)
  })
  try {
    await render(source + 'part', '')
    await render(source + 'part', 'typing')
    expect(parseBlocks).toHaveBeenCalledTimes(1)
    expect(highlight).toHaveBeenCalledTimes(1)
    await render(source + 'part grows', 'typing')
    expect(parseBlocks).toHaveBeenCalledTimes(2)
    expect(highlight).toHaveBeenCalledTimes(1)
    expect(host.textContent).toContain('part grows')
    await render(source.replace('true', 'false') + 'part grows', 'typing')
    expect(highlight).toHaveBeenCalledTimes(2)
    expect(host.querySelector('code')?.textContent).toContain('false')
  } finally {
    await act(async () => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})
