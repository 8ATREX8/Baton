import { fallbackDescription, fallbackLabel, fallbackReason } from './ipcStatus'
import { msg, currentLocale, displayLabel } from '../../shared/locale'
import { useContext, useEffect, useRef, useState } from 'react'
import type { RoleReselection } from '../../shared/roleAuthorization'
import type { JobInfo, ModelRef, SubtaskFallbacks, SubtaskInfo } from '../../shared/types'
import { AvailabilityContext } from './AvailabilityBar'
import { modelLabel, type Models } from './ui'

type Props = {job:JobInfo; task:SubtaskInfo; models:Models | null; busy:boolean; allowFallback:boolean; act:(fn:() => Promise<unknown>) => Promise<void>}

function optionLabel(choice: RoleReselection) {
  return choice.label ? fallbackLabel(choice.label) : fallbackDescription(choice.description)
}

function renderChoices(choices: RoleReselection[]) {
  if (!choices.some(c => c.group)) return choices.map((c, i) => <option key={i} value={String(i)}>{optionLabel(c)}</option>)
  const sections: { group: string; items: { choice: RoleReselection; index: number }[] }[] = []
  for (let i = 0; i < choices.length; i++) {
    const choice = choices[i], group = choice.group ?? msg('其他可用模型')
    const existing = sections.find(s => s.group === group)
    if (existing) existing.items.push({ choice, index: i })
    else sections.push({ group, items: [{ choice, index: i }] })
  }
  return sections.map(section => <optgroup key={section.group} label={displayLabel(section.group)}>
    {section.items.map(({ choice, index }) => <option key={index} value={String(index)}>{optionLabel(choice)}</option>)}
  </optgroup>)
}

export default function SubtaskFallback({job,task,models,busy,allowFallback,act}:Props) {
  const rows = useContext(AvailabilityContext)?.rows
  const [options,setOptions] = useState<SubtaskFallbacks>()
  const [picked,setPicked] = useState<ModelRef>()
  const [message,setMessage] = useState('')
  const [alternative,setAlternative] = useState('')
  const [choosing,setChoosing] = useState(false)
  const [refresh,setRefresh] = useState(0)
  const generation = useRef(0), submitting = useRef(false)
  useEffect(() => {
    const request = ++generation.current
    setOptions(undefined)
    setPicked(undefined)
    setChoosing(false)
    setAlternative('')
    if (window.baton.getSubtaskFallbacks) {
      window.baton.getSubtaskFallbacks(job.id,task.id).then(next => {
        if (request === generation.current) setOptions(next)
      }, () => { /* Ordinary continuation stays available if fallback choices cannot be read. */ })
    }
    return () => { generation.current++ }
  },[job.id,task.id,allowFallback,rows,refresh])
  const until = options?.until
  useEffect(() => {
    if (until === undefined || until <= Date.now()) return
    const timer = setTimeout(() => setRefresh(n => n + 1), Math.min(until - Date.now(),2_147_483_647))
    return () => clearTimeout(timer)
  },[until])
  const name = (ref:ModelRef) => modelLabel(models,ref,job.connectionSnapshot)
  function confirm() {
    if (!allowFallback || busy || submitting.current || !picked || !options?.expectedDraftSha) return
    submitting.current = true
    const request = generation.current, target = picked, sha = options.expectedDraftSha
    void act(async () => {
      try {
        const fresh = await window.baton.getSubtaskFallbacks(job.id,task.id)
        if (request !== generation.current) return
        setPicked(undefined)
        if (fresh.expectedDraftSha !== sha || !fresh.choices.some(r => r.model === target.model && r.agent === target.agent)) {
          setOptions(fresh)
          setMessage(msg('草稿或可用模型已变化，请重新选择。'))
          return
        }
        await window.baton.run({retrySubtask:{jobId:job.id,subtaskId:task.id,fallbackRef:target,expectedDraftSha:sha}})
        if (request === generation.current) setOptions(undefined)
      } catch (error) {
        if (request === generation.current) { setPicked(undefined); setRefresh(n => n + 1) }
        throw error
      } finally { submitting.current = false }
    })
  }
  return <>
    {until !== undefined && until > Date.now() && <small className="fallback-until">{msg("预计")} {new Date(until).toLocaleTimeString(currentLocale(),{hour:'2-digit',minute:'2-digit',hour12:false})} {msg("恢复，可届时手动续接。")}</small>}
    {allowFallback && options?.expectedDraftSha && (picked ? <div role="group" aria-label={msg("确认低档备用续接")} className="fallback-confirm">
      <p>{msg("改用")} {name(picked)} {msg("可能降低质量。高档模型的原草稿会保留，本次接手这份草稿继续修改。")}</p>
      <button type="button" className="turn-action" disabled={busy} onClick={() => setPicked(undefined)}>{msg("取消低档续接")}</button>
      <button type="button" className="turn-action" disabled={busy} onClick={confirm}>{msg("确认使用低档备用")}</button>
    </div> : options.choices.map(ref => <button type="button" key={JSON.stringify([ref.agent,ref.model])} className="turn-action" disabled={busy}
      onClick={() => { setPicked(ref); setMessage('') }}>{msg("低档备用续接（")}{name(ref)}{msg("）")}{job.subtasks.length > 1 && ' · ' + task.title}</button>))}
    {options?.reselect && (options.reselect.optional ? <>
      {options.reselect.choices.length>0 && <button type="button" className="turn-action" aria-expanded={choosing}
        disabled={busy} onClick={()=>setChoosing(v=>!v)}>{msg("换模型验收")}</button>}
      {choosing && <div className="fallback-reselect">
        <p>{fallbackReason(options.reselect.reason)}</p>
        <div role="group" aria-label={msg("重新授权此步骤")} className="fallback-reselect-form">
          <select aria-label={msg("替代模型")} value={alternative} onChange={e=>setAlternative(e.target.value)}>
            <option value="">{msg("选择替代项")}</option>
            {renderChoices(options.reselect.choices)}
          </select>
          {alternative !== '' && <p className="fallback-choice">{fallbackDescription(options.reselect.choices[Number(alternative)]?.description ?? '')}</p>}
          <button type="button" className="turn-action" disabled={busy || alternative===''} onClick={()=>{
            const reselect=options.reselect?.choices[Number(alternative)]
            if (!reselect || busy || submitting.current) return
            submitting.current = true
            void act(async ()=>{
              try { await window.baton.run({retrySubtask:{jobId:job.id,subtaskId:task.id,reselect}}) }
              finally { submitting.current = false }
            })
          }}>{msg("确认更换并续接")}</button>
        </div>
      </div>}
    </> : <div className="fallback-reselect">
      <p>{fallbackReason(options.reselect.reason)}</p>
      {options.reselect.choices.length>0 && <button type="button" className="turn-action" aria-expanded={choosing}
        disabled={busy} onClick={()=>setChoosing(v=>!v)}>{msg("重新选择模型")}</button>}
      {choosing && <div role="group" aria-label={msg("重新授权此步骤")} className="fallback-reselect-form">
        <select aria-label={msg("替代模型")} value={alternative} onChange={e=>setAlternative(e.target.value)}>
          <option value="">{msg("选择替代项")}</option>
          {renderChoices(options.reselect.choices)}
        </select>
        {alternative !== '' && <p className="fallback-choice">{fallbackDescription(options.reselect.choices[Number(alternative)]?.description ?? '')}</p>}
        <button type="button" className="turn-action" disabled={busy || alternative===''} onClick={()=>{
          const reselect=options.reselect?.choices[Number(alternative)]
          if (!reselect || busy || submitting.current) return
          submitting.current = true
          void act(async ()=>{
            try { await window.baton.run({retrySubtask:{jobId:job.id,subtaskId:task.id,reselect}}) }
            finally { submitting.current = false }
          })
        }}>{msg("确认更换并续接")}</button>
      </div>}
    </div>)}
    {message && <small role="status">{message}</small>}
  </>
}
