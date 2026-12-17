import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { AgentAvatar, BrandMark, Icon, MODE_META } from './icons'

it('renders the orbital sphere BrandMark SVG without relying on Unicode emoji glyphs', () => {
  const html = renderToStaticMarkup(<BrandMark/>)
  expect(html).toContain('viewBox="0 0 24 24"')
  expect(html.match(/<ellipse\b/g)).toHaveLength(3)
  expect(html.match(/<circle\b/g)).toHaveLength(4)
  expect(html).not.toContain('𝄞')
})

it('uses distinct semantic icons for modes and symmetric provider avatars', () => {
  expect(MODE_META.manual.icon).toBe('chat')
  expect(MODE_META.auto.icon).toBe('sparkles')
  expect(MODE_META.consensus.icon).toBe('users')

  const claude = renderToStaticMarkup(<AgentAvatar agent="claude" connection={{ name: 'Claude', provider: 'anthropic' }}/>)
  expect(claude).toContain('agent-avatar anthropic')
  // Symmetric 8-pointed star centered at (12, 12).
  expect(claude).toContain('M12 2.5L13.22 9.04')

  for (const provider of ['google', 'gemini', 'antigravity']) {
    const html = renderToStaticMarkup(<AgentAvatar agent="g" connection={{ name: 'Antigravity', provider }}/>)
    expect(html).toContain('agent-avatar google')
    expect(html).toContain('fill="currentColor"')
  }

  expect(renderToStaticMarkup(<Icon name="chart"/>)).toContain('M6 20V11M12 20V4M18 20v-7M21 20H3')
  expect(renderToStaticMarkup(<Icon name="gauge"/>)).toContain('cx="12" cy="16.5"')
  expect(renderToStaticMarkup(<Icon name="globe"/>)).toContain('M3 12h18')
})
