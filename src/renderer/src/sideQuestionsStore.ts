import { useCallback, useEffect, useRef, useState } from 'react'
import type { ModelRef, SideQuestionTurn } from '../../shared/types'
import { cleanError } from './ui'
import { appendQuotedText } from './SelectionQuoteBar'

export const SIDE_QUESTIONS_STORAGE_KEY = 'baton.sideQuestions.v1'
export const MAX_SIDE_CONVERSATIONS = 40
export const MAX_SIDE_TURNS = 30

export type SideStatus = 'pending' | 'done' | 'error' | 'stopped'

export interface SideTurn {
  id: string
  question: string
  status: SideStatus
  answer?: string
  error?: string
  model?: ModelRef
  updatedAt: number
}

interface PersistedConversation {
  turns: SideTurn[]
  updatedAt: number
}

export interface SideQuestionsController {
  turns: SideTurn[]
  savedCount: number
  busy: boolean
  draft: string
  setDraft: (next: string | ((prev: string) => string)) => void
  focusNonce: number
  focusInput: () => void
  consumeFocus: () => boolean
  ask: (question: string, replaceId?: string) => void
  stop: () => void
  clear: () => void
  prefillQuote: (selectedText: string) => void
  model?: ModelRef
}

let store: Map<string, PersistedConversation> | undefined
let lastRaw: string | null | undefined
let sequence = 0

const newRequestId = () => 'btw-' + Date.now().toString(36) + '-' + (++sequence).toString(36) + Math.random().toString(36).slice(2, 6)

function isModelRef(v: unknown): v is ModelRef {
  return !!v && typeof v === 'object'
    && typeof (v as Record<string, unknown>).agent === 'string'
    && typeof (v as Record<string, unknown>).model === 'string'
}

function sanitizeTurn(v: unknown): SideTurn | null {
  if (!v || typeof v !== 'object') return null
  const raw = v as Record<string, unknown>
  if (typeof raw.id !== 'string' || !raw.id || typeof raw.question !== 'string' || !raw.question.trim()) return null
  if (raw.status !== 'done' && raw.status !== 'error' && raw.status !== 'stopped') return null
  const turn: SideTurn = {
    id: raw.id,
    question: raw.question,
    status: raw.status,
    updatedAt: typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0
  }
  if (typeof raw.answer === 'string') turn.answer = raw.answer
  if (typeof raw.error === 'string') turn.error = raw.error
  if (isModelRef(raw.model)) turn.model = { agent: raw.model.agent, model: raw.model.model }
  return turn
}

function readStorageRaw(): string | null {
  try {
    return localStorage.getItem(SIDE_QUESTIONS_STORAGE_KEY)
  } catch {
    return null
  }
}

function load(): Map<string, PersistedConversation> {
  const currentRaw = readStorageRaw()
  if (store && currentRaw === lastRaw) return store
  store = new Map()
  lastRaw = currentRaw
  if (!currentRaw) return store
  try {
    const parsed = JSON.parse(currentRaw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const entries: [string, PersistedConversation][] = []
      for (const [key, value] of Object.entries(parsed)) {
        if (!key || !value || typeof value !== 'object') continue
        const rec = value as { turns?: unknown; updatedAt?: unknown }
        if (!Array.isArray(rec.turns)) continue
        const turns = rec.turns.map(sanitizeTurn).filter((t): t is SideTurn => t !== null).slice(-MAX_SIDE_TURNS)
        if (!turns.length) continue
        const updatedAt = typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt)
          ? rec.updatedAt
          : Math.max(0, ...turns.map(t => t.updatedAt))
        entries.push([key, { turns, updatedAt }])
      }
      entries.sort((a, b) => a[1].updatedAt - b[1].updatedAt)
      for (const [key, entry] of entries.slice(-MAX_SIDE_CONVERSATIONS)) store.set(key, entry)
    }
  } catch {
    /* A corrupt or unreadable store starts empty. */
  }
  return store
}

/** Write the newest conversations that fit; drop oldest conversations on QuotaExceededError. */
function persist() {
  const current = load()
  // Reverse first so ties on identical timestamps keep the most recently updated conversation first.
  const entries = [...current.entries()].reverse().sort((a, b) => b[1].updatedAt - a[1].updatedAt).slice(0, MAX_SIDE_CONVERSATIONS)
  for (let keep = entries.length; keep >= 0; keep--) {
    try {
      if (keep) {
        const serialized = JSON.stringify(Object.fromEntries(entries.slice(0, keep)))
        localStorage.setItem(SIDE_QUESTIONS_STORAGE_KEY, serialized)
        lastRaw = serialized
      } else {
        localStorage.removeItem(SIDE_QUESTIONS_STORAGE_KEY)
        lastRaw = null
      }
      if (keep < current.size) {
        store = new Map(entries.slice(0, keep).reverse())
      }
      return
    } catch {
      /* QuotaExceededError or storage unavailable: retry with fewer conversations. */
    }
  }
}

/** Read saved side-question turns for a conversation. Pending turns are never stored or returned. */
export function readSideQuestions(conversationKey: string): SideTurn[] {
  if (!conversationKey) return []
  return (load().get(conversationKey)?.turns ?? []).map(t => ({ ...t }))
}

/** Persist settled side-question turns for a conversation, enforcing per-conversation and global bounds. */
export function writeSideQuestions(conversationKey: string, turns: readonly SideTurn[]) {
  if (!conversationKey) return
  const current = load()
  const settled = turns.filter(t => t.status !== 'pending').slice(-MAX_SIDE_TURNS)
  if (!settled.length) {
    if (!current.delete(conversationKey)) return
    persist()
    return
  }
  const updatedAt = Math.max(Date.now(), ...settled.map(t => t.updatedAt))
  current.delete(conversationKey)
  current.set(conversationKey, { turns: settled, updatedAt })
  while (current.size > MAX_SIDE_CONVERSATIONS) {
    const oldest = current.keys().next().value
    if (oldest === undefined) break
    current.delete(oldest)
  }
  persist()
}

/** Remove all saved side-question history for a conversation (used by Clear and Conversation deletion). */
export function clearSideQuestions(conversationKey: string) {
  if (!conversationKey) return
  if (load().delete(conversationKey)) persist()
}

/** Test hook: drop the in-memory cache so the next read parses localStorage from scratch, simulating a restart. */
export function resetSideQuestionsMemory() {
  store = undefined
  lastRaw = undefined
}

function cancelRequest(requestId: string) {
  void Promise.resolve().then(() => window.baton.cancelSideQuestion(requestId)).catch(() => { /* already finished */ })
}

/**
 * Conversation-scoped `/btw` controller owned by `ConversationPane` (NOT `Workbench`).
 * Switching workbench tabs, closing/reopening the workbench, or receiving new main turns never cancels
 * an in-flight side question; only leaving the conversation, clicking Stop, or clearing history cancels it.
 */
export function useSideQuestions(
  conversationKey: string,
  conversationId: string,
  defaultModel?: ModelRef
): SideQuestionsController {
  const [turns, setTurns] = useState<SideTurn[]>(() => readSideQuestions(conversationKey))
  const [draft, setDraft] = useState('')
  const [focusNonce, setFocusNonce] = useState(0)

  const keyRef = useRef(conversationKey)
  const conversationIdRef = useRef(conversationId)
  conversationIdRef.current = conversationId
  const turnsRef = useRef(turns)
  turnsRef.current = turns
  const activeRef = useRef<string | null>(null)
  const mountedRef = useRef(true)
  const pendingFocusRef = useRef(false)

  useEffect(() => {
    mountedRef.current = true
    if (keyRef.current !== conversationKey) {
      const prevId = activeRef.current
      activeRef.current = null
      if (prevId) cancelRequest(prevId)
      keyRef.current = conversationKey
      const loaded = readSideQuestions(conversationKey)
      turnsRef.current = loaded
      setTurns(loaded)
      setDraft('')
    }
    return () => {
      mountedRef.current = false
      const pendingId = activeRef.current
      activeRef.current = null
      if (pendingId) cancelRequest(pendingId)
    }
  }, [conversationKey])

  const commitTurns = useCallback((updater: (prev: SideTurn[]) => SideTurn[], shouldPersist: boolean) => {
    const next = updater(turnsRef.current)
    turnsRef.current = next
    setTurns(next)
    if (shouldPersist) writeSideQuestions(keyRef.current, next)
  }, [])

  const settle = useCallback((forKey: string, id: string, patch: Partial<SideTurn>) => {
    if (activeRef.current !== id || keyRef.current !== forKey) return
    activeRef.current = null
    if (!mountedRef.current) return
    const now = Date.now()
    commitTurns(prev => prev.map(t => t.id === id && t.status === 'pending'
      ? { ...t, ...patch, updatedAt: now }
      : t), true)
  }, [commitTurns])

  const ask = useCallback((question: string, replaceId?: string) => {
    const q = question.trim()
    if (!q || activeRef.current) return
    const id = newRequestId()
    const forKey = keyRef.current
    const all = turnsRef.current
    const at = replaceId ? all.findIndex(t => t.id === replaceId) : -1
    const history: SideQuestionTurn[] = (at >= 0 ? all.slice(0, at) : all)
      .filter(t => t.status === 'done')
      .map(t => ({ question: t.question, answer: t.answer ?? '' }))
    activeRef.current = id
    const turn: SideTurn = { id, question: q, status: 'pending', updatedAt: Date.now() }
    commitTurns(prev => (at >= 0 ? prev.map(t => t.id === replaceId ? turn : t) : [...prev, turn]).slice(-MAX_SIDE_TURNS), false)
    let call: Promise<{ answer: string; model: ModelRef }>
    try {
      call = window.baton.askSideQuestion({ requestId: id, conversationId: conversationIdRef.current, question: q, history })
    } catch (err) {
      call = Promise.reject(err)
    }
    call.then(
      result => settle(forKey, id, { status: 'done', answer: result.answer, model: result.model }),
      err => settle(forKey, id, { status: 'error', error: cleanError(err) })
    )
  }, [commitTurns, settle])

  const stop = useCallback(() => {
    const id = activeRef.current
    if (!id) return
    activeRef.current = null
    cancelRequest(id)
    const now = Date.now()
    commitTurns(prev => prev.map(t => t.id === id && t.status === 'pending'
      ? { ...t, status: 'stopped', updatedAt: now }
      : t), true)
  }, [commitTurns])

  const clear = useCallback(() => {
    const id = activeRef.current
    if (id) {
      activeRef.current = null
      cancelRequest(id)
    }
    turnsRef.current = []
    setTurns([])
    clearSideQuestions(keyRef.current)
  }, [])

  const focusInput = useCallback(() => {
    pendingFocusRef.current = true
    setFocusNonce(n => n + 1)
  }, [])

  const consumeFocus = useCallback(() => {
    if (!pendingFocusRef.current) return false
    pendingFocusRef.current = false
    return true
  }, [])

  const prefillQuote = useCallback((selectedText: string) => {
    pendingFocusRef.current = true
    setDraft(prev => appendQuotedText(prev, selectedText))
    setFocusNonce(n => n + 1)
  }, [])

  const busy = turns.some(t => t.status === 'pending')
  const savedCount = turns.filter(t => t.status !== 'pending').length
  const model = turns.findLast(t => t.model)?.model ?? defaultModel

  return {
    turns,
    savedCount,
    busy,
    draft,
    setDraft,
    focusNonce,
    focusInput,
    consumeFocus,
    ask,
    stop,
    clear,
    prefillQuote,
    model
  }
}
