import { msg } from '../../shared/locale'
import { useEffect, useRef, useState, type RefObject } from 'react'
import type { JobInfo } from '../../shared/types'
import { JOB_STATUS_LABEL } from './ui'

/** The first thing a person would read in the reply, for the hover preview. */
function excerpt(job: JobInfo): string {
  return job.answer || job.consensus?.synthesis?.decision || (!job.finalReview?.stale && job.finalReview?.summary) || job.planSummary ||
    job.error?.split('\n', 1)[0] || JOB_STATUS_LABEL[job.status]
}

/** One tick per question along the left edge of the conversation; hover to preview, click to jump. */
export default function QuestionRail({ turns, scroller, onJump }: {
  turns: JobInfo[]; scroller: RefObject<HTMLDivElement | null>; onJump: (job: JobInfo) => void
}) {
  const [inView, setInView] = useState<string>()
  const [peek, setPeek] = useState<{ job: JobInfo; top: number } | null>(null)
  const rail = useRef<HTMLElement>(null)

  useEffect(() => {
    const viewport = scroller.current
    if (!viewport) return
    const update = () => {
      // The turn being read is the last one whose question has reached the top of the viewport.
      const line = viewport.getBoundingClientRect().top + 80
      let id: string | undefined = turns[0]?.id
      for (const job of turns) {
        const el = document.getElementById('turn-' + job.id)
        if (el && el.getBoundingClientRect().top <= line) id = job.id
      }
      // Scrolled to the end, the newest question is the one being read even when it sits low on screen.
      if (viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop < 24) id = turns.at(-1)?.id
      setInView(id)
    }
    update()
    viewport.addEventListener('scroll', update, { passive: true })
    const observer = new ResizeObserver(update)
    if (viewport.firstElementChild) observer.observe(viewport.firstElementChild)
    return () => {
      viewport.removeEventListener('scroll', update)
      observer.disconnect()
    }
  }, [scroller, turns])

  function show(job: JobInfo, tick: HTMLElement) {
    const host = rail.current?.parentElement?.getBoundingClientRect()
    if (!host) return
    const r = tick.getBoundingClientRect()
    // Keep the card inside the conversation area even for the first and last ticks.
    setPeek({ job, top: Math.min(Math.max(r.top + r.height / 2 - host.top, 70), host.height - 70) })
  }

  return <>
    <nav className="question-rail" ref={rail} aria-label={msg("本次对话的问题")} onMouseLeave={() => setPeek(null)}>
      {turns.map((job, i) => <button key={job.id} className="rail-tick" data-question-id={job.id}
        aria-label={msg('第 {0} 个问题：', i + 1) + job.prompt} aria-current={job.id === inView ? 'location' : undefined}
        onMouseEnter={e => show(job, e.currentTarget)} onFocus={e => show(job, e.currentTarget)} onBlur={() => setPeek(null)}
        onClick={() => onJump(job)}/>)}
    </nav>
    {peek && <div className="rail-peek" style={{ top: peek.top }} aria-hidden="true">
      <b>{peek.job.prompt}</b>
      <p>{excerpt(peek.job)}</p>
    </div>}
  </>
}
