import { msg } from '../../shared/locale'
import { useEffect, useState } from 'react'
import type { JobMode, SkillEntry, SkillScope } from '../../shared/types'

export const SCOPE_LABEL: Record<SkillScope, string> = {
  get project() { return msg('项目') }, get global() { return msg('全局') }, get 'external-project'() { return msg('外部项目') }, get 'external-global'() { return msg('外部全局') }, get builtin() { return msg('内置') }
}
export const isExternalSkill = (scope: SkillScope) => scope === 'external-project' || scope === 'external-global'
export const MODE_LABEL: Record<JobMode, string> = { get auto() { return msg('派单') }, get manual() { return msg('聊天') }, get consensus() { return msg('讨论') } }
export const SKILL_MODES: JobMode[] = ['manual', 'consensus', 'auto']

const NONE: SkillEntry[] = []
const cache = new Map<string, { at: number; result: Promise<SkillEntry[]>; settled: boolean }>()
const listeners = new Set<() => void>()

/** The skills offered in one project, kept for half a minute. A window without the IPC (or a failing one) offers none. */
export function loadSkills(repo: string, returning = false): Promise<SkillEntry[]> {
  const list = window.baton?.listSkills
  if (typeof list !== 'function') return Promise.resolve(NONE)
  const now = Date.now()
  for (const [key, entry] of cache) if (now - entry.at >= 30_000) cache.delete(key)
  const cached = cache.get(repo)
  if (cached && (!returning || !cached.settled || now - cached.at < 1000)) return cached.result
  const result = Promise.resolve().then(() => list(repo || undefined)).then(r => Array.isArray(r) ? r : NONE, () => {
    if (cache.get(repo)?.result === result) cache.delete(repo)
    return NONE
  }).finally(() => {
    const entry = cache.get(repo)
    if (entry?.result === result) entry.settled = true
  })
  cache.set(repo, { at: now, result, settled: false })
  return result
}

/** Called after the settings page saves or deletes a skill, so open message boxes pick the change up at once. */
export function invalidateSkills() {
  cache.clear()
  for (const listener of listeners) listener()
}

/** Recheck on return from an external installer, coalesced with other open boxes, without polling. */
export function useSkills(repo: string): SkillEntry[] {
  const [state, setState] = useState<{ repo: string; list: SkillEntry[] }>()
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    const listener = () => setRevision(n => n + 1)
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }, [])
  useEffect(() => {
    let live = true
    let pending: Promise<SkillEntry[]>
    const refresh = (returning = false) => {
      const request = pending = loadSkills(repo, returning)
      void request.then(list => {
        if (live && pending === request) setState(prev => prev?.repo === repo && prev.list === list ? prev : { repo, list })
      })
    }
    const onFocus = () => refresh(true)
    const onVisible = () => { if (!document.hidden) onFocus() }
    refresh()
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      live = false
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [repo, revision])
  return state?.repo === repo ? state.list : NONE
}

const oneLine = (text: string) => text.trim().replace(/\s+/g, ' ')

/** One line under the trigger: the description, or the body's first line when the description only repeats the title. */
export function skillSummary(skill: SkillEntry) {
  const description = oneLine(skill.description)
  if (description && description !== skill.title) return description
  return skill.content.split(/\r?\n/).map(line => line.replace(/^#+\s*/, '').trim()).find(line => line && line !== skill.title) ?? ''
}

/**
 * Skills matching what follows `/`: trigger first, then title, then description. Skills not meant for the
 * current mode stay available but drop below every fitting one.
 */
export function rankSkills(skills: readonly SkillEntry[], query: string, mode?: JobMode) {
  const q = query.toLowerCase()
  const ranked: { skill: SkillEntry; score: number; offMode: boolean }[] = []
  skills.forEach(skill => {
    const trigger = skill.trigger.toLowerCase()
    const score = !q ? 0 : trigger === q ? 0 : trigger.startsWith(q) ? 1 : trigger.includes(q) ? 2
      : skill.title.toLowerCase().includes(q) ? 3 : oneLine(skill.description).toLowerCase().includes(q) ? 4 : -1
    if (score < 0) return
    const offMode = !!(mode && skill.modes?.length && !skill.modes.includes(mode))
    ranked.push({ skill, score: score + (offMode ? 10 : 0), offMode })
  })
  return ranked.sort((a, b) => a.score - b.score)
}
