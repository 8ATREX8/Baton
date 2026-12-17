import { msg } from '../../shared/locale'
import { useEffect, useRef, useState } from 'react'
import type { ModelRef } from '../../shared/types'
import { cleanError, type Models } from './ui'
import { Icon } from './icons'
import ModelPicker from './ModelPicker'
import ParticipantPicker from './ParticipantPicker'

interface Props {
  jobId: string
  models: Models | null
  leader?: ModelRef
  participants: ModelRef[]
  locked: boolean
}

function RosterEditor({ jobId, models, leader, participants, onClose }: Omit<Props, 'locked'> & { onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [lead, setLead] = useState(leader)
  const [members, setMembers] = useState(participants)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    const node = dialog.current!
    node.showModal()
    return () => node.close()
  }, [])

  async function save() {
    if (!lead || saving) return
    setSaving(true)
    try {
      await window.baton.updateConversationModel(jobId, lead, members)
      onClose()
    } catch (err) {
      setError(cleanError(err))
      setSaving(false)
    }
  }

  return <dialog ref={dialog} className="discussion-model-dialog" aria-label={msg("下轮讨论模型")}
    onCancel={e => { e.preventDefault(); if (!saving) onClose() }}>
    <h2>{msg("下轮讨论模型")}</h2>
    <p>{msg("参与模型分别作答，主导模型负责汇总。保存后从下一条追问开始使用。")}</p>
    <ModelPicker models={models} value={lead} label={msg("主导")} onChange={setLead}/>
    <ParticipantPicker models={models} value={members} onChange={setMembers}/>
    {error && <p role="alert" className="turn-failure">{error}</p>}
    <div className="discussion-model-actions">
      <button type="button" className="turn-action" disabled={saving} onClick={onClose}>{msg("取消")}</button>
      <button type="button" className="turn-primary" disabled={saving || !lead || members.length < 2} onClick={() => void save()}>{msg("保存选择")}</button>
    </div>
  </dialog>
}

export default function DiscussionModels(props: Props) {
  const [open, setOpen] = useState(false)
  useEffect(() => { if (props.locked) setOpen(false) }, [props.locked])
  const title = props.locked ? msg('讨论结束后可更换模型') : msg('更换下一轮讨论的主导和参与模型')
  return <>
    <button type="button" className="pill-field" aria-haspopup="dialog" aria-label={msg("讨论模型")} aria-expanded={open && !props.locked}
      title={title} disabled={props.locked} onClick={() => setOpen(true)}>
      <Icon name="users" size={15}/>{msg("讨论模型 ·")} {props.participants.length} {msg("位参与")}<Icon name="chevron" size={12}/>
    </button>
    {open && !props.locked && <RosterEditor {...props} onClose={() => setOpen(false)}/>}
  </>
}
