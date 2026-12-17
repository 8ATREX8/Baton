import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { readTheme, writeTheme } from './theme'

test('remembers the chosen theme and falls back to the system theme', () => {
  const dir = mkdtempSync(join(tmpdir(), 'baton-theme-'))
  expect(readTheme(dir)).toBe('system')
  writeTheme(dir, 'dark')
  expect(readTheme(dir)).toBe('dark')
  writeFileSync(join(dir, 'theme.json'), '{"theme":"neon"}')
  expect(readTheme(dir)).toBe('system')
  writeFileSync(join(dir, 'theme.json'), 'not json')
  expect(readTheme(dir)).toBe('system')
})
