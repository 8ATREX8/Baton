// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  clearSideQuestions,
  MAX_SIDE_CONVERSATIONS,
  MAX_SIDE_TURNS,
  readSideQuestions,
  resetSideQuestionsMemory,
  SIDE_QUESTIONS_STORAGE_KEY,
  writeSideQuestions,
  type SideTurn
} from './sideQuestionsStore'
import { appendQuotedText, formatSelectionQuote, MAX_QUOTE_CHARS } from './SelectionQuoteBar'
import { CHAT_WEB_SEARCH_STORAGE_KEY, readChatWebSearchPref, resolveChatWebSearch, writeChatWebSearchPref } from './WebSearchChip'

const makeTurn = (id: string, over: Partial<SideTurn> = {}): SideTurn => ({
  id,
  question: '问题 ' + id,
  answer: '回答 ' + id,
  status: 'done',
  model: { agent: 'codex', model: 'astra@high' },
  updatedAt: 1000,
  ...over
})

beforeEach(() => {
  localStorage.clear()
  resetSideQuestionsMemory()
})

afterEach(() => {
  vi.restoreAllMocks()
  localStorage.clear()
  resetSideQuestionsMemory()
})

it('持久化侧问记录并过滤 pending 态，冷启动后可完整恢复与清空', () => {
  writeSideQuestions('conv-1', [
    makeTurn('t1', { updatedAt: 10 }),
    makeTurn('t2', { status: 'error', answer: undefined, error: '连接超时', updatedAt: 20 }),
    makeTurn('t3', { status: 'pending', answer: undefined, updatedAt: 30 })
  ])

  resetSideQuestionsMemory()
  const restored = readSideQuestions('conv-1')
  expect(restored.map(t => [t.id, t.status])).toEqual([['t1', 'done'], ['t2', 'error']])
  expect(restored[1].error).toBe('连接超时')

  // Corrupt pending record directly injected into storage is ignored on load.
  localStorage.setItem(SIDE_QUESTIONS_STORAGE_KEY, JSON.stringify({
    'conv-1': { updatedAt: 50, turns: [{ id: 'p', question: '未完', status: 'pending', updatedAt: 50 }, makeTurn('ok')] }
  }))
  resetSideQuestionsMemory()
  expect(readSideQuestions('conv-1').map(t => t.id)).toEqual(['ok'])

  clearSideQuestions('conv-1')
  resetSideQuestionsMemory()
  expect(readSideQuestions('conv-1')).toEqual([])
})

it('强制单对话最多 30 轮、全局最多 40 个对话，存储损坏静默降级，QuotaExceededError 自动淘汰最旧对话', () => {
  // Single conversation keeps only the newest MAX_SIDE_TURNS turns.
  const many = Array.from({ length: MAX_SIDE_TURNS + 5 }, (_, i) => makeTurn('t-' + i, { updatedAt: i + 1 }))
  writeSideQuestions('dense', many)
  resetSideQuestionsMemory()
  const dense = readSideQuestions('dense')
  expect(dense).toHaveLength(MAX_SIDE_TURNS)
  expect(dense[0].id).toBe('t-5')
  expect(dense.at(-1)!.id).toBe('t-34')

  // Global conversation limit evicts oldest conversations.
  localStorage.clear()
  resetSideQuestionsMemory()
  for (let i = 0; i < MAX_SIDE_CONVERSATIONS + 3; i++) {
    writeSideQuestions('c-' + i, [makeTurn('m-' + i, { updatedAt: 100 + i })])
  }
  resetSideQuestionsMemory()
  expect(readSideQuestions('c-0')).toEqual([])
  expect(readSideQuestions('c-2')).toEqual([])
  expect(readSideQuestions('c-3')).toHaveLength(1)
  expect(readSideQuestions('c-' + (MAX_SIDE_CONVERSATIONS + 2))).toHaveLength(1)

  // QuotaExceededError drops oldest conversations until setItem succeeds.
  localStorage.clear()
  resetSideQuestionsMemory()
  writeSideQuestions('old', [makeTurn('o', { updatedAt: 10 })])
  writeSideQuestions('mid', [makeTurn('m', { updatedAt: 20 })])
  const realSetItem = localStorage.setItem.bind(localStorage)
  const setItem = vi.spyOn(localStorage, 'setItem').mockImplementation((k: string, v: string) => {
    if (k === SIDE_QUESTIONS_STORAGE_KEY && v.includes('"old"')) throw new DOMException('quota exceeded', 'QuotaExceededError')
    return realSetItem(k, v)
  })
  try {
    writeSideQuestions('newest', [makeTurn('n', { updatedAt: 30 })])
  } finally {
    setItem.mockRestore()
    localStorage.setItem = realSetItem
  }
  resetSideQuestionsMemory()
  expect(readSideQuestions('newest')).toHaveLength(1)
  expect(readSideQuestions('mid')).toHaveLength(1)
  expect(readSideQuestions('old')).toEqual([])

  // Corrupt JSON degrades silently without throwing.
  localStorage.setItem(SIDE_QUESTIONS_STORAGE_KEY, '{broken json')
  resetSideQuestionsMemory()
  expect(readSideQuestions('newest')).toEqual([])
})

it('划词 Markdown 引用格式化保持干净换行、追加空行与过长截断', () => {
  expect(formatSelectionQuote('  第一行\r\n\r\n第二行  ')).toBe('> 第一行\n>\n> 第二行\n\n')
  expect(formatSelectionQuote('   ')).toBe('')
  const long = 'a'.repeat(MAX_QUOTE_CHARS + 50)
  const quoted = formatSelectionQuote(long)
  expect(quoted.startsWith('> ')).toBe(true)
  expect(quoted.endsWith('…\n\n')).toBe(true)
  expect(quoted.length).toBeLessThan(MAX_QUOTE_CHARS + 10)

  expect(appendQuotedText('', '核心片段')).toBe('> 核心片段\n\n')
  expect(appendQuotedText('请解释下面这段', '核心片段')).toBe('请解释下面这段\n\n> 核心片段\n\n')
  expect(appendQuotedText('已有换行\n', '核心片段')).toBe('已有换行\n\n> 核心片段\n\n')
})

it('联网偏好读取在损坏或非法值时安全回退 off，且跨模型映射不改写 localStorage', () => {
  localStorage.setItem(CHAT_WEB_SEARCH_STORAGE_KEY, 'invalid-mode')
  expect(readChatWebSearchPref()).toBe('off')

  writeChatWebSearchPref('cached')
  expect(readChatWebSearchPref()).toBe('cached')
  expect(resolveChatWebSearch('cached', { protocol: 'claude-cli' }).effective).toBe('live')
  expect(resolveChatWebSearch('cached', { protocol: 'antigravity-cli' }).effective).toBe('off')
  expect(localStorage.getItem(CHAT_WEB_SEARCH_STORAGE_KEY)).toBe('cached')
})
