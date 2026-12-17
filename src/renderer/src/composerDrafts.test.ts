// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  chatDraftKey, clearDraft, DRAFT_STORAGE_KEY, flushDrafts, hasComposerDraft, newDraftKey,
  readDraftAttachments, readDraftReferences, readDraftText, resetDraftMemory, subscribeDraftBadges, subscribeDrafts, writeDraftAttachments,
  writeDraftReferences, writeDraftText
} from './composerDrafts'
import type { MentionConversation } from './conversationMentions'

const ref: MentionConversation = { id: 'r1', key: 'r1', title: '发布', prompt: '发布', mode: 'auto', turnCount: 2, updatedAt: 5, repoPath: 'C:/p' }
const stored = () => JSON.parse(localStorage.getItem(DRAFT_STORAGE_KEY) ?? '{}')

beforeEach(() => { resetDraftMemory(); localStorage.clear(); vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); resetDraftMemory(); localStorage.clear() })

it('keys drafts by conversation, and new-conversation drafts by project folder', () => {
  expect(chatDraftKey('c1')).toBe('chat:c1')
  expect(newDraftKey('')).toBe('new:default')
  expect(newDraftKey('C:\\Work\\Shop\\')).toBe(newDraftKey('c:/work/shop'))
})

it('saves text and references a moment after typing, and reads them back after a restart', () => {
  writeDraftText('chat:a', '第一版')
  writeDraftReferences('chat:a', [ref])
  expect(localStorage.getItem(DRAFT_STORAGE_KEY)).toBeNull()
  vi.advanceTimersByTime(300)
  expect(stored()['chat:a']).toMatchObject({ text: '第一版', references: [ref] })
  resetDraftMemory()
  expect(readDraftText('chat:a')).toBe('第一版')
  expect(readDraftReferences('chat:a')).toEqual([ref])
})

it('keeps attachments in memory only, and they are gone after a restart', () => {
  const file = { id: 1, input: { name: 'a.png', mimeType: 'image/png', data: new Uint8Array([1, 2, 3]) } }
  writeDraftAttachments('chat:a', [file])
  writeDraftText('chat:a', 'x')
  flushDrafts()
  expect(readDraftAttachments('chat:a')).toEqual([file])
  expect(localStorage.getItem(DRAFT_STORAGE_KEY)).not.toContain('a.png')
  resetDraftMemory()
  expect(readDraftAttachments('chat:a')).toEqual([])
})

it('preserves full edited text including Unicode across restart, and never evicts older drafts', () => {
  const payload = 'x'.repeat(31_999) + '🧪' + '末尾'.repeat(600)
  writeDraftText('chat:long', payload)
  expect(readDraftText('chat:long')).toBe(payload)
  for (let i = 0; i < 45; i++) writeDraftText('chat:' + i, 'd' + i)
  flushDrafts()
  expect(Object.keys(stored())).toHaveLength(46)
  resetDraftMemory()
  expect(readDraftText('chat:long')).toBe(payload)
  expect(readDraftText('chat:0')).toBe('d0')
})

it('preserves the last saved snapshot on quota failure, warns on exit and retries without truncating', () => {
  writeDraftText('chat:old', 'old')
  flushDrafts()
  const previous = localStorage.getItem(DRAFT_STORAGE_KEY)
  const real = localStorage.setItem.bind(localStorage)
  const setter = vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new DOMException('full', 'QuotaExceededError') })
  const leave = () => {
    const event = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(event)
    return event.defaultPrevented
  }
  try {
    writeDraftText('chat:new', 'new')
    expect(() => flushDrafts()).not.toThrow()
    expect(localStorage.getItem(DRAFT_STORAGE_KEY)).toBe(previous)
    expect(readDraftText('chat:new')).toBe('new')
    expect(leave()).toBe(true)
    setter.mockImplementation(real)
    expect(leave()).toBe(false)
    expect(stored()).toMatchObject({ 'chat:old': { text: 'old' }, 'chat:new': { text: 'new' } })
  } finally {
    setter.mockRestore()
    localStorage.setItem = real
  }
})

it('guards an unsent attachment in any draft, but allows closing after it is removed', () => {
  const key = 'chat:inactive'
  writeDraftAttachments(key, [{ id: 0, input: { name: 'note.txt', data: new Uint8Array([4]) } }])
  const event = new Event('beforeunload', { cancelable: true })
  window.dispatchEvent(event)
  expect(event.defaultPrevented).toBe(true)
  writeDraftAttachments(key, [])
  const empty = new Event('beforeunload', { cancelable: true })
  window.dispatchEvent(empty)
  expect(empty.defaultPrevented).toBe(false)
})

it('ignores a corrupt store and malformed entries', () => {
  localStorage.setItem(DRAFT_STORAGE_KEY, '{not json')
  expect(readDraftText('chat:a')).toBe('')
  resetDraftMemory()
  localStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify({ 'chat:a': { text: 'ok', references: [ref, { id: 1 }] }, 'evil': { text: 'x' }, 'chat:b': { text: 5 } }))
  expect(readDraftText('chat:a')).toBe('ok')
  expect(readDraftReferences('chat:a')).toEqual([ref])
  expect(readDraftText('evil')).toBe('')
  expect(readDraftText('chat:b')).toBe('')
})

it('reports a conversation draft only for real text or files, notifies subscribers, and clears everything at once', () => {
  const seen = vi.fn()
  const stop = subscribeDrafts(seen)
  writeDraftText(chatDraftKey('a'), '  \n ')
  expect(hasComposerDraft('a')).toBe(false)
  writeDraftReferences(chatDraftKey('a'), [ref])
  expect(hasComposerDraft('a')).toBe(false)
  writeDraftAttachments(chatDraftKey('a'), [{ id: 0, input: { name: 'n.txt', data: new Uint8Array(1) } }])
  expect(hasComposerDraft('a')).toBe(true)
  expect(seen).toHaveBeenCalledTimes(3)
  clearDraft(chatDraftKey('a'))
  expect(hasComposerDraft('a')).toBe(false)
  expect(readDraftReferences(chatDraftKey('a'))).toEqual([])
  flushDrafts()
  expect(stored()).toEqual({})
  stop()
  writeDraftText(chatDraftKey('a'), 'x')
  expect(seen).toHaveBeenCalledTimes(4)
})

it('notifies sidebar only when a conversation badge appears or disappears', () => {
  const seen = vi.fn(), off = subscribeDraftBadges(seen)
  const chat = chatDraftKey('x')
  const file = { id: 0, input: { name: 'note.txt', data: new Uint8Array(1) } }
  writeDraftText(newDraftKey(''), 'does not appear in history')
  writeDraftReferences(chat, [ref])
  writeDraftText(chat, '  ')
  expect(seen).not.toHaveBeenCalled()
  writeDraftText(chat, 'first')
  writeDraftText(chat, 'first more')
  writeDraftAttachments(chat, [file])
  writeDraftText(chat, '')
  expect(seen).toHaveBeenCalledTimes(1)
  writeDraftAttachments(chat, [])
  expect(seen).toHaveBeenCalledTimes(2)
  writeDraftAttachments(chat, [file])
  clearDraft(chat)
  expect(seen).toHaveBeenCalledTimes(4)
  off()
})
