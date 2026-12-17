import { expect, it } from 'vitest'
import { parseBlocks, parseInline } from './markdown'
import { workSummary } from './jobs'
import type { AgentEvent, TaskEvent } from './types'

it('parses the Markdown models write: code fences, headings, lists, quotes and inline marks', () => {
  const blocks = parseBlocks([
    '## 改动', '', '继续使用 `node:test`，**不迁移**。', '- 第一项', '  接续行', '- 第二项', '',
    '1. 安装', '2. 运行', '> 引用', '```js', 'const a = 1', '', '```', '---', '结尾'
  ].join('\n'))
  expect(blocks).toEqual([
    { kind: 'heading', level: 2, text: '改动' },
    { kind: 'para', text: '继续使用 `node:test`，**不迁移**。' },
    { kind: 'list', ordered: false, start: 1, items: [{text:'第一项\n接续行'}, {text:'第二项'}] },
    { kind: 'list', ordered: true, start: 1, items: [{text:'安装'}, {text:'运行'}] },
    { kind: 'quote', text: '引用' },
    { kind: 'code', lang: 'js', text: 'const a = 1\n' },
    { kind: 'rule' },
    { kind: 'para', text: '结尾' }
  ])
  expect(parseInline('用 `a*b` 和 **粗 `c`** 见 [文档](https://x.test/a)')).toEqual([
    '用 ', { code: 'a*b' }, ' 和 ', { bold: ['粗 ', { code: 'c' }] }, ' 见 ', { link: ['文档'], url: 'https://x.test/a' }
  ])
  expect(parseInline('[查看开发日志](<C:/Users/a b/开发日志.md>) 之后')).toEqual([
    { link: ['查看开发日志'], url: 'C:/Users/a b/开发日志.md' }, ' 之后'
  ])
  // An unclosed fence keeps the rest as code instead of dropping it.
  expect(parseBlocks('```\nx')).toEqual([{ kind: 'code', lang: '', text: 'x' }])
})

it('takes the executor summary from the attempt that passed, before any reviewer spoke', () => {
  const ev = (event: AgentEvent): TaskEvent => ({ taskId: 's', ts: 0, event })
  const phase = (text: string) => ev({ kind: 'phase', text })
  const say = (text: string) => ev({ kind: 'text', text })
  const events = [
    phase('第 1 次尝试 · Codex Luna'), say('第一次的说明'), phase('验收 · Claude Sonnet'), say('{"pass":false}'), phase('✗ 未通过：不够好'),
    phase('第 2 次尝试 · Codex Astra'), say('先看看文件'), say('已修复 cache.cjs 并补了测试。'), ev({ kind: 'usage', inputTokens: 1 }),
    phase('验收 · 运行检查命令'), phase('验收 · Claude Sonnet'), say('{"pass":true}'), phase('✓ 通过验收，已合入集成分支')
  ]
  expect(workSummary(events)).toBe('已修复 cache.cjs 并补了测试。')
  expect(workSummary(events.slice(0, 5))).toBeUndefined()
  expect(workSummary([phase('第 1 次尝试 · X'), say('{"done":true}'), phase('✓ 通过验收')])).toBeUndefined()
})
