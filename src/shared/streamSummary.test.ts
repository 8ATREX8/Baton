import { setDisplayLocale } from './locale'
import { expect, it } from 'vitest'
import type { TaskEvent } from './types'
import { StreamSummaryBuilder, summarizeStream, toolCountText } from './streamSummary'

const tool = (name: string, detail = ''): TaskEvent => ({ taskId: 't', ts: 1, event: { kind: 'tool', name, detail } })

it('counts tool calls by what they did, merging tools that do the same thing', () => {
  const summary = summarizeStream([tool('Read', 'a.ts'), tool('read_file', 'b.ts'), tool('Bash', 'npm test'), tool('Edit', 'a.ts'),
    { taskId: 't', ts: 1, event: { kind: 'text', text: '完成' } }, tool('Read', 'c.ts'), tool('mystery_tool')])
  expect(summary.toolCounts).toEqual({ 读取: 3, 运行命令: 1, 修改: 1, mystery_tool: 1 })
  expect(summary.stepCount).toBe(7)
  expect(summarizeStream([]).toolCounts).toEqual({})
})

it('keeps counting across a saved fold, and never invents counts for a fold saved before counts were kept', () => {
  const first = new StreamSummaryBuilder()
  first.append(tool('Read'), 0)
  const resumed = new StreamSummaryBuilder(JSON.parse(JSON.stringify(first.snapshot())))
  resumed.append(tool('Read'), 1)
  expect(resumed.result.toolCounts).toEqual({ 读取: 2 })
  // The resumed builder does not share its counts with the snapshot it came from.
  expect(first.result.toolCounts).toEqual({ 读取: 1 })

  const legacy = new StreamSummaryBuilder({ result: { stepCount: 12 }, reviewing: false })
  legacy.append(tool('Read'), 12)
  expect(legacy.result.stepCount).toBe(13)
  expect(legacy.result.toolCounts).toBeUndefined()
})

it('writes the most frequent kinds first and says how many kinds were left out', () => {
  expect(toolCountText({ 修改: 1, 读取: 6, 运行命令: 2 })).toBe('读取 6 次 · 运行命令 2 次 · 修改 1 次')
  expect(toolCountText({ a: 5, b: 4, c: 3, d: 2, e: 1 }, 2)).toBe('a 5 次 · b 4 次 等 5 类')
  expect(toolCountText({})).toBe('')
  expect(toolCountText(undefined)).toBe('')
})

it('formats every built-in tool category while preserving custom names and old counts', () => {
  const names = ['command_execution', 'Bash', 'PowerShell', 'check', 'Read', 'Write', 'Edit', 'MultiEdit',
    'file_change', 'Grep', 'Glob', 'WebFetch', 'WebSearch', 'web_search', 'fetch_webpage', 'TodoWrite',
    'Task', 'Agent', 'read_file', 'view_file', 'write_file', 'edit_file', 'list_files', 'list_dir',
    'run_command', 'grep_search', 'search_files', 'find_by_name']
  const { toolCounts } = summarizeStream(names.map(name => tool(name)))
  const snapshot = { ...toolCounts }
  try {
    setDisplayLocale('en')
    expect(toolCountText(toolCounts, names.length)).not.toMatch(/\p{Script=Han}/u)
    expect(toolCountText({ 读取: 2, 修改: 1 }, 1)).toBe('Read × 2 (2 categories total)')
    expect(toolCountText({ 文件: 1 })).toBe('文件 × 1')
    expect(toolCounts).toEqual(snapshot)
  } finally {
    setDisplayLocale('zh-CN')
  }
})
