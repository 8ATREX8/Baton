import { describe, expect, it } from 'vitest'
import {
  buildMergeCheckFixPrompt,
  createCheckDiagnosticCollector,
  formatCheckFailureReport,
  formatDurationShort,
  stripAnsi
} from './checkDiagnostics'

describe('checkDiagnostics', () => {
  it('strips ANSI color and control sequences cleanly', () => {
    const raw = '\x1b[33m4000\x1b[2mms\x1b[22m\x1b[39m \x1b[1m\x1b[31mFAIL\x1b[39m\x1b[22m src/a.test.ts'
    expect(stripAnsi(raw)).toBe('4000ms FAIL src/a.test.ts')
    expect(stripAnsi('\x1b]0;title\x07plain\x1b[2Ktext')).toBe('plaintext')
  })

  it('collects failing files, first error, counts, and snippet even before long stack traces scroll them off', () => {
    const collector = createCheckDiagnosticCollector()
    const lines = [
      '\x1b[31mFAIL\x1b[39m src/main/reasoningWorkflow.integration.test.tsx > keeps checked efforts',
      '\x1b[31mTypeError: window.baton.getArcAgi2 is not a function\x1b[39m',
      ' ❯ ConnectionsPanel src/renderer/src/ConnectionsPanel.tsx:48:22',
      ...Array.from({ length: 120 }, (_, i) => ` ❯ reactStackFrame${i} node_modules/react-dom/cjs/react-dom.js:${i}:1`),
      ' Test Files  \x1b[31m1 failed\x1b[39m | \x1b[32m146 passed\x1b[39m (147)',
      '      Tests  \x1b[31m8 failed\x1b[39m | \x1b[32m1331 passed\x1b[39m (1339)'
    ]
    for (const line of lines) collector.feedLine(line)
    const diag = collector.finish()
    expect(diag?.failedFiles).toEqual(['src/main/reasoningWorkflow.integration.test.tsx'])
    expect(diag?.firstError).toBe('TypeError: window.baton.getArcAgi2 is not a function')
    expect(diag?.testCounts).toBe('Test Files 1 failed | 146 passed (147) · Tests 8 failed | 1331 passed (1339)')
    expect(diag?.failureSnippet).toContain('FAIL src/main/reasoningWorkflow.integration.test.tsx')
    expect(diag?.failureSnippet).toContain('TypeError: window.baton.getArcAgi2 is not a function')
  })

  it('collects TypeScript compiler file and error diagnostics', () => {
    const collector = createCheckDiagnosticCollector()
    collector.feedLine('src/shared/foo.ts(18,5): error TS2322: Type string is not assignable to type number.')
    const diag = collector.finish()
    expect(diag?.failedFiles).toEqual(['src/shared/foo.ts'])
    expect(diag?.firstError).toContain('error TS2322')
  })

  it('formats durations and failure reports without ANSI codes', () => {
    expect(formatDurationShort(420)).toBe('不到 1 秒')
    expect(formatDurationShort(12_400)).toBe('12 秒')
    expect(formatDurationShort(276_630)).toBe('4 分 37 秒')
    expect(formatDurationShort(600_000)).toBe('10 分')

    const report = formatCheckFailureReport({
      timedOut: false,
      durationMs: 276_630,
      output: '\x1b[33mstack tail\x1b[39m',
      diagnostics: {
        failedFiles: ['src/main/reasoningWorkflow.integration.test.tsx'],
        firstError: 'TypeError: window.baton.getArcAgi2 is not a function',
        testCounts: 'Test Files 1 failed | 146 passed (147) · Tests 8 failed | 1331 passed (1339)',
        failureSnippet: 'FAIL src/main/reasoningWorkflow.integration.test.tsx\nTypeError: window.baton.getArcAgi2 is not a function'
      }
    })
    expect(report.headline).toBe('合并前全量检查未通过（耗时 4 分 37 秒 · Test Files 1 failed | 146 passed (147) · Tests 8 failed | 1331 passed (1339)），已保留候选。')
    expect(report.detail).toContain('失败文件：src/main/reasoningWorkflow.integration.test.tsx')
    expect(report.detail).toContain('首个报错：TypeError: window.baton.getArcAgi2 is not a function')
    expect(report.detail).toContain('失败摘录：')
    expect(report.detail).toContain('stack tail')
    expect(report.detail).not.toContain('\x1b[')
  })

  it('builds a clean AI fix prompt from a failed merge check', () => {
    const prompt = buildMergeCheckFixPrompt({
      job: {
        title: 'ARC-AGI-2 费效预览',
        baseBranch: 'main',
        branch: 'baton/j1',
        finalCheck: {
          revision: 'af9c5f0a9d1d3caf',
          targetHead: '0a07ca1',
          command: 'npm.cmd test',
          linkDeps: true,
          status: 'failed',
          failedFiles: ['src/main/reasoningWorkflow.integration.test.tsx'],
          firstError: 'TypeError: window.baton.getArcAgi2 is not a function',
          detail: '\x1b[31mFAIL\x1b[39m src/main/reasoningWorkflow.integration.test.tsx'
        }
      },
      summary: '合并前全量检查未通过（耗时 4 分 37 秒），已保留候选。'
    })
    expect(prompt).toContain('main')
    expect(prompt).toContain('af9c5f0a')
    expect(prompt).toContain('npm.cmd test')
    expect(prompt).toContain('src/main/reasoningWorkflow.integration.test.tsx')
    expect(prompt).toContain('TypeError: window.baton.getArcAgi2 is not a function')
    expect(prompt).not.toContain('\x1b[')
  })
})
