import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { JobInfo, RepoSettings } from '../../shared/types'
import type { ProjectMergePlan } from '../core/projectMerge'
import type { JobContext } from './context'
import { approvedFinalCheck, checkFinalVersion } from './finalCheck'
import {
  capRelatedInputs,
  effectiveFinalCheckMode,
  extractTypecheckCommand,
  hasVitestProject,
  isTypeOnlyTsDiff,
  RELATED_INPUT_LIMIT,
  relatedVitestCommand,
  requiresFullFinalCheck,
  selectRelatedInputs
} from './relatedChecks'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'baton-related-checks-'))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function touch(rel: string, content = 'export const x = 1\n') {
  const full = join(dir, rel)
  mkdirSync(join(full, '..'), { recursive: true })
  writeFileSync(full, content)
}

describe('relatedChecks', () => {
  it('resolves effective finalCheckMode with sensible backwards-compatible defaults', () => {
    expect(effectiveFinalCheckMode({ checkCommand: '', linkNodeModules: true })).toBe('off')
    expect(effectiveFinalCheckMode({ checkCommand: '', finalCheckCommand: 'npm.cmd test', linkNodeModules: true })).toBe('related')
    expect(effectiveFinalCheckMode({ checkCommand: '', finalCheckCommand: 'npm.cmd test', finalCheckMode: 'full', linkNodeModules: true })).toBe('full')
    expect(effectiveFinalCheckMode({ checkCommand: '', finalCheckCommand: 'npm.cmd test', finalCheckMode: 'off', linkNodeModules: true })).toBe('off')
    expect(effectiveFinalCheckMode({ checkCommand: '', finalCheckMode: 'related', linkNodeModules: true })).toBe('related')
  })

  it('strictly detects Vitest projects without matching empty synthetic repositories', () => {
    expect(hasVitestProject(dir)).toBe(false)
    touch('package.json', JSON.stringify({ name: 'plain', scripts: { test: 'node test.js' } }))
    expect(hasVitestProject(dir)).toBe(false)
    touch('vitest.config.cjs', 'module.exports = {}\n')
    expect(hasVitestProject(dir)).toBe(true)
  })

  it('flags global config edits for full-check escalation and filters docs out of related inputs', () => {
    expect(requiresFullFinalCheck(['src/renderer/App.tsx', 'README.md'])).toBeUndefined()
    expect(requiresFullFinalCheck(['src/a.ts', 'package.json'])).toBe('package.json')
    expect(requiresFullFinalCheck(['vitest.config.cjs'])).toBe('vitest.config.cjs')
    expect(requiresFullFinalCheck(['tsconfig.json'])).toBe('tsconfig.json')
    expect(requiresFullFinalCheck(['scripts/vitest.unit.mjs'])).toBe('scripts/vitest.unit.mjs')

    touch('src/renderer/Panel.tsx')
    touch('src/main/a.integration.test.ts')
    touch('docs/notes/test/开发日志.md', '# log')
    touch('README.md', '# readme')
    touch('src/types.d.ts', 'declare const x: number')

    expect(selectRelatedInputs(dir, ['README.md', 'docs/notes/test/开发日志.md'])).toEqual({
      testFiles: [],
      sourceFiles: [],
      omitted: 0,
      hasCodeChanges: false
    })

    expect(selectRelatedInputs(dir, [
      'README.md',
      'src/renderer/Panel.tsx',
      'src/main/a.integration.test.ts',
      'src/types.d.ts',
      '../escape.ts'
    ])).toEqual({
      testFiles: ['src/main/a.integration.test.ts'],
      sourceFiles: ['src/renderer/Panel.tsx'],
      omitted: 0,
      hasCodeChanges: true
    })
  })

  it('distinguishes pure TypeScript type-only edits from runtime edits without spawning processes', () => {
    expect(isTypeOnlyTsDiff(
      'export interface Job { id: string }\nexport const VERSION = 1\n',
      '// added field\nexport interface Job { id: string; mode?: "related" | "full" }\nexport const VERSION = 1\n'
    )).toBe(true)
    expect(isTypeOnlyTsDiff(
      'export const answer = () => 41\n',
      'export const answer = () => 42\n'
    )).toBe(false)
    // Fail-closed on JSX syntax.
    expect(isTypeOnlyTsDiff('export const View = () => <div/>\n', 'export const View = () => <span/>\n')).toBe(false)
  })

  it('formats vitest related command and extracts typecheck command from quick check or package.json', () => {
    const runner = process.platform === 'win32' ? 'npx.cmd' : 'npx'
    expect(relatedVitestCommand(['src/a.ts', 'src/with space.tsx'])).toBe(
      `${runner} vitest related src/a.ts "src/with space.tsx" --run --passWithNoTests --reporter=default --maxWorkers=50%`
    )
    expect(extractTypecheckCommand(dir, 'npm.cmd run typecheck && npm.cmd run test:unit')).toBe('npm.cmd run typecheck')
    expect(extractTypecheckCommand(dir, 'npm.cmd run test:unit')).toBeUndefined()
    touch('package.json', JSON.stringify({ scripts: { typecheck: 'tsc --noEmit' } }))
    expect(extractTypecheckCommand(dir, '')).toBe(`${process.platform === 'win32' ? 'npm.cmd' : 'npm'} run typecheck`)
  })

  it('allows multi-dozen feature files in related checks and enforces both file-count and command-length caps', () => {
    expect(RELATED_INPUT_LIMIT).toBeGreaterThanOrEqual(64)
    const many = Array.from({ length: 30 }, (_, i) => `src/renderer/src/file${i}.tsx`)
    const kept = capRelatedInputs([], many)
    expect(kept).toEqual({ files: many, omitted: 0 })

    const longPaths = Array.from({ length: 20 }, (_, i) => `src/deep/${'segment/'.repeat(12)}file${i}.ts`)
    const charCapped = capRelatedInputs(['src/a.test.ts'], longPaths, 64, 300)
    expect(charCapped.files[0]).toBe('src/a.test.ts')
    expect(charCapped.omitted).toBeGreaterThan(0)
    expect(charCapped.files.join(' ').length).toBeLessThanOrEqual(300)
  })
})

describe('merge receipts in related mode', () => {
  function fixture() {
    touch('vitest.config.ts')
    const repo: RepoSettings = { checkCommand:'npm run typecheck', finalCheckCommand:'npm test', finalCheckMode:'related', linkNodeModules:false }
    const ctx = { settings:{repo:()=>({...repo})}, store:{push(){}, touch(){}} } as unknown as JobContext
    const plan: ProjectMergePlan = {
      ok:true, topLevel:dir, baseBranch:'main', targetHead:'target', revision:'edit', mergedTree:'tree', preservedFiles:[],
      touchedPaths:[{path:'src/index.ts', action:'M', oldMode:'100644', newMode:'100644'}]
    }
    const job = { repoPath:dir, subtasks:[{type:'feature', status:'passed', attempts:[{
      phase:'integrated', result:'passed', checkedRevision:'edit', candidateRevision:'edit', checkedTree:'tree',
      checkedRelated:true, checkCommand:repo.checkCommand
    }]}] } as JobInfo
    return {repo,ctx,job,plan}
  }

  it('accepts a full or legacy receipt only for the effective full command', () => {
    const {ctx,repo,job,plan} = fixture()
    job.finalCheck = {status:'passed',revision:'edit',targetHead:'target',tree:'tree',mode:'full',command:'npm test',linkDeps:false}
    repo.finalCheckCommand = '  npm test '
    expect(approvedFinalCheck(ctx,job,plan)).toBe(true)
    expect(approvedFinalCheck(ctx,job,plan,true)).toBe(true)
    repo.finalCheckCommand = 'npm run new-suite'
    expect(approvedFinalCheck(ctx,job,plan)).toBe(false)
    expect(approvedFinalCheck(ctx,job,plan,true)).toBe(false)
    delete job.finalCheck.mode
    expect(approvedFinalCheck(ctx,job,plan)).toBe(false)
    repo.finalCheckCommand = 'npm test'
    expect(approvedFinalCheck(ctx,job,plan)).toBe(true)
    repo.finalCheckCommand = ''
    expect(approvedFinalCheck(ctx,job,plan)).toBe(false)
  })

  it('binds a reused subtask check to its quick command and escalation availability', async () => {
    const {ctx,repo,job,plan} = fixture()
    await checkFinalVersion(ctx,job,plan,new AbortController().signal)
    expect(job.finalCheck).toMatchObject({mode:'related',reused:true,status:'passed'})
    expect(approvedFinalCheck(ctx,job,plan)).toBe(true)
    expect(approvedFinalCheck(ctx,job,plan,true)).toBe(false)
    repo.finalCheckCommand = 'another full command'
    expect(approvedFinalCheck(ctx,job,plan)).toBe(true) // No escalation was needed.
    repo.checkCommand = 'tsc -p new.json'
    expect(approvedFinalCheck(ctx,job,plan)).toBe(false)
    repo.checkCommand = ' npm run typecheck '
    expect(approvedFinalCheck(ctx,job,plan)).toBe(true)
    repo.finalCheckCommand = ''
    expect(approvedFinalCheck(ctx,job,plan)).toBe(false)
    repo.finalCheckCommand = 'npm test'
    delete job.finalCheck!.relatedSettingsHash
    expect(approvedFinalCheck(ctx,job,plan)).toBe(false)
  })
})
