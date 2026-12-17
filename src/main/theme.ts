import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ThemeSource } from '../shared/types'

// The window paints this colour before the page's CSS loads; it matches --bg in styles.css.
export const WINDOW_BACKGROUND = { light: '#ffffff', dark: '#1c1c1f' }

export const isThemeSource = (v: unknown): v is ThemeSource => v === 'system' || v === 'light' || v === 'dark'

/** The renderer's theme choice, kept by the main process so the next launch can paint the right colour at once. */
export function readTheme(dir: string): ThemeSource {
  try {
    const value = JSON.parse(readFileSync(join(dir, 'theme.json'), 'utf8'))?.theme
    return isThemeSource(value) ? value : 'system'
  } catch {
    return 'system'
  }
}

export function writeTheme(dir: string, theme: ThemeSource) {
  writeFileSync(join(dir, 'theme.json'), JSON.stringify({ theme }))
}
