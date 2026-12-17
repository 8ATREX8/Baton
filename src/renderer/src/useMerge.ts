import { msg } from '../../shared/locale'
import { useCallback, useSyncExternalStore } from 'react'
import type { JobInfo, MergeResult } from '../../shared/types'
import { canMerge, isPartialDelivery } from '../../shared/jobs'
import { cleanError } from './ui'

/**
 * One merge state per job, shared by every control that can merge it: the button under the turn and the
 * merge bar on the panel's 改动 page. While one of them is merging, the other shows the same progress and
 * cannot start a second merge. A job's state is dropped once nothing shows that job any more.
 */
interface MergeState { result?: MergeResult; pending: boolean; error: string }
const IDLE: MergeState = { pending: false, error: '' }
const states = new Map<string, MergeState>()
const listeners = new Map<string, Set<() => void>>()

function update(id: string, next: MergeState) {
  states.set(id, next)
  listeners.get(id)?.forEach(listener => listener())
}

function subscribe(id: string, listener: () => void) {
  const set = listeners.get(id) ?? new Set()
  set.add(listener)
  listeners.set(id, set)
  return () => {
    set.delete(listener)
    if (set.size) return
    listeners.delete(id)
    if (!states.get(id)?.pending) states.delete(id)
  }
}

export function useMerge(saved: JobInfo) {
  const id = saved.id
  const read = () => states.get(id) ?? IDLE
  // The same snapshot when a turn is rendered to static markup, as some tests do.
  const state = useSyncExternalStore(useCallback(listener => subscribe(id, listener), [id]), read, read)
  const merged = state.result?.ok ? state.result : undefined
  // The merge reply carries the merged job before the next job event does.
  const job = merged?.job.status === 'merged' && saved.status !== 'merged' ? merged.job : saved
  const eligible = canMerge(job)
  const partial = isPartialDelivery(job)
  const blocked = eligible && state.result?.ok === false ? state.result : undefined
  const check = job.finalCheck
  const retryFinal = !!check && (check.status === 'timed-out' || check.status === 'interrupted') &&
    (!blocked || blocked.summary === check.detail?.split('\n')[0])
  const checking = check?.status === 'running'
  const checkKindLabel = check?.mode === 'related' ? msg('相关检查') : msg('全量检查')
  const label = checking ? msg("正在运行合并前{0}…", checkKindLabel) : state.pending ? msg('正在合并到 ') + job.baseBranch + '…'
    : retryFinal ? msg('重新验证此版本') : blocked ? msg('重试合并') : partial ? msg('合并已通过部分') : msg('合并到 ') + job.baseBranch

  async function merge(options?: { forceFullCheck?: boolean }) {
    const current = states.get(id) ?? IDLE
    if (!eligible || current.pending || checking) return
    if (partial && !confirm(msg('确认合并一份已独立验收、与受阻改动隔离的提交？其余草稿保留。'))) return
    update(id, { ...current, pending: true, error: '' })
    try {
      const result = options?.forceFullCheck
        ? await window.baton.merge(id, { forceFullCheck: true })
        : retryFinal && check
          ? await window.baton.merge(id, {
              revision: check.revision,
              targetHead: check.targetHead,
              ...(check.mode === 'full' ? { forceFullCheck: true } : {})
            })
          : await window.baton.merge(id)
      update(id, { result, pending: false, error: '' })
    } catch (err) {
      update(id, { ...(states.get(id) ?? IDLE), pending: false, error: cleanError(err) })
    }
  }

  return { job, eligible, partial, blocked, merged, check, retryFinal, checking, pending: state.pending, error: state.error, label, merge,
    title: retryFinal ? msg("{0}通过后继续合并", checkKindLabel) : undefined }
}
