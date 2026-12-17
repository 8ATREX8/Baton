import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { selectTargetedTestFiles, supportsVitest, TARGETED_TEST_LIMIT, targetedTestCommand } from './checkCandidate'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'baton-targeted-check-'))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function touch(rel: string, content = 'export {}') {
  const full = join(dir, rel)
  mkdirSync(join(full, '..'), { recursive: true })
  writeFileSync(full, content)
}

it('selects existing changed integration and dom tests, prioritizes integration tests, and enforces limit and path safety', () => {
  touch('src/main/a.integration.test.ts')
  touch('src/main/b.integration.test.tsx')
  touch('src/renderer/c.dom.test.tsx')
  touch('src/shared/unit.test.ts')
  touch('src/main/code.ts')
  touch('.tmp-test/ignored.integration.test.ts')

  const res = selectTargetedTestFiles(dir, [
    'src/renderer/c.dom.test.tsx',
    'src/main/b.integration.test.tsx',
    'src/main/a.integration.test.ts',
    'src/main/deleted.integration.test.ts',
    'src/shared/unit.test.ts',
    'src/main/code.ts',
    '.tmp-test/ignored.integration.test.ts',
    '../escape.integration.test.ts',
    'src/main/bad&cmd.integration.test.ts'
  ])
  expect(res).toEqual({
    files: ['src/main/a.integration.test.ts', 'src/main/b.integration.test.tsx', 'src/renderer/c.dom.test.tsx'],
    omitted: 0
  })

  for (let i = 0; i < TARGETED_TEST_LIMIT + 3; i++) touch(`src/main/t${String(i).padStart(2, '0')}.integration.test.ts`)
  const many = Array.from({ length: TARGETED_TEST_LIMIT + 3 }, (_, i) => `src/main/t${String(i).padStart(2, '0')}.integration.test.ts`)
  const capped = selectTargetedTestFiles(dir, many)
  expect(capped.files).toHaveLength(TARGETED_TEST_LIMIT)
  expect(capped.omitted).toBe(3)
})

it('formats vitest command with npx.cmd on Windows and detects vitest repositories', () => {
  const cmd = targetedTestCommand(['src/a.integration.test.ts', 'src/with space.dom.test.tsx'])
  // The reporter is named so passing tests' console output survives Vitest's agent detection.
  expect(cmd).toBe(`${process.platform === 'win32' ? 'npx.cmd' : 'npx'} vitest run --reporter=default src/a.integration.test.ts "src/with space.dom.test.tsx"`)

  // No package.json -> permitted (synthetic repo).
  expect(supportsVitest(dir)).toBe(true)
  // Non-vitest package.json without config/node_modules -> skipped.
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'jest-app', devDependencies: { jest: '^29.0.0' } }))
  expect(supportsVitest(dir)).toBe(false)
  // Adding vitest to devDependencies enables it.
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'vitest-app', devDependencies: { vitest: '^5.0.0' } }))
  expect(supportsVitest(dir)).toBe(true)
})
