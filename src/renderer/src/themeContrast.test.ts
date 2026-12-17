import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { PALETTE_PREVIEW } from './PaletteSettings'

// Text on an accent fill (primary buttons, the merge button, checked picker boxes) must stay readable
// in every theme block: light, dark from the system setting, and dark picked by hand.
const css = readFileSync(new URL('./styles.css', import.meta.url), 'utf8')
const blocks = {
  light: css.slice(css.indexOf(':root {'), css.indexOf('@media (prefers-color-scheme: dark)')),
  'system dark': css.slice(css.indexOf(':root:not([data-theme=light])'), css.indexOf(':root[data-theme=dark]')),
  'chosen dark': css.slice(css.indexOf(':root[data-theme=dark]'), css.indexOf('}', css.indexOf(':root[data-theme=dark]')))
}
const token = (block: string, name: string) => block.match(new RegExp('--' + name + ':\\s*(#[0-9a-f]{6})', 'i'))?.[1]
function luminance(hex: string) {
  const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map(v => v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}
const contrast = (a: string, b: string) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}

it.each(Object.entries(blocks))('%s theme: --on-accent reads at 4.5:1 or better on --accent and --accent-hover', (_name, block) => {
  const ink = token(block, 'on-accent')!
  expect(ink).toBeDefined()
  for (const fill of ['accent', 'accent-hover']) expect(contrast(token(block, fill)!, ink)).toBeGreaterThanOrEqual(4.5)
})

it('accent fills take their text colour from --on-accent instead of a fixed white', () => {
  const sheets = ['styles.css', 'conversation-turn.css', 'model-picker.css'].map(f => readFileSync(new URL('./' + f, import.meta.url), 'utf8')).join('\n')
  for (const selector of ['\n.btn.primary {', '\n.turn-primary {', '\n.picker-box {']) {
    const rule = sheets.slice(sheets.indexOf(selector), sheets.indexOf('}', sheets.indexOf(selector)))
    expect(rule).toContain('color: var(--on-accent)')
    expect(rule).not.toMatch(/color:\s*#fff/)
  }
})

// Spacing, type, radius and motion are shared by both themes. They live on the bare :root only,
// so a dark block can never give one theme a different layout.
const raw = (block: string, name: string) => block.match(new RegExp('--' + name + ':\\s*([^;]+);'))?.[1].trim()
const px = (block: string, name: string) => Number(raw(block, name)?.replace(/px$/, ''))
const scales = {
  spacing: ['sp-1', 'sp-2', 'sp-3', 'sp-4', 'sp-5', 'sp-6', 'sp-7'],
  type: ['fs-xs', 'fs-sm', 'fs-md', 'fs-read', 'fs-lg', 'fs-xl'],
  radius: ['r-sm', 'r-md', 'r-lg', 'r-pill']
}

it.each(Object.entries(scales))('%s scale is defined once on :root and grows step by step', (_name, names) => {
  const sizes = names.map(name => px(blocks.light, name))
  for (const size of sizes) expect(size).toBeGreaterThan(0)
  for (let i = 1; i < sizes.length; i++) expect(sizes[i]).toBeGreaterThan(sizes[i - 1])
  for (const block of [blocks['system dark'], blocks['chosen dark']]) for (const name of names) expect(raw(block, name)).toBeUndefined()
})

it('the interface default and the conversation text sizes come from the type scale', () => {
  expect(raw(blocks.light, 'fs-md')).toBe('14px')
  expect(blocks.light).toContain('font-size: var(--fs-md)')
  expect(blocks.light).toContain('font-family: var(--font-ui)')
  expect(px(blocks.light, 'fs-read')).toBeGreaterThan(px(blocks.light, 'fs-md'))
})

it('motion tokens drop to zero when the system asks for reduced motion', () => {
  expect(raw(blocks.light, 'dur-fast')).toBe('120ms')
  expect(raw(blocks.light, 'dur-base')).toBe('200ms')
  const reduced = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)'))
  const rule = reduced.slice(0, reduced.indexOf('}'))
  expect(rule).toContain('--dur-fast: 0ms')
  expect(rule).toContain('--dur-base: 0ms')
})

it('"needs you" and "in progress" are named colours that follow the theme palette', () => {
  expect(raw(blocks.light, 'attention')).toBe('var(--warn)')
  expect(raw(blocks.light, 'attention-soft')).toBe('var(--warn-soft)')
  expect(raw(blocks.light, 'running')).toBe('var(--accent)')
  expect(raw(blocks.light, 'running-soft')).toBe('var(--accent-soft)')
})

it('the base components take every colour from a token defined on :root', () => {
  const kit = readFileSync(new URL('./ui/kit.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
  expect(kit).not.toMatch(/#[0-9a-f]{3,8}\b/i)
  expect(kit).not.toMatch(/\b(rgb|rgba|hsl|hsla)\(/i)
  expect(kit).not.toMatch(/:\s*(white|black)\b/i)
  const used = new Set(Array.from(kit.matchAll(/var\(--([a-z0-9-]+)/g), m => m[1]))
  expect(used.size).toBeGreaterThan(10)
  for (const name of used) expect(raw(blocks.light, name), '--' + name).toBeDefined()
})

it('amber marks only what waits on the user: approvals, turns to review, pending merges', () => {
  const sheet = (f: string) => readFileSync(new URL('./' + f, import.meta.url), 'utf8')
  const rule = (text: string, selector: string) => text.slice(text.indexOf(selector), text.indexOf('}', text.indexOf(selector)))
  const permission = sheet('permission-mode.css'), all = css + sheet('composer.css') + sheet('conversation.css')
  expect(rule(permission, '.approval-card {')).toContain('var(--attention)')
  expect(rule(permission, '.approval-card header svg')).toContain('var(--attention)')
  expect(rule(permission, '.task-item .approval-count')).toContain('var(--attention')
  for (const selector of ['\n.dot.review {', '\n.badge.status.review {', '\n.status-strip .strip-approvals {', '\n.followup-note {'])
    expect(rule(all, selector), selector).toContain('var(--attention')
  // A queued turn is only waiting for the one before it.
  for (const selector of ['\n.dot.queued {', '\n.badge.status.queued {']) expect(rule(css, selector), selector).not.toMatch(/warn|attention/)
  // Cards no longer use a coloured stripe down their left edge.
  expect(permission).not.toMatch(/\.approval-card[^{]*\{[^}]*border-left/)
})

it.each(Object.entries(blocks))('%s code colours have 4.5:1 contrast on the code surface', (_name, block) => {
  for (const colour of ['keyword', 'string', 'number', 'comment', 'name', 'added', 'removed'])
    expect(contrast(token(block, 'syntax-' + colour)!, token(block, 'surface-2')!), colour).toBeGreaterThanOrEqual(4.5)
})

// ---------- palettes ----------
// A palette's light rule also applies under dark themes (same specificity, later in the sheet), so its dark rules
// must set every token the light rule sets. What a palette leaves alone comes from the base blocks above.
const rule = (selector: string) => {
  const at = css.indexOf(selector)
  return at < 0 ? '' : css.slice(at, css.indexOf('}', at))
}
const names = (block: string) => new Set(Array.from(block.matchAll(/--([a-z0-9-]+):/g), m => m[1]))
const palettes = ['classic', 'warm'].map(name => ({
  name,
  light: rule(':root[data-palette=' + name + '] {'),
  'system dark': rule(':root[data-palette=' + name + ']:not([data-theme=light]) {'),
  'chosen dark': rule(':root[data-palette=' + name + '][data-theme=dark] {')
}))
type Variant = 'light' | 'system dark' | 'chosen dark'
/** The colour a token ends up with in one palette and theme: palette dark, then palette light, then the base block. */
const effective = (p: typeof palettes[number], variant: Variant, name: string) =>
  variant === 'light' ? token(p.light, name) ?? token(blocks.light, name)
    : token(p[variant], name) ?? token(p.light, name) ?? token(blocks[variant], name)
const variants: Variant[] = ['light', 'system dark', 'chosen dark']
const cases = palettes.flatMap(p => variants.map(v => [p.name + ' ' + v, p, v] as const))

it('palette rules come after the theme blocks and leave the base blocks as the default palette', () => {
  const darkEnd = css.indexOf('}', css.indexOf(':root[data-theme=dark]'))
  for (const p of palettes) for (const v of variants) {
    expect(p[v], p.name + ' ' + v).not.toBe('')
    expect(css.indexOf(p[v]), p.name + ' ' + v).toBeGreaterThan(darkEnd)
  }
  // The default grey-blue sits in the base blocks; there is no separate "aion" rule to fall out of step with them.
  expect(token(blocks.light, 'accent')).toBe('#546292')
  expect(token(blocks['system dark'], 'accent')).toBe('#a1aacb')
  expect(token(blocks['chosen dark'], 'accent')).toBe('#a1aacb')
  expect(css).not.toContain('[data-palette=aion]')
  expect(effective(palettes[0], 'light', 'accent')).toBe('#5b5bd6')
  expect(effective(palettes[0], 'chosen dark', 'accent')).toBe('#8d8df7')
})

it.each(palettes.map(p => [p.name, p] as const))('%s palette: both dark rules set every token the light rule sets, with the same values', (_name, p) => {
  const light = names(p.light), system = names(p['system dark']), chosen = names(p['chosen dark'])
  for (const name of light) {
    expect(system.has(name), '--' + name + ' in system dark').toBe(true)
    expect(chosen.has(name), '--' + name + ' in chosen dark').toBe(true)
  }
  for (const name of system) expect(raw(p['chosen dark'], name), '--' + name).toBe(raw(p['system dark'], name))
  // Spacing, type, radius and motion stay on the bare :root.
  for (const block of [p.light, p['system dark'], p['chosen dark']]) for (const name of Object.values(scales).flat()) expect(raw(block, name)).toBeUndefined()
})

it.each(cases)('%s: --on-accent reads at 4.5:1 or better on --accent and --accent-hover, and accent text on surfaces', (_name, p, v) => {
  const ink = effective(p, v, 'on-accent')!
  for (const fill of ['accent', 'accent-hover']) expect(contrast(effective(p, v, fill)!, ink), fill).toBeGreaterThanOrEqual(4.5)
  for (const surface of ['surface', 'surface-2']) expect(contrast(effective(p, v, 'accent-text')!, effective(p, v, surface)!), surface).toBeGreaterThanOrEqual(4.5)
})

it.each(cases)('%s: code colours keep 4.5:1 contrast on the code surface', (_name, p, v) => {
  for (const colour of ['keyword', 'string', 'number', 'comment', 'name', 'added', 'removed'])
    expect(contrast(effective(p, v, 'syntax-' + colour)!, effective(p, v, 'surface-2')!), colour).toBeGreaterThanOrEqual(4.5)
})

it('every dark palette keeps the window background the main process paints before the page loads', () => {
  const theme = readFileSync(new URL('../../main/theme.ts', import.meta.url), 'utf8')
  const window = theme.match(/dark:\s*'(#[0-9a-f]{6})'/i)![1]
  expect(token(blocks['system dark'], 'bg')).toBe(window)
  expect(token(blocks['chosen dark'], 'bg')).toBe(window)
  for (const p of palettes) for (const v of ['system dark', 'chosen dark'] as const) expect(effective(p, v, 'bg'), p.name + ' ' + v).toBe(window)
})

// ---------- message area and member colours ----------
it('the question bubble and the model activity take their fills from theme tokens', () => {
  const turn = readFileSync(new URL('./conversation-turn.css', import.meta.url), 'utf8')
  const at = (selector: string) => turn.slice(turn.indexOf(selector), turn.indexOf('}', turn.indexOf(selector)))
  expect(at('\n.turn-question {')).toContain('background: var(--bubble-user-bg)')
  expect(at('\n.turn-question {')).not.toMatch(/border:\s*1px solid/)
  expect(at('\n.activity-fold > summary {')).toContain('var(--thought-bg)')
  expect(at('\n.activity {')).toContain('var(--thought-bg)')
  for (const block of Object.values(blocks)) for (const name of ['bubble-user-bg', 'thought-bg']) expect(raw(block, name), '--' + name).toBeDefined()
})

it.each(Object.entries(blocks))('%s theme: six member colours read at 4.5:1 on --surface and each has a soft fill', (_name, block) => {
  const surface = token(block, 'surface')!
  const colours = [1, 2, 3, 4, 5, 6].map(n => token(block, 'member-' + n)!)
  for (const [i, colour] of colours.entries()) {
    expect(colour, '--member-' + (i + 1)).toBeDefined()
    expect(contrast(colour, surface), '--member-' + (i + 1)).toBeGreaterThanOrEqual(4.5)
    expect(raw(block, 'member-' + (i + 1) + '-soft'), '--member-' + (i + 1) + '-soft').toBeDefined()
  }
  expect(new Set(colours).size).toBe(6)
})

it.each(cases)('%s: member colours still read at 4.5:1 on that palette\'s surface', (_name, p, v) => {
  for (const n of [1, 2, 3, 4, 5, 6]) expect(contrast(effective(p, v, 'member-' + n)!, effective(p, v, 'surface')!), 'member-' + n).toBeGreaterThanOrEqual(4.5)
})

it('the palette cards in Settings preview each palette with the colours styles.css gives it', () => {
  const sources = { aion: blocks.light, classic: palettes[0].light, warm: palettes[1].light }
  const pick = (palette: keyof typeof sources, name: string) => palette === 'aion' ? token(blocks.light, name) : token(sources[palette], name) ?? token(blocks.light, name)
  for (const [palette, c] of Object.entries(PALETTE_PREVIEW) as [keyof typeof sources, typeof PALETTE_PREVIEW.aion][]) {
    expect(c.bg, palette + ' bg').toBe(pick(palette, 'bg'))
    expect(c.side, palette + ' side').toBe(pick(palette, 'side'))
    expect(c.surface2, palette + ' surface-2').toBe(pick(palette, 'surface-2'))
    expect(c.accent, palette + ' accent').toBe(pick(palette, 'accent'))
    expect(c.accentSoft, palette + ' accent-soft').toBe(pick(palette, 'accent-soft'))
    expect(c.bubble, palette + ' bubble').toBe(pick(palette, 'bubble-user-bg'))
  }
})

it.each(['reasoning-effort.css', 'model-settings.css', 'about-update.css'])('%s uses only defined semantic tokens with no hardcoded colours', file => {
  const sheet = readFileSync(new URL('./' + file, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
  expect(sheet).not.toMatch(/#[0-9a-f]{3,8}\b/i)
  expect(sheet).not.toMatch(/\b(rgb|rgba|hsl|hsla)\(/i)
  expect(sheet).not.toMatch(/:\s*(white|black)\b/i)
  const localProps = new Set(['effort-progress', 'effort-cols'])
  const used = new Set(Array.from(sheet.matchAll(/var\(--([a-z0-9-]+)/g), m => m[1]))
  expect(used.size).toBeGreaterThan(8)
  for (const name of used) {
    if (localProps.has(name)) continue
    expect(raw(blocks.light, name), '--' + name).toBeDefined()
  }
})
