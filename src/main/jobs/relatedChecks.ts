import { execFile } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import * as nodeModule from 'node:module'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { FinalCheckMode, RepoSettings } from '../../shared/types'
import { gitEnv } from '../projects'

const exec = promisify(execFile)

export const RELATED_INPUT_LIMIT = 64
export const RELATED_CMD_MAX_CHARS = 4500

const IGNORED_PREFIX = /^(?:\.baton-worktrees|\.tmp-test|node_modules)\//
const UNSAFE_SHELL_CHARS = /[&|<>^%!;"'`$\r\n]/
const VITEST_CONFIGS = ['vitest.config.ts', 'vitest.config.mts', 'vitest.config.cts', 'vitest.config.js', 'vitest.config.mjs', 'vitest.config.cjs']
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/i
const INTEGRATION_TEST = /(?:^|\/)[^/]+\.integration\.test\.[cm]?[jt]sx?$/i
const DOM_TEST = /(?:^|\/)[^/]+\.dom\.test\.[cm]?[jt]sx?$/i
const CODE_FILE = /\.(?:[cm]?[jt]sx?|json|css|scss|less|vue|svelte|html)$/i
const PLAIN_TS_FILE = /\.[cm]?ts$/i
const DECLARATION_FILE = /\.d\.[cm]?ts$/i

const FULL_CHECK_CONFIG_PATTERNS = [
  /^(?:package(?:-lock)?\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?)$/i,
  /^(?:vitest|vite|electron\.vite)\.config\.[cm]?[jt]s$/i,
  /^tsconfig(?:\.[^/]+)?\.json$/i,
  /^scripts\/(?:vitest\.|unit-temp-)/i,
  /^\.env(?:\.|$)/i
]

export function effectiveFinalCheckMode(repo: RepoSettings): FinalCheckMode {
  if (repo.finalCheckMode === 'related' || repo.finalCheckMode === 'full' || repo.finalCheckMode === 'off') {
    return repo.finalCheckMode
  }
  return repo.finalCheckCommand?.trim() ? 'related' : 'off'
}

export function safeRelativeCheckPath(path: string): boolean {
  if (!path || path.startsWith('-') || path.startsWith('/') || path.includes('\\') || IGNORED_PREFIX.test(path)) return false
  if (UNSAFE_SHELL_CHARS.test(path)) return false
  return !path.split('/').some(part => !part || part === '.' || part === '..')
}

/** Strict Vitest detector: requires concrete Vitest config, installed binary/package, or package.json reference. */
export function hasVitestProject(worktreePath: string): boolean {
  const bin = process.platform === 'win32' ? 'vitest.cmd' : 'vitest'
  if (existsSync(join(worktreePath, 'node_modules', '.bin', bin)) || existsSync(join(worktreePath, 'node_modules', 'vitest'))) return true
  if (VITEST_CONFIGS.some(file => existsSync(join(worktreePath, file)))) return true
  const pkgPath = join(worktreePath, 'package.json')
  if (!existsSync(pkgPath)) return false
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
      dependencies?: Record<string, string>; devDependencies?: Record<string, string>; scripts?: Record<string, string>
    }
    if (pkg.dependencies?.vitest || pkg.devDependencies?.vitest) return true
    return Object.values(pkg.scripts ?? {}).some(script => typeof script === 'string' && /\bvitest\b/i.test(script))
  } catch {
    return false
  }
}

/** Returns the first global build/test/dependency config file in changedPaths that warrants a full check. */
export function requiresFullFinalCheck(changedPaths: string[]): string | undefined {
  for (const raw of changedPaths) {
    const path = raw.replaceAll('\\', '/')
    if (FULL_CHECK_CONFIG_PATTERNS.some(re => re.test(path))) return path
  }
  return undefined
}

export interface RelatedInputs {
  sourceFiles: string[]
  testFiles: string[]
  omitted: number
  hasCodeChanges: boolean
}

/** Partitions changed paths into safe code/test inputs for Vitest dependency-graph execution. */
export function selectRelatedInputs(worktreePath: string, changedPaths: string[], limit = 512): RelatedInputs {
  const integrationTests: string[] = []
  const domTests: string[] = []
  const unitTests: string[] = []
  const sources: string[] = []
  let hasCodeChanges = false
  const seen = new Set<string>()

  for (const path of changedPaths) {
    if (!safeRelativeCheckPath(path) || seen.has(path)) continue
    seen.add(path)
    if (path.startsWith('docs/')) continue
    if (!CODE_FILE.test(path)) continue
    hasCodeChanges = true
    if (DECLARATION_FILE.test(path) || requiresFullFinalCheck([path])) continue
    const exists = (() => {
      try { return statSync(join(worktreePath, path)).isFile() } catch { return false }
    })()
    if (TEST_FILE.test(path)) {
      if (!exists) continue
      if (INTEGRATION_TEST.test(path)) integrationTests.push(path)
      else if (DOM_TEST.test(path)) domTests.push(path)
      else unitTests.push(path)
    } else {
      sources.push(path)
    }
  }

  const orderedTests = [...integrationTests.sort(), ...domTests.sort(), ...unitTests.sort()]
  const orderedSources = sources.sort()
  const combined = [...orderedTests, ...orderedSources]
  const capped = combined.slice(0, limit)
  const testSet = new Set(orderedTests)
  return {
    testFiles: capped.filter(f => testSet.has(f)),
    sourceFiles: capped.filter(f => !testSet.has(f)),
    omitted: Math.max(0, combined.length - limit),
    hasCodeChanges
  }
}

/** Bounds vitest related inputs by file count and shell argument length after pure type-only edits are removed. */
export function capRelatedInputs(
  testFiles: string[],
  runtimeFiles: string[],
  limit = RELATED_INPUT_LIMIT,
  maxChars = RELATED_CMD_MAX_CHARS
): { files: string[]; omitted: number } {
  const unique = [...new Set([...testFiles, ...runtimeFiles])]
  const files: string[] = []
  let chars = 0
  for (const file of unique) {
    const cost = quoteArg(file).length + 1
    if (files.length >= limit || (files.length > 0 && chars + cost > maxChars)) break
    files.push(file)
    chars += cost
  }
  return { files, omitted: Math.max(0, unique.length - files.length) }
}

/** Strips JS comments outside string/template literals so comment-only edits alongside type edits stay equal. */
function stripJsComments(code: string): string {
  let out = ''
  let quote: '"' | "'" | '`' | null = null
  let escaped = false
  for (let i = 0; i < code.length; i++) {
    const ch = code[i]
    const next = code[i + 1]
    if (quote) {
      out += ch
      if (escaped) { escaped = false; continue }
      if (ch === '\\') { escaped = true; continue }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch
      out += ch
      continue
    }
    if (ch === '/' && next === '/') {
      i += 2
      while (i < code.length && code[i] !== '\n') i++
      out += '\n'
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < code.length && !(code[i] === '*' && code[i + 1] === '/')) i++
      i++
      out += ' '
      continue
    }
    out += ch
  }
  return out
}

function normalizedRuntimeJs(tsSource: string): string | undefined {
  const strip = (nodeModule as { stripTypeScriptTypes?: (code: string, options?: { mode?: 'strip' | 'transform' }) => string }).stripTypeScriptTypes
  if (typeof strip !== 'function') return undefined
  try {
    const js = strip(tsSource, { mode: 'strip' })
    return stripJsComments(js).replace(/\s+/g, ' ').trim()
  } catch {
    return undefined
  }
}

export function isTypeOnlyTsDiff(before: string, after: string): boolean {
  const normBefore = normalizedRuntimeJs(before)
  const normAfter = normalizedRuntimeJs(after)
  return normBefore !== undefined && normAfter !== undefined && normBefore === normAfter
}

async function gitShowFile(cwd: string, revision: string, file: string): Promise<string | undefined> {
  try {
    const { stdout } = await exec('git', ['--no-optional-locks', 'show', `${revision}:${file}`], {
      cwd, env: gitEnv(), windowsHide: true, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8'
    })
    return stdout
  } catch {
    return undefined
  }
}

/**
 * Separates pure TypeScript type-only edits (e.g. adding an interface property in types.ts) from runtime edits.
 * Fail-closed: any new/deleted file, JSX/TSX file, enum/namespace, or parse failure stays in runtimeFiles.
 */
export async function filterOutTypeOnlyChanges(
  worktreePath: string,
  baseRevision: string,
  headRevision: string,
  files: string[]
): Promise<{ runtimeFiles: string[]; typeOnlyFiles: string[] }> {
  const runtimeFiles: string[] = []
  const typeOnlyFiles: string[] = []
  for (const file of files) {
    if (!PLAIN_TS_FILE.test(file) || TEST_FILE.test(file) || DECLARATION_FILE.test(file)) {
      runtimeFiles.push(file)
      continue
    }
    const [before, after] = await Promise.all([
      gitShowFile(worktreePath, baseRevision, file),
      gitShowFile(worktreePath, headRevision, file)
    ])
    if (before === undefined || after === undefined) {
      runtimeFiles.push(file)
      continue
    }
    if (isTypeOnlyTsDiff(before, after)) {
      typeOnlyFiles.push(file)
    } else {
      runtimeFiles.push(file)
    }
  }
  return { runtimeFiles, typeOnlyFiles }
}

function quoteArg(file: string): string {
  return /\s/.test(file) ? `"${file}"` : file
}

export function relatedVitestCommand(files: string[]): string {
  const runner = process.platform === 'win32' ? 'npx.cmd' : 'npx'
  const args = files.map(quoteArg)
  return `${runner} vitest related ${args.join(' ')} --run --passWithNoTests --reporter=default --maxWorkers=50%`
}

export function extractTypecheckCommand(worktreePath: string, quickCheckCommand?: string): string | undefined {
  if (quickCheckCommand?.trim()) {
    const parts = quickCheckCommand.split('&&').map(part => part.trim()).filter(Boolean)
    const found = parts.find(part => /\b(?:typecheck|tsc)\b/i.test(part))
    if (found) return found
  }
  const pkgPath = join(worktreePath, 'package.json')
  if (!existsSync(pkgPath)) return undefined
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { scripts?: Record<string, string> }
    if (typeof pkg.scripts?.typecheck === 'string' && pkg.scripts.typecheck.trim()) {
      return `${process.platform === 'win32' ? 'npm.cmd' : 'npm'} run typecheck`
    }
  } catch { /* ignore invalid package.json */ }
  return undefined
}
