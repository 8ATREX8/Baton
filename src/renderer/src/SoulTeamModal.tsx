import { teamReason } from './ipcStatus'
import { msg } from '../../shared/locale'
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { billingKind } from '../../shared/billing'
import type { ModelConnection, Settings } from '../../shared/types'
import { teamDraftKey, needsConfirmation, type SoulTeamPreview, type SoulTeamRequest, type TeamRow } from '../../shared/soulTeamBuilder'
import { cleanError, type Models } from './ui'
import './soul-team.css'

const billingNames = {get subscription() { return msg('订阅') },get local() { return msg('本地') },get api() { return msg('按量付费') },get unknown() { return msg('计费未知') }}

function TeamDialog({children,close}:{children:ReactNode; close:()=>void}) {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const node = dialog.current!
    node.showModal()
    return () => node.close()
  },[])
  return createPortal(<dialog className="modal soul-team-dialog" ref={dialog} aria-label={msg("一键配队")}
    onCancel={event => {event.preventDefault(); close()}}>{children}</dialog>,document.body)
}

interface Props extends Pick<Settings,'captainRef'|'dispatchSoul'|'settingsRevision'>, Pick<SoulTeamRequest,'allowedConnection'|'allowedProvider'> {
  connections: ModelConnection[]
  onConnections: (list:ModelConnection[],models?:Models)=>Promise<void>
  shortcut?: boolean
  blocked?: boolean
  onOpenChange?: (open:boolean)=>void
}

export default function SoulTeamModal({connections,onConnections,shortcut,blocked,onOpenChange,...draft}:Props) {
  const [constraints,setConstraints] = useState('')
  const [allowWebSearch,setSearch] = useState(true)
  const [overwriteNotes,setOverwrite] = useState(false)
  const [open,setOpen] = useState(false)
  const [busy,setBusy] = useState(false)
  const [saving,setSaving] = useState(false)
  const [error,setError] = useState('')
  const [message,setMessage] = useState('')
  const [preview,setPreview] = useState<SoulTeamPreview>()
  const request = useRef<SoulTeamRequest | undefined>(undefined)
  const current = {...draft,connectionSnapshot:connections,constraints,allowWebSearch,overwriteNotes}
  const draftKey = teamDraftKey(current)
  useLayoutEffect(() => {
    onOpenChange?.(open)
    return () => onOpenChange?.(false)
  },[open,onOpenChange])
  function invalidate() {
    if (!request.current) return
    request.current = undefined
    void window.baton.cancelSoulTeamDesign().catch(() => {})
  }
  useLayoutEffect(() => invalidate,[])
  useLayoutEffect(() => {
    if (!request.current && !blocked) return
    invalidate()
    setOpen(false)
    setBusy(false)
    setPreview(undefined)
    setError('')
  },[draftKey,connections,blocked])

  async function design() {
    if (blocked || request.current) return
    request.current = current
    setBusy(true)
    setError('')
    setMessage('')
    setOpen(true)
    try {
      const plan = await window.baton.designSoulTeam(current)
      if (request.current === current) setPreview(plan)
    } catch (err) {
      if (request.current !== current) return
      request.current = undefined
      setError(cleanError(err))
    } finally {
      if (!request.current || request.current === current) setBusy(false)
    }
  }

  async function close() {
    if (saving) return
    if (request.current) {
      request.current = undefined
      try { await window.baton.cancelSoulTeamDesign() }
      catch (err) { setError(cleanError(err)); return }
    }
    setOpen(false)
    setPreview(undefined)
    setError('')
  }

  async function apply() {
    if (!preview || !request.current || saving || blocked || teamDraftKey(request.current) !== draftKey ||
        request.current.connectionSnapshot !== connections) return
    setSaving(true)
    setError('')
    try {
      const updated = await window.baton.applySoulTeam({...current,proposalId:preview.proposalId,
        captain:preview.captain,rows:preview.rows.map(({agent,family,selected,billing,options}) => ({
          agent,family,selected,confirmedBilling:needsConfirmation(billing) && selected,
          options:options.map(({id,note}) => ({id,note}))
        }))})
      request.current = undefined
      await onConnections(updated.connections,updated.models)
      setMessage(msg('已应用配队'))
      setPreview(undefined)
      setOpen(false)
    } catch (err) { setError(cleanError(err)) }
    finally { setSaving(false) }
  }

  const leaderConnection = connections.find(connection => connection.id === draft.captainRef?.agent)
  const form = <div className="soul-team-form">
    <label>{msg("附加约束 / 要求（可选）")}<textarea rows={2} placeholder={msg("例如最多选 4 个模型，前端交给 Gemini，复核优先 Codex")}
        value={constraints} onChange={event => setConstraints(event.target.value)}/>
    </label>
    <span>{msg("留空时按 Summon 原则精简班底，优先安排跨厂商复核。")}</span>
    <label className="check"><input type="checkbox" checked={allowWebSearch} onChange={event => setSearch(event.target.checked)}/>{msg("允许队长联网搜索模型细节")}</label>
    <label className="check"><input type="checkbox" checked={overwriteNotes} onChange={event => setOverwrite(event.target.checked)}/>{msg("允许重写已有特长备注")}</label>
    {leaderConnection && needsConfirmation(billingKind(leaderConnection)) &&
      <strong>{msg("当前队长为")}{billingNames[billingKind(leaderConnection)]}{msg("，生成方案本身可能产生费用。")}</strong>}
    <button className="btn primary" type="button" disabled={busy || blocked} onClick={design}>{msg("开始让队长分工")}</button>
  </div>

  function update(row:TeamRow, patch:Partial<TeamRow>) {
    if (preview) setPreview({...preview,rows:preview.rows.map(item => item === row ? {...row,...patch} : item)})
  }
  function group(title:string,rows:TeamRow[],hint?:string) {
    return <section>
      <h4>{title}{msg("（")}{rows.length}{msg("）")}</h4>
      {hint && <p>{hint}</p>}
      {rows.map(row => <div key={JSON.stringify([row.agent,row.family])} className="soul-team-row">
        <label className="check">
          <input type="checkbox" checked={row.selected} disabled={saving || (row.captain && !needsConfirmation(row.billing))}
            onChange={event => update(row,{selected:event.target.checked})}/>
          <strong>{row.name} · {row.family}</strong>
          {row.captain && <b>{msg("队长")}</b>}<span>{billingNames[row.billing]}</span>
        </label>
        <p>{teamReason(row.reason)}</p>
        {row.options.map(option => <label className="soul-team-note" key={option.id}>
          {option.label}{option.effort && !option.label.endsWith(option.effort) && ' · ' + option.effort}
          <input aria-label={row.name + ' ' + option.id + msg(' 特长备注')} placeholder={msg("特长备注")} maxLength={120}
            disabled={saving} value={option.note ?? ''} onChange={event => update(row,{
              options:row.options.map(item => item === option ? {...option,note:event.target.value} : item)
            })}/>
        </label>)}
      </div>)}
    </section>
  }
  const safe = preview?.rows.filter(row => !needsConfirmation(row.billing)) ?? []
  const risk = preview?.rows.filter(row => needsConfirmation(row.billing)) ?? []
  return <>
    {shortcut ? <button type="button" className="link" disabled={busy || blocked} onClick={() => {setMessage(''); setOpen(true)}}>{msg("一键配队")}</button>
      : <div className="soul-team-entry"><strong>{msg("一键配队（让队长分工并选入自动派单）")}</strong>{form}</div>}
    {message && <span role="status">{message}</span>}
    {open && <TeamDialog close={close}>
      <header className="modal-head"><h3>{preview ? msg('确认自动派单班底') : msg('一键配队')}</h3></header>
      <div className="modal-body">
        {busy ? <p role="status">{msg("队长正在分工…")}</p> : preview ? <>
          <div>{msg("应用后立即更新当前范围内的自动派单和特长备注，不影响聊天、手选或讨论。其他设置需另行保存。")}</div>
          {preview.skippedCaptains?.map(reason => <p key={reason}>{msg("自动选队长时已跳过")} {reason}</p>)}
          {risk.some(row => row.captain && !row.selected) &&
            <strong>{msg("队长按量付费或计费未知，未勾选将退回仅手选。请在下方手动确认或另选队长。")}</strong>}
          {group(msg('拟选入「参与自动派单」'),safe.filter(row => row.selected))}
          {group(msg('拟移出 / 保持「仅手选」'),safe.filter(row => !row.selected))}
          {risk.length > 0 && group(msg('按量付费 / 计费未知'),risk,msg('可能产生费用。仅在手动勾选后参与自动派单。'))}
          {!!preview.references.length && <details><summary>{msg("联网检索参考（")}{preview.references.length}{msg("）")}</summary>
            {preview.references.map((hit,index) => <p key={index}>{hit.family} · {hit.title}<br/>{hit.snippet}<br/>{hit.url}</p>)}
          </details>}
        </> : shortcut && form}
        {error && <p role="alert" className="bad-text">{error}</p>}
      </div>
      <footer className="modal-foot">
        <button className="btn" type="button" disabled={saving} onClick={close}>{busy || preview ? msg('取消') : msg('关闭')}</button>
        {preview && <button className="btn primary" type="button" disabled={saving} onClick={apply}>{saving ? msg('应用中…') : msg('确认应用')}</button>}
      </footer>
    </TeamDialog>}
  </>
}
