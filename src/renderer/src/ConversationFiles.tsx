import { msg } from '../../shared/locale'
import { useEffect, useMemo, useState } from 'react'
import {
  canOpenFile, canSaveFile, collectConversationFiles, deliversFiles, documentKind, filterFiles, isPdfFile, producerKey,
  type ConversationFile, type FileCategory, type FileOrigin
} from '../../shared/conversationFiles'
import type { JobInfo } from '../../shared/types'
import type { WorkbenchChange } from '../../shared/workbench'
import { Icon, type IconName } from './icons'
import { ImageNotice, useBlobUrl, ZoomableImage } from './MediaImage'
import { cleanError, connectionLabel, modelName, type Models } from './ui'
import { parseTable } from './parseTable'
import { PdfPreview, pdfLoader } from './AttachmentPreview'
import './conversation-files.css'

/** Rounds whose delivered files are only known from their workbench changes: unmerged rounds with a snapshot. */
function needsChanges(job: JobInfo) {
  return deliversFiles(job) && !job.changedFiles && !!job.workbench && !['queued', 'planning'].includes(job.status)
}

/**
 * Every file in a conversation. Attachments and recorded outputs come from the turn records. Delivered files
 * of unmerged dispatch rounds need a Git read, done only once `load` is set (the panel has been opened).
 */
export function useConversationFiles(turns: JobInfo[], load: boolean) {
  const [changes, setChanges] = useState<Record<string, WorkbenchChange[]>>({})
  const pending = turns.filter(needsChanges)
  const key = pending.map(t => t.id + ':' + t.status + ':' + (t.workbench?.head ?? '')).join('|')
  useEffect(() => {
    if (!load || !pending.length) return
    let active = true
    for (const job of pending) {
      window.baton.workbenchChanges({ jobId: job.id, target: 'job' }).then(result => {
        if (active) setChanges(current => ({ ...current, [job.id]: result.files }))
      }, () => { /* A round without a readable snapshot simply lists no delivered files. */ })
    }
    return () => { active = false }
  }, [load, key])
  return useMemo(() => collectConversationFiles(turns, changes), [turns, changes])
}

const ORIGINS: { id: FileOrigin | ''; label: string }[] = [{ id: '', get label() { return msg('全部') } }, { id: 'sent', get label() { return msg('我发送的') } }, { id: 'generated', get label() { return msg('AI 生成的') } }]
const CATEGORIES: { id: FileCategory | ''; label: string }[] = [
  { id: '', get label() { return msg('全部类型') } }, { id: 'image', get label() { return msg('图片') } }, { id: 'document', get label() { return msg('文档') } }, { id: 'text', get label() { return msg('文本与代码') } }, { id: 'other', get label() { return msg('其他') } }
]
const ICONS: Record<FileCategory, IconName> = { image: 'image', document: 'file', text: 'file', other: 'paperclip' }

function sizeLabel(bytes?: number) {
  if (bytes === undefined) return ''
  if (bytes < 1024) return bytes + ' B'
  return bytes < 1024 ** 2 ? (bytes / 1024).toFixed(1) + ' KiB' : (bytes / 1024 ** 2).toFixed(1) + ' MiB'
}

export { parseTable } from './parseTable'

function bytesLoader(file: ConversationFile) {
  const ref = file.ref
  if (ref.source === 'attachment') return () => window.baton.readAttachment(ref.jobId, ref.id)
  if (ref.source === 'output') return async () => (await window.baton.readOutput(ref.jobId, ref.id)).data
}

function TextPreview({ file }: { file: ConversationFile }) {
  const [state, setState] = useState<{ text?: string; truncated?: boolean; error?: string }>({})
  useEffect(() => {
    let active = true
    const ref = file.ref
    const read = ref.source === 'workbench' ? window.baton.workbenchRead({ jobId: ref.jobId, target: 'job' }, ref.path)
      : bytesLoader(file)?.().then(data => ({ text: new TextDecoder().decode(data), truncated: false }))
    if (!read) return
    read.then(result => { if (active) setState(result) }, error => { if (active) setState({ error: cleanError(error) }) })
    return () => { active = false }
  }, [file.key])
  if (state.error) return <p className="wb-notice wb-error" role="status">{state.error}</p>
  if (state.text === undefined) return <p className="wb-notice" role="status">{msg("正在读取…")}</p>
  const separator = /\.csv$/i.test(file.name) ? ',' : /\.tsv$/i.test(file.name) ? '\t' : ''
  if (separator) {
    const rows = parseTable(state.text, separator)
    return <div className="cf-table-wrap"><table className="cf-table"><tbody>{rows.map((row, i) =>
      <tr key={i}>{row.map((cell, j) => i === 0 ? <th key={j}>{cell}</th> : <td key={j}>{cell}</td>)}</tr>)}</tbody></table>
      {(state.truncated || rows.length === 200) && <p className="wb-notice">{msg("仅预览前 200 行。")}</p>}</div>
  }
  return <>{state.truncated && <p className="wb-notice">{msg("仅预览文件开头。")}</p>}<pre className="cf-text">{state.text}</pre></>
}

function ImagePreview({ file }: { file: ConversationFile }) {
  const ref = file.ref
  const load = ref.source === 'attachment' ? async () => ({ mimeType: file.mimeType ?? 'image/png', data: await window.baton.readAttachment(ref.jobId, ref.id) })
    : ref.source === 'workbench' ? () => window.baton.workbenchMedia({ jobId: ref.jobId, target: 'job' }, ref.path)
    : () => window.baton.readOutput(ref.jobId, ref.id)
  const { url, error } = useBlobUrl(load, file.key)
  if (error) return <ImageNotice title={msg("无法读取图片")} detail={error}/>
  return url ? <ZoomableImage src={url} alt={file.name}/> : <p className="wb-notice" role="status">{msg("正在读取…")}</p>
}

function Preview({ file, actions }: { file: ConversationFile; actions: React.ReactNode }) {
  const kind = documentKind(file.name)
  const textual = file.category === 'text' && !(file.mimeType === 'application/octet-stream')
  return <section className="cf-preview" aria-label={msg('预览 ') + file.name}>
    {isPdfFile(file.name, file.mimeType) ? <div className="cf-pdf">
        <div className="cf-pdf-bar"><Icon name="file" size={15}/><b title={file.name}>{file.name}</b>
          <small>PDF{file.size !== undefined ? ' · ' + sizeLabel(file.size) : ''}</small>{actions}</div>
        <PdfPreview name={file.name} load={pdfLoader(file.ref)} loadKey={file.key}/>
      </div>
      : file.category === 'image' ? <ImagePreview file={file}/>
      : textual ? <TextPreview file={file}/>
      : <div className="cf-card"><Icon name="file" size={28}/><div><b>{file.name}</b>
        <small>{kind ? kind + msg(' 文档') : msg('文件')}{file.size !== undefined ? ' · ' + sizeLabel(file.size) : ''}</small>
        <p>{kind ? msg('Baton 不在应用内预览') + kind + msg('，可用系统默认应用打开，或另存一份。') : msg('这种文件不在应用内预览。')}</p></div>{actions}</div>}
  </section>
}

/** The conversation's own files — what the user sent and what models produced — shown on the panel's 文件 page. */
export default function ConversationFiles({ turns, files, models, onJump }: {
  turns: JobInfo[]; files: ConversationFile[]; models: Models | null; onJump: (job: JobInfo) => void
}) {
  const [origin, setOrigin] = useState<FileOrigin | ''>('')
  const [category, setCategory] = useState<FileCategory | ''>('')
  const [query, setQuery] = useState('')
  const [producer, setProducer] = useState('')
  const [selected, setSelected] = useState<string>()
  const [notice, setNotice] = useState<{ text: string; error?: boolean }>()
  const producers = useMemo(() => {
    const seen = new Map<string, string>()
    for (const f of files) if (f.origin === 'generated' && f.producer)
      seen.set(producerKey(f.producer), connectionLabel(models, f.producer.agent) + ' ' + modelName(models, f.producer))
    return [...seen]
  }, [files, models])
  const shown = filterFiles(files, { origin: origin || undefined, category: category || undefined, query, producer: origin === 'generated' ? producer || undefined : undefined })
  const current = files.find(f => f.key === selected)
  const job = (file: ConversationFile) => turns.find(t => t.id === file.jobId)
  const discussionOnly = turns.every(t => t.mode === 'consensus')

  async function act(file: ConversationFile, action: 'open' | 'save') {
    setNotice(undefined)
    try {
      if (action === 'open') {
        await window.baton.openConversationFile(file.ref)
        setNotice({ text: msg('已用系统默认应用打开 ') + file.name })
      } else if (await window.baton.saveConversationFile(file.ref)) setNotice({ text: msg('已另存 ') + file.name })
    } catch (error) { setNotice({ text: cleanError(error), error: true }) }
  }
  function actions(file: ConversationFile) {
    const owner = job(file)
    return <span className="cf-actions">
      {owner && <button type="button" className="wb-tool" title={msg("跳到这条消息")} aria-label={msg('定位 ') + file.name + msg(' 所在消息')} onClick={() => onJump(owner)}>
        <Icon name="chat" size={14}/></button>}
      <button type="button" className="wb-tool" disabled={!canOpenFile(file.name)} aria-label={msg('用系统应用打开 ') + file.name}
        title={canOpenFile(file.name) ? msg('用系统默认应用打开') : msg('出于安全考虑，这种文件不用系统应用打开')} onClick={() => void act(file, 'open')}>
        <Icon name="expand" size={14}/></button>
      <button type="button" className="wb-tool" disabled={!canSaveFile(file.name)} aria-label={msg('另存 ') + file.name}
        title={canSaveFile(file.name) ? msg('另存为') : msg('这种文件不支持另存')} onClick={() => void act(file, 'save')}>
        <Icon name="download" size={14}/></button>
    </span>
  }

  const generated = files.some(f => f.origin === 'generated')
  const empty = !files.length ? msg('这段对话还没有文件。发送的附件和 AI 生成的文件会列在这里。')
    : origin === 'generated' && !generated && discussionOnly ? msg('讨论只读，不生成文件。')
    : origin === 'generated' && !generated ? msg('还没有 AI 生成的文件。项目源码改动在「改动」页查看。')
    : msg('没有符合条件的文件。')
  return <div className="cf" aria-label={msg("会话文件")}>
    <div className="cf-filters">
      <div className="wb-seg" role="group" aria-label={msg("文件来源")}>{ORIGINS.map(o =>
        <button key={o.id} type="button" aria-pressed={origin === o.id} onClick={() => { setOrigin(o.id); setProducer('') }}>{o.label}</button>)}</div>
      <select aria-label={msg("文件类型")} value={category} onChange={e => setCategory(e.target.value as FileCategory | '')}>
        {CATEGORIES.map(c => <option key={c.id} value={c.id}>{c.label}</option>)}</select>
      {origin === 'generated' && producers.length > 1 && <select aria-label={msg("生成模型")} value={producer} onChange={e => setProducer(e.target.value)}>
        <option value="">{msg("全部模型")}</option>{producers.map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select>}
      <label className="cf-search"><Icon name="search" size={13}/><input type="search" aria-label={msg("按文件名搜索")} placeholder={msg("搜索文件名")}
        value={query} onChange={e => setQuery(e.target.value)}/></label>
    </div>
    <div className="cf-body">
      {notice && <p className={'cf-notice' + (notice.error ? ' wb-error' : '')} role={notice.error ? 'alert' : 'status'}>{notice.text}</p>}
      {!shown.length ? <p className="wb-notice" role="status">{empty}</p> : <ul className="cf-list" aria-label={msg("文件列表")}>{shown.map(file =>
        <li key={file.key} aria-current={file.key === selected ? 'true' : undefined}>
          <button type="button" className="cf-item" onClick={() => setSelected(file.key === selected ? undefined : file.key)} title={file.path ?? file.name}>
            <Icon name={ICONS[file.category]} size={16}/>
            <span className="cf-name"><b>{file.name}</b><small>{msg("第")} {file.round} {msg("轮 ·")} {file.origin === 'sent' ? msg('我发送的')
              : file.producer ? connectionLabel(models, file.producer.agent) + ' ' + modelName(models, file.producer) : msg('AI 生成')}
              {documentKind(file.name) ? ' · ' + documentKind(file.name) : ''}{file.size !== undefined ? ' · ' + sizeLabel(file.size) : ''}</small></span>
          </button>
          {actions(file)}
        </li>)}</ul>}
      {current && <Preview key={current.key} file={current} actions={actions(current)}/>}
    </div>
  </div>
}
