import type { JobInfo } from '../../shared/types'

/** One folder however it is spelled: slash direction, case and a trailing separator do not matter on Windows. */
export const folderKey = (path: string) => path.replace(/[\\/]+/g, '/').replace(/\/$/, '').toLowerCase()

export const projectName = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() ?? path

/** The folder a project sits in, shortened in the middle so the drive and the nearest folders stay readable. */
export function parentLabel(path: string, max = 56): string {
  const parts = path.replace(/[\\/]+$/, '').split(/[\\/]/)
  const sep = path.includes('\\') ? '\\' : '/'
  const parent = parts.slice(0, -1).join(sep)
  if (parent.length <= max) return parent
  const tail: string[] = []
  for (let i = parts.length - 2; i > 0 && [...tail, parts[i]].join(sep).length <= max - parts[0].length - 3; i--) tail.unshift(parts[i])
  return parts[0] + sep + '…' + sep + tail.join(sep)
}

export interface RecentProject { path: string; usedAt: number; pinned?: boolean }
/** `hidden` remembers folders removed from the list, so job history does not bring them straight back. */
export interface ProjectStore { recent: RecentProject[]; hidden: string[] }

const KEY = 'baton.projects'
const LIMIT = 30

export function loadProjects(): ProjectStore {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? 'null')
    if (raw && Array.isArray(raw.recent) && Array.isArray(raw.hidden)) {
      return {
        recent: raw.recent.filter((p: RecentProject) => typeof p?.path === 'string' && typeof p.usedAt === 'number'),
        hidden: raw.hidden.filter((k: unknown) => typeof k === 'string')
      }
    }
  } catch { /* a convenience list: start empty if it cannot be read */ }
  return { recent: [], hidden: [] }
}

export function saveProjects(store: ProjectStore) {
  try { localStorage.setItem(KEY, JSON.stringify(store)) } catch { /* only a convenience */ }
}

/** Moves a folder to the front, keeping its pin and the newest spelling of its path. */
export function touchProject(store: ProjectStore, path: string, now = Date.now()): ProjectStore {
  const key = folderKey(path)
  const old = store.recent.find(p => folderKey(p.path) === key)
  const all: RecentProject[] = [{ path, usedAt: now, ...(old?.pinned && { pinned: true }) },
    ...store.recent.filter(p => folderKey(p.path) !== key)]
  // Pinned folders never age out; of the rest, the newest LIMIT stay.
  const kept = new Set(all.filter(p => !p.pinned).slice(0, LIMIT))
  return { recent: all.filter(p => p.pinned || kept.has(p)), hidden: store.hidden.filter(k => k !== key) }
}

export function removeProject(store: ProjectStore, path: string): ProjectStore {
  const key = folderKey(path)
  return { recent: store.recent.filter(p => folderKey(p.path) !== key), hidden: [...new Set([...store.hidden, key])] }
}

export function togglePin(store: ProjectStore, path: string, now = Date.now()): ProjectStore {
  const key = folderKey(path)
  const old = store.recent.find(p => folderKey(p.path) === key)
  const entry = { path: old?.path ?? path, usedAt: old?.usedAt ?? now, ...(!old?.pinned && { pinned: true }) }
  return { recent: [entry, ...store.recent.filter(p => folderKey(p.path) !== key)], hidden: store.hidden.filter(k => k !== key) }
}

export interface ProjectEntry {
  path: string; name: string; key: string; pinned: boolean; current: boolean
  lastActive: number; conversations: number; running: number
}

const LIVE = new Set<JobInfo['status']>(['queued', 'planning', 'running'])

/**
 * Remembered folders plus every folder the job history used, one row per folder:
 * pinned first, then by the latest of last opened and last conversation activity.
 */
export function projectEntries(store: ProjectStore, jobs: Pick<JobInfo,'id'|'repoPath'|'status'|'conversationId'|'createdAt'|'startedAt'|'finishedAt'|'deletedAt'>[], current: string): ProjectEntry[] {
  const rows = new Map<string, ProjectEntry>()
  const hidden = new Set(store.hidden)
  const row = (path: string) => {
    const key = folderKey(path)
    let entry = rows.get(key)
    if (!entry) {
      entry = { path, name: projectName(path), key, pinned: false, current: false, lastActive: 0, conversations: 0, running: 0 }
      rows.set(key, entry)
    }
    return entry
  }
  for (const p of store.recent) Object.assign(row(p.path), { pinned: !!p.pinned, lastActive: p.usedAt })
  const chats = new Map<string, Set<string>>()
  for (const job of jobs) {
    if (job.deletedAt) continue
    const key = folderKey(job.repoPath)
    if (hidden.has(key) && !rows.has(key)) continue
    const entry = row(job.repoPath)
    entry.lastActive = Math.max(entry.lastActive, job.finishedAt ?? job.startedAt ?? job.createdAt)
    if (LIVE.has(job.status)) entry.running++
    const ids = chats.get(key) ?? new Set()
    ids.add(job.conversationId ?? job.id)
    chats.set(key, ids)
  }
  if (current && !hidden.has(folderKey(current))) row(current)
  const currentKey = current && folderKey(current)
  return [...rows.values()].map(entry => ({
    ...entry, current: entry.key === currentKey, conversations: chats.get(entry.key)?.size ?? 0
  })).sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.lastActive - a.lastActive)
}

/** Every word must appear in the name or the path; name hits, then name prefixes, rank first. */
export function filterProjects(entries: ProjectEntry[], query: string): ProjectEntry[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (!words.length) return entries
  const score = (e: ProjectEntry) => {
    const name = e.name.toLowerCase(), path = e.path.toLowerCase()
    if (!words.every(w => name.includes(w) || path.includes(w))) return -1
    return words.filter(w => name.includes(w)).length * 2 + (name.startsWith(words[0]) ? 1 : 0)
  }
  return entries.map(e => ({ e, s: score(e) })).filter(x => x.s >= 0).sort((a, b) => b.s - a.s).map(x => x.e)
}
