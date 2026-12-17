import { useCallback, useRef, useState, useSyncExternalStore } from 'react'
import type { AttachmentInput } from '../../shared/attachments'
import type { MentionConversation } from './conversationMentions'
import { folderKey } from './projects'

/**
 * Unsent input of every composer, so leaving a page never loses what was typed or attached.
 *
 * Text and references are mirrored to localStorage without truncation or eviction. If saving fails, the last
 * durable snapshot stays intact and the editor keeps the full in-memory drafts. Attachments remain session-only.
 */

/** A file waiting in a composer. Its bytes never leave memory. */
export interface DraftAttachment { id: number; input: AttachmentInput; imageType?: string; sourceUrl?: string }

interface TextDraft { text: string; references: MentionConversation[]; updatedAt: number }

export const DRAFT_STORAGE_KEY = 'baton.composerDrafts.v1'
const PERSIST_DELAY = 300

/** The draft of an existing conversation. */
export const chatDraftKey = (conversationKey: string) => 'chat:' + conversationKey
/** The new-conversation page of a project; each project keeps its own. */
export const newDraftKey = (repo: string) => 'new:' + (repo ? folderKey(repo) : 'default')

let texts: Map<string, TextDraft> | undefined
const files = new Map<string, DraftAttachment[]>()
const listeners = new Set<() => void>()
const badgeListeners = new Set<() => void>()
let badgeVersion = 0
let timer: ReturnType<typeof setTimeout> | undefined
let saveFailed = false

const isMention = (v: unknown): v is MentionConversation => !!v && typeof v === 'object' &&
  ['id', 'key', 'title', 'prompt', 'mode', 'repoPath'].every(k => typeof (v as Record<string, unknown>)[k] === 'string') &&
  ['turnCount', 'updatedAt'].every(k => typeof (v as Record<string, unknown>)[k] === 'number')

function load(): Map<string, TextDraft> {
  if (texts) return texts
  texts = new Map()
  try {
    const raw = JSON.parse(localStorage.getItem(DRAFT_STORAGE_KEY) ?? '{}')
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) for (const [key, value] of Object.entries(raw)) {
      const d = value as Partial<TextDraft>
      if (!/^(chat|new):/.test(key) || typeof d?.text !== 'string') continue
      const references = Array.isArray(d.references) ? d.references.filter(isMention) : []
      if (d.text || references.length) texts.set(key, { text: d.text, references, updatedAt: Number(d.updatedAt) || 0 })
    }
  } catch { /* A corrupt or unreadable store starts empty. */ }
  return texts
}

/** A failed replacement must never discard older drafts that still exist on disk. */
function persist() {
  timer = undefined
  const drafts = load()
  let failed = false
  try {
    if (drafts.size) localStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify(Object.fromEntries(drafts)))
    else localStorage.removeItem(DRAFT_STORAGE_KEY)
  } catch { failed = true }
  if (saveFailed === failed) return
  saveFailed = failed
  for (const listener of listeners) listener()
}

function changed(persistText: boolean) {
  if (persistText) {
    if (timer) clearTimeout(timer)
    timer = setTimeout(persist, PERSIST_DELAY)
  }
  for (const listener of listeners) listener()
}

/** Writes a pending save now, e.g. before the window closes. */
export function flushDrafts() {
  if (timer === undefined && !saveFailed) return
  clearTimeout(timer)
  persist()
}

if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', event => {
    flushDrafts()
    if (files.size === 0 && !saveFailed) return
    // Electron asks the main process to confirm; this also covers attachments in an inactive conversation.
    event.preventDefault()
    event.returnValue = ''
  })
  window.addEventListener('pagehide', flushDrafts)
}

// The sidebar needs only the presence of text or attachments, never their contents.
const hasText = (value: string | undefined) => value !== undefined && /\S/.test(value)

function badgeChanged(key: string, before: boolean, after: boolean) {
  if (!key.startsWith('chat:') || before === after) return
  badgeVersion++
  for (const listener of badgeListeners) listener()
}

function setTextDraft(key: string, patch: Partial<Pick<TextDraft, 'text' | 'references'>>) {
  const store = load()
  const current = store.get(key) ?? { text: '', references: [], updatedAt: 0 }
  const next = { ...current, ...patch, updatedAt: Date.now() }
  if (next.text === current.text && next.references === current.references) return
  if (!next.text && !next.references.length) store.delete(key)
  else store.set(key, next)
  changed(true)
  if (next.text !== current.text && !files.has(key)) badgeChanged(key, hasText(current.text), hasText(next.text))
}

export const readDraftText = (key: string) => load().get(key)?.text ?? ''
export const readDraftReferences = (key: string) => load().get(key)?.references ?? []
export const readDraftAttachments = (key: string) => files.get(key) ?? []

export const writeDraftText = (key: string, text: string) => setTextDraft(key, { text })
export const writeDraftReferences = (key: string, references: MentionConversation[]) => setTextDraft(key, { references })
export function writeDraftAttachments(key: string, items: DraftAttachment[]) {
  const previous = files.get(key)
  if (previous === items || (!items.length && !previous)) return
  if (items.length) files.set(key, items)
  else files.delete(key)
  changed(false)
  if (!hasText(load().get(key)?.text)) badgeChanged(key, !!previous?.length, !!items.length)
}

/** Forgets a draft: after it was sent, cleared with /clear, or its conversation was deleted. */
export function clearDraft(key: string) {
  const previous = load().get(key)
  const hadText = load().delete(key), hadFiles = files.delete(key)
  if (hadText || hadFiles) changed(hadText)
  badgeChanged(key, hasText(previous?.text) || hadFiles, false)
}

/** Whether a conversation has unsent text or files waiting. */
export function hasComposerDraft(conversationKey: string) {
  const key = chatDraftKey(conversationKey)
  return hasText(load().get(key)?.text) || !!files.get(key)?.length
}

export function subscribeDrafts(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function useDraftSaveFailed() {
  return useSyncExternalStore(subscribeDrafts, () => saveFailed)
}

export function subscribeDraftBadges(listener: () => void) {
  badgeListeners.add(listener)
  return () => { badgeListeners.delete(listener) }
}

/** React snapshot changes only when a conversation gains or loses its draft badge. */
export function useDraftBadgeVersion() {
  return useSyncExternalStore(subscribeDraftBadges, () => badgeVersion)
}

/**
 * State that lives in the draft store under `key`: it starts from what was saved there, writes back on every
 * change, and switches to the other draft when the key changes.
 */
export function useDraftState<T>(key: string | undefined, read: (key: string) => T, write: (key: string, value: T) => void, empty: T) {
  const [state, setState] = useState(() => ({ key, value: key ? read(key) : empty }))
  let value = state.value
  if (state.key !== key) {
    value = key ? read(key) : empty
    setState({ key, value })
  }
  // The newest value, so two updates in one event both apply. The store is written here, in the event,
  // never inside a state updater: listeners elsewhere re-render, which React forbids during this render.
  const latest = useRef({ key, value })
  latest.current = { key, value }
  const set = useCallback((next: T | ((prev: T) => T)) => {
    const base = latest.current.key === key ? latest.current.value : key ? read(key) : empty
    const resolved = typeof next === 'function' ? (next as (prev: T) => T)(base) : next
    latest.current = { key, value: resolved }
    if (key) write(key, resolved)
    setState({ key, value: resolved })
  }, [key])
  return [value, set] as const
}

/** The composer's text, kept as a draft under `key`. */
export const useDraftText = (key: string) => useDraftState(key, readDraftText, writeDraftText, '')

/** Test hook: forget everything held in memory, as after a restart. Storage is left as it is. */
export function resetDraftMemory() {
  if (timer) { clearTimeout(timer); timer = undefined }
  texts = undefined
  saveFailed = false
  files.clear()
  badgeVersion++
}
