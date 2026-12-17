import { msg } from '../../shared/locale'
import { useCallback, useEffect, useMemo } from 'react'
import type { ConversationDigest, JobMode } from '../../shared/types'
import type { HistoryRow } from '../../shared/jobSync'
import { Icon, MODE_META, ModeIcon } from './icons'
import { folderKey } from './projects'
import { cleanError, timeAgo } from './ui'
import { readDraftReferences, useDraftState, writeDraftReferences } from './composerDrafts'

/** How many earlier conversations one message may reference. */
export const MAX_REFERENCES = 3

/** An earlier conversation offered after `@`, and kept as a chip once picked. */
export interface MentionConversation {
  /** A turn id of that conversation; the digest call accepts any of them. */
  id: string
  /** The conversation key (its first turn's conversationId, or that turn's own id). */
  key: string
  title: string
  prompt: string
  mode: JobMode
  turnCount: number
  updatedAt: number
  repoPath: string
}

const lastActive = (turns: readonly HistoryRow[]) =>
  Math.max(...turns.map(t => t.finishedAt ?? t.startedAt ?? t.createdAt))

/**
 * Conversations that can be picked from the box: not deleted or archived, not the one being written in, not already
 * picked. Those of the same project come first, then the most recently active.
 */
export function mentionConversations(conversations: readonly HistoryRow[][] | undefined, currentId: string | undefined,
  repo: string, exclude: readonly string[] = []): MentionConversation[] {
  const here = repo ? folderKey(repo) : ''
  const same = (c: MentionConversation) => here !== '' && folderKey(c.repoPath) === here ? 1 : 0
  return (conversations ?? []).filter(turns => turns.length > 0 && !turns[0].deletedAt
      && !turns.some(turn => turn.archivedAt !== undefined)
      && !(currentId && turns.some(t => t.id === currentId || t.conversationId === currentId)))
    .map((turns): MentionConversation => {
      const first = turns[0], latest = turns[turns.length - 1]
      return { id: first.id, key: first.conversationId ?? first.id, title: first.title || first.prompt.slice(0, 40) || msg('未命名对话'),
        prompt: first.prompt ?? '', mode: latest.mode, turnCount: turns.length, updatedAt: lastActive(turns), repoPath: first.repoPath }
    })
    .filter(c => !exclude.includes(c.id) && !exclude.includes(c.key))
    .sort((a, b) => same(b) - same(a) || b.updatedAt - a.updatedAt)
}

/** With nothing after `@`, the five most recent; otherwise matches on the title or the first message. */
export function matchConversations(list: readonly MentionConversation[], query: string): MentionConversation[] {
  const q = query.trim().toLowerCase()
  if (!q) return list.slice(0, 5)
  return list.filter(c => c.title.toLowerCase().includes(q) || c.prompt.toLowerCase().includes(q)).slice(0, 8)
}

const NO_REFERENCES: MentionConversation[] = []

/**
 * The chips picked for the next message. They live with the page that sends, so it can read and clear them.
 * With `draftKey` they are kept as part of that page's draft. Given the known `conversations`, picks whose
 * conversation was deleted are dropped; archiving only hides them from new picks.
 */
export function useConversationReferences(draftKey?: string, conversations?: readonly HistoryRow[][]) {
  const [items, setItems] = useDraftState(draftKey, readDraftReferences, writeDraftReferences, NO_REFERENCES)
  const alive = useMemo(() => conversations?.length ? new Set(conversations.filter(turns => turns.length && !turns[0].deletedAt)
    .flatMap(turns => [turns[0].id, turns[0].conversationId ?? turns[0].id])) : undefined, [conversations])
  useEffect(() => {
    if (alive && items.some(c => !alive.has(c.key) && !alive.has(c.id))) setItems(prev => prev.filter(c => alive.has(c.key) || alive.has(c.id)))
  }, [alive, items, setItems])
  const add = useCallback((c: MentionConversation) => setItems(prev =>
    prev.some(p => p.id === c.id || p.key === c.key) || prev.length >= MAX_REFERENCES ? prev : [...prev, c]), [setItems])
  const remove = useCallback((id: string) => setItems(prev => prev.filter(p => p.id !== id)), [setItems])
  const clear = useCallback(() => setItems(prev => prev.length ? NO_REFERENCES : prev), [setItems])
  return useMemo(() => ({ items, add, remove, clear, full: items.length >= MAX_REFERENCES }), [items, add, remove, clear])
}
export type ConversationReferences = ReturnType<typeof useConversationReferences>

const FILE_LIMIT = 12

/** The compact block put in front of the message so the model sees what the picked conversations concluded. */
export function formatReferenceBlock(digests: readonly ConversationDigest[]): string {
  if (!digests.length) return ''
  const lines = [msg('【参考历史对话】')]
  for (const d of digests) {
    const summary = d.summary.trim().replace(/\r\n?/g, '\n').replace(/\n\s*\n+/g, '\n').split('\n').join('\n  ')
    lines.push(msg("- 《") + d.title + msg("》（") + (MODE_META[d.mode]?.label ?? d.mode) + msg("，") + d.turnCount + msg(' 轮）：') + (summary || msg('（暂无摘要）')))
    const files = d.changedFiles ?? []
    if (files.length) lines.push(msg('  涉及文件：') + files.slice(0, FILE_LIMIT).join(msg("、")) + (files.length > FILE_LIMIT ? msg(' 等 ') + files.length + msg(' 个') : ''))
  }
  return lines.join('\n') + '\n\n'
}

/**
 * Reads every picked conversation's digest in parallel. One that cannot be read stops the send with its name,
 * so a reference is never dropped without the user knowing.
 */
export async function referencePrefix(items: readonly MentionConversation[]): Promise<string> {
  if (!items.length) return ''
  const results = await Promise.allSettled(items.map(c => window.baton.getConversationDigest(c.id)))
  const digests: ConversationDigest[] = []
  for (const [i, r] of results.entries()) {
    if (r.status === 'rejected') throw new Error(msg('无法读取引用对话《') + items[i].title + msg('》的摘要：') + cleanError(r.reason) + msg('。可以移除这条引用后再发送'))
    digests.push(r.value)
  }
  return formatReferenceBlock(digests)
}

export const mentionMeta = (c: MentionConversation) => MODE_META[c.mode].label + ' · ' + c.turnCount + msg(' 轮 · ') + timeAgo(c.updatedAt)

/** Removable chips for the picked conversations, in the attachments row of the box. */
export function ReferenceChips({ refs, disabled }: { refs?: ConversationReferences; disabled?: boolean }) {
  if (!refs?.items.length) return null
  return <ul className="mention-refs" aria-label={msg("引用的历史对话")}>
    {refs.items.map(c => <li key={c.id} className="mention-ref" title={c.title + '\n' + mentionMeta(c)}>
      <ModeIcon mode={c.mode} size={12}/>
      <span className="mention-ref-kind">{msg("引用")}</span>
      <span className="mention-ref-title">{c.title}</span>
      <button type="button" className="mention-ref-remove" aria-label={msg('移除引用：') + c.title} disabled={disabled}
        onMouseDown={e => e.preventDefault()} onClick={() => refs.remove(c.id)}><Icon name="close" size={11}/></button>
    </li>)}
  </ul>
}
