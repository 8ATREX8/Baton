import { msg } from '../../shared/locale'
// Above the 文件 tree of a discussion: every repository file the participants read or named, once each.
import { useEffect, useState } from 'react'
import type { JobInfo } from '../../shared/types'
import { modelLabel, type Models } from './ui'
import { Icon } from './icons'
import { collectReferences, type FileReference } from './fileReferences'
import { splitModelLabel } from './consensusParts'

export default function DiscussionReferences({ job, models, onOpen }: { job: JobInfo; models: Models | null; onOpen: (path: string) => void }) {
  const [refs, setRefs] = useState<FileReference[]>([])
  const opinions = job.consensus?.opinions ?? []
  // Re-read when a participant finishes; the list is a summary, not a live feed.
  const key = job.status + opinions.map(o => o.status).join()
  useEffect(() => {
    let alive = true
    const roots = [job.repoRoot, job.repoPath, job.worktreePath].filter((r): r is string => !!r)
    void Promise.all(opinions.map(async o => ({
      label: splitModelLabel(modelLabel(models, o.ref, job.connectionSnapshot)).name,
      events: await window.baton.getEvents(o.streamId).catch(() => []),
      texts: [o.recommendation, o.reasoning]
    }))).then(sources => { if (alive) setRefs(collectReferences(sources, roots)) })
    return () => { alive = false }
  }, [job.id, key])
  if (!refs.length) return null
  return <details className="ds-refs" open>
    <summary>{msg("AI 查阅与引用文件")} <small>{refs.length}</small></summary>
    <ul>{refs.map(r => <li key={r.path}>
      <button type="button" data-path={r.path} title={r.path + '\n' + [r.read && msg('查阅'), r.cited && msg('引用')].filter(Boolean).join(msg("、")) + ' · ' + r.by.join(msg("、"))}
        onClick={() => onOpen(r.path)}>
        <Icon name="file" size={13}/><span className="ds-ref-path">{r.path}</span>
        <span className="ds-ref-tags">{r.read && <i>{msg("查阅")}</i>}{r.cited && <i className="cited">{msg("引用")}</i>}<small>{r.by.join(msg("、"))}</small></span>
      </button></li>)}</ul>
  </details>
}
