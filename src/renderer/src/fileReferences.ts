// Which repository files a discussion's participants read or named, as repository-relative paths.
import type { TaskEvent } from '../../shared/types'
import { PATH_TOOLS } from './views'

export interface FileReference { path: string; by: string[]; read: boolean; cited: boolean }
export interface ReferenceSource { label: string; events: TaskEvent[]; texts: (string | undefined)[] }

const SEARCH_TOOLS = new Set(['Grep', 'Glob', 'grep_search', 'search_files', 'find_by_name'])
const PATH_KEYS = ['file_path', 'path', 'file', 'notebook_path', 'Path', 'AbsolutePath', 'TargetFile'] as const

const slashes = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '')

/**
 * A path as the repository sees it: forward slashes, no checkout prefix, no ./, no :line or #L anchor.
 * Paths outside the repository (another absolute folder, or one that climbs out with ..) are dropped.
 */
export function normalizeRepoPath(raw: string, roots: string[]): string | undefined {
  let p = slashes(raw.trim().replace(/^[`'"<(\[]+|[`'">)\],.;:，。；、]+$/g, ''))
  p = p.replace(/#L\d+(?:-L?\d+)?$/i, '').replace(/:\d+(?::\d+)?(?:-\d+)?$/, '')
  if (/^[A-Za-z]:\//.test(p) || p.startsWith('/')) {
    const lower = p.toLowerCase()
    const root = roots.map(r => slashes(r).toLowerCase()).filter(Boolean).find(r => lower === r || lower.startsWith(r + '/'))
    if (root) p = p.slice(root.length + 1)
    else {
      // Baton runs participants in its own checkouts: …/worktrees/<repo-id>/<job or attempt>/<repository path>
      const inTree = /\/worktrees\/[^/]+\/[^/]+\/(.+)$/i.exec(p)
      if (!inTree) return
      p = inTree[1]
    }
  }
  p = p.replace(/^(?:\.\/)+/, '')
  if (!p || /^[a-z][a-z0-9+.-]*:/i.test(p) || p.split('/').some(seg => seg === '..' || seg === '')) return
  return p
}

/** Files a tool call read or searched in. */
export function toolTargets(e: TaskEvent['event']): string[] {
  if (e.kind !== 'tool' || !(PATH_TOOLS.has(e.name) || SEARCH_TOOLS.has(e.name))) return []
  let value: unknown = e.detail
  try { if (e.detail.trimStart().startsWith('{')) value = JSON.parse(e.detail) } catch { /* a plain path */ }
  const found = typeof value === 'string' ? (PATH_TOOLS.has(e.name) ? [value] : [])
    : value && typeof value === 'object' ? PATH_KEYS.map(k => (value as Record<string, unknown>)[k]).filter((v): v is string => typeof v === 'string') : []
  // A search names a folder more often than a file; keep only what looks like a file.
  return found.filter(p => p.trim() && (PATH_TOOLS.has(e.name) || /\.[A-Za-z][\w]{0,7}$/.test(p)))
}

const LINK = /\]\(<?([^)>\s]+)>?\)/g
const PATHISH = /(?:[A-Za-z]:[\\/]|\.{1,2}[\\/]|[\\/])?(?:[\w@.-]+[\\/])+[\w@-][\w@.-]*\.[A-Za-z][\w]{0,7}(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)?/g

/** Paths an answer names outright: a Markdown link target, or anything with a folder and an extension. */
export function textTargets(text: string | undefined): string[] {
  if (!text) return []
  const plain = text.replace(/https?:\/\/\S+/g, ' ')
  return [...[...plain.matchAll(LINK)].map(m => m[1]), ...(plain.replace(LINK, ']').match(PATHISH) ?? [])]
}

export function collectReferences(sources: ReferenceSource[], roots: string[]): FileReference[] {
  const all = new Map<string, { by: Set<string>; read: boolean; cited: boolean }>()
  const add = (raw: string, label: string, kind: 'read' | 'cited') => {
    const path = normalizeRepoPath(raw, roots)
    if (!path) return
    const entry = all.get(path) ?? { by: new Set(), read: false, cited: false }
    entry.by.add(label)
    entry[kind] = true
    all.set(path, entry)
  }
  for (const s of sources) {
    for (const { event } of s.events) for (const p of toolTargets(event)) add(p, s.label, 'read')
    for (const text of s.texts) for (const p of textTargets(text)) add(p, s.label, 'cited')
  }
  return [...all].map(([path, e]) => ({ path, by: [...e.by], read: e.read, cited: e.cited }))
    .sort((a, b) => a.path.localeCompare(b.path))
}
