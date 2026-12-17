import { useEffect, useMemo, useRef, useState } from 'react'
import type { BatonApi, JobInfo } from '../../../shared/types'
import { jobSummary, type JobCursor, type JobSummary } from '../../../shared/jobSync'

type JobApi = Pick<BatonApi, 'listJobs' | 'onJobUpdate'> & Partial<Pick<BatonApi,'syncJobs'|'onJobsChanged'>>
const groupKey = (j: Pick<JobInfo,'id'|'conversationId'>) => j.conversationId ?? j.id
const empty = () => ({ summaries:new Map<string,JobSummary>(), details:new Map<string,JobInfo>(), ready:false })
const legacySummary = (job:JobInfo) => ({...jobSummary(job),prompt:job.prompt})

export function useJobs(selected: string | null, api: JobApi = window.baton) {
  const [rows, setRows] = useState(empty)
  const [error, setError] = useState('')
  const [retryNumber, setRetryNumber] = useState(0)
  const cursor = useRef<JobCursor>(undefined)
  const selectedRow = selected ? rows.summaries.get(selected) : undefined
  const candidateKey = selectedRow && !selectedRow.deletedAt ? groupKey(selectedRow) : undefined
  const selectedArchived = candidateKey !== undefined && rows.summaries.get(candidateKey)?.archivedAt !== undefined
  const selectedKey = selectedArchived ? undefined : candidateKey

  useEffect(() => {
    let live = true
    if (api.syncJobs && api.onJobsChanged) return
    const off = api.onJobUpdate(job => {
      if (live) setRows(prev => ({...prev, summaries:new Map(prev.summaries).set(job.id,legacySummary(job)),
        details:new Map(prev.details).set(job.id,job)}))
    })
    void api.listJobs().then(history => {
      if (!live) return
      setError('')
      setRows(prev => {
        const summaries = new Map(prev.summaries), details = new Map(prev.details)
        for (const j of history) if (!summaries.has(j.id)) { summaries.set(j.id,legacySummary(j)); details.set(j.id,j) }
        return {summaries,details,ready:true}
      })
    }, err => { if (live) setError(String(err)) })
    return () => { live = false; off() }
  }, [api, retryNumber])

  useEffect(() => {
    if (!api.syncJobs || !api.onJobsChanged) return
    const sync = api.syncJobs
    let live = true, reading = false, dirty = true, hydrate = true
    async function drain() {
      if (reading) return
      reading = true
      try {
        while (live && dirty) {
          dirty = false
          const full = hydrate
          const page = await sync(cursor.current,selectedKey,full)
          if (!live) break
          cursor.current = page.cursor
          hydrate = false
          setError('')
          setRows(prev => {
            const summaries = page.reset ? new Map<string,JobSummary>() :
              page.summaries.length ? new Map(prev.summaries) : prev.summaries
            const hasDeletes = page.summaries.some(row => !!row.deletedAt && prev.details.has(row.id))
            const details = full || page.reset ? new Map<string,JobInfo>() :
              page.details.length || hasDeletes ? new Map(prev.details) : prev.details
            for (const row of page.summaries) {
              summaries.set(row.id,row)
              if (row.deletedAt && hasDeletes) details.delete(row.id)
            }
            for (const job of page.details) details.set(job.id,job)
            return {summaries,details,ready:true}
          })
        }
      } catch (err) {
        if (live) setError(String(err))
      } finally { reading = false }
    }
    const off = api.onJobsChanged(() => { dirty = true; void drain() })
    void drain()
    return () => { live = false; off() }
  }, [api, selectedKey, retryNumber])

  const jobs = useMemo(() => [...rows.summaries.values()], [rows.summaries])
  const { conversations, archivedConversations } = useMemo(() => {
    const groups = new Map<string, JobSummary[]>()
    for (const row of [...jobs].sort((a,b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))) {
      if (row.deletedAt) continue
      const key = groupKey(row), group = groups.get(key)
      if (group) group.push(row)
      else groups.set(key,[row])
    }
    const open: JobSummary[][] = [], archived: { turns: JobSummary[]; at: number }[] = []
    for (const [id, turns] of groups) {
      const at = rows.summaries.get(id)?.archivedAt
      if (at === undefined) open.push(turns)
      else archived.push({ turns, at })
    }
    return {
      conversations: open.sort((a,b) => b.at(-1)!.createdAt - a.at(-1)!.createdAt),
      archivedConversations: archived.sort((a,b) => b.at - a.at).map(entry => entry.turns)
    }
  }, [jobs, rows.summaries])
  const selectedGroup = selectedKey && conversations.find(turns => groupKey(turns[0]) === selectedKey)
  const currentChat = useMemo(() => selectedGroup && selectedGroup.every(row => rows.details.has(row.id)) ?
    selectedGroup.map(row => rows.details.get(row.id)!) : undefined, [selectedGroup, rows.details])
  const current = currentChat && selected ? rows.details.get(selected) : undefined
  const working = jobs.filter(j => !j.deletedAt && ['queued', 'planning', 'running'].includes(j.status)).length
  function addStarted(job: JobInfo) {
    setRows(prev => prev.summaries.has(job.id) ? prev : { ...prev,
      summaries:new Map(prev.summaries).set(job.id,jobSummary(job)), details:new Map(prev.details).set(job.id,job) })
  }
  return { jobs, conversations, archivedConversations, selectedArchived, current, currentChat, selectedGroup:selectedGroup || undefined, working, addStarted,
    loading:!!selected && (!rows.ready || (!!selectedGroup && !currentChat)), error, retry:() => setRetryNumber(n => n+1) }
}
