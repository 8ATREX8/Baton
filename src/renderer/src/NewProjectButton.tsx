import { msg } from '../../shared/locale'
import { useRef, useState, type FormEvent } from 'react'
import { cleanError } from './ui'
import { Icon } from './icons'
import './new-project.css'

export default function NewProjectButton({ onCreated }: { onCreated: (path: string) => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const creating = useRef(false)
  const [name, setName] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  function open() {
    setName('')
    setError('')
    dialog.current?.showModal()
  }

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (creating.current || !name.trim()) return
    creating.current = true
    setBusy(true)
    setError('')
    try {
      const path = await window.baton.createProject(name.trim())
      dialog.current?.close()
      onCreated(path)
    } catch (err) {
      setError(cleanError(err))
    } finally {
      creating.current = false
      setBusy(false)
    }
  }

  return <>
    <button className="mini-btn new-project-button" onClick={open} aria-haspopup="dialog" title={msg("在 Baton 的 workspace 文件夹里新建一个独立的 Git 项目")}>
      <Icon name="folderPlus" size={13}/>{msg("新建项目")}</button>
    <dialog ref={dialog} className="new-project-dialog" aria-labelledby="new-project-title"
      onCancel={event => { if (creating.current) event.preventDefault() }}>
      <form onSubmit={create}>
        <div className="modal-head"><h3 id="new-project-title">{msg("新建项目")}</h3></div>
        <div className="modal-body">
          <label htmlFor="new-project-name">{msg("项目名称")}</label>
          <input id="new-project-name" value={name} autoFocus autoComplete="off" required readOnly={busy}
            aria-describedby="new-project-location" onChange={event => { setName(event.target.value); setError('') }} />
          <p className="muted small-text" id="new-project-location">{msg("保存到 Baton 根目录下的")} <code>workspace/{name.trim() || msg('项目名称')}</code>
          </p>
          {error && <p role="alert" className="error-box">{error}</p>}
        </div>
        <div className="modal-foot">
          <button type="button" className="btn" disabled={busy} onClick={() => dialog.current?.close()}>{msg("取消")}</button>
          <button type="submit" className="btn primary" disabled={busy || !name.trim()}>{busy ? msg('创建中…') : msg('创建项目')}</button>
        </div>
      </form>
    </dialog>
  </>
}
