import { msg } from '../../shared/locale'
import { useCallback, useState } from 'react'
import { canOpenFile, canSaveFile, documentKind, fileCategory, type TurnOutput } from '../../shared/conversationFiles'
import type { JobInfo } from '../../shared/types'
import { Icon } from './icons'
import { useBlobUrl } from './MediaImage'
import AttachmentPreview, { sizeLabel } from './AttachmentPreview'
import { cleanError } from './ui'

function Thumbnail({ jobId, output }: { jobId: string; output: TurnOutput }) {
  const { url, error } = useBlobUrl(() => window.baton.readOutput(jobId, output.id), jobId + '\0' + output.id)
  if (url) return <span className="turn-output-thumb md-image"><img src={url} alt={output.name}/></span>
  return <span className="turn-output-icon" title={error}><Icon name="image" size={18}/></span>
}

/**
 * Files the model delivered in this turn, under its reply. They are the same saved copies the conversation's
 * files panel lists. An image the answer already shows inline is not repeated.
 */
export default function TurnOutputs({ job }: { job: Pick<JobInfo, 'id' | 'outputs' | 'answer'> }) {
  const [notice, setNotice] = useState<{ text: string; error?: boolean }>()
  const outputs = (job.outputs ?? []).filter(o => !(o.mimeType.startsWith('image/') && o.path && job.answer?.includes(o.path)))
  const [open, setOpen] = useState<{ jobId: string; id: string }>()
  const closePreview = useCallback(() => setOpen(undefined), [])
  const selected = open?.jobId === job.id ? outputs.find(output => output.id === open.id) : undefined
  if (!outputs.length) return null
  async function act(output: TurnOutput, action: 'open' | 'save') {
    setNotice(undefined)
    const ref = { jobId: job.id, source: 'output' as const, id: output.id }
    try {
      if (action === 'open') await window.baton.openConversationFile(ref)
      else if (await window.baton.saveConversationFile(ref)) setNotice({ text: msg('已另存 ') + output.name })
    } catch (error) { setNotice({ text: cleanError(error), error: true }) }
  }
  return <section className="turn-outputs" aria-label={msg("本轮生成的文件")}>
    <ul>{outputs.map(output => {
      const image = fileCategory(output.name, output.mimeType) === 'image'
      const kind = documentKind(output.name)
      return <li key={output.id} className={image ? 'is-image' : undefined}>
        <button type="button" className="turn-output-preview" aria-label={msg('预览 ') + output.name} title={msg('预览 ') + output.name}
          onClick={() => setOpen({ jobId: job.id, id: output.id })}>
          {image ? <Thumbnail jobId={job.id} output={output}/> : <span className="turn-output-icon"><Icon name="file" size={18}/></span>}
          <span className="turn-output-info"><b title={output.path ?? output.name}>{output.name}</b>
            <small>{kind ? kind + ' · ' : ''}{sizeLabel(output.size)}</small></span>
        </button>
        <span className="turn-output-actions">
          <button type="button" className="icon-btn" disabled={!canOpenFile(output.name)} aria-label={msg('用系统应用打开 ') + output.name}
            title={canOpenFile(output.name) ? msg('用系统默认应用打开') : msg('出于安全考虑，这种文件不用系统应用打开')} onClick={() => void act(output, 'open')}>
            <Icon name="expand" size={14}/></button>
          <button type="button" className="icon-btn" disabled={!canSaveFile(output.name)} aria-label={msg('另存 ') + output.name}
            title={msg("另存为")} onClick={() => void act(output, 'save')}><Icon name="download" size={14}/></button>
        </span>
      </li>
    })}</ul>
    {selected && <AttachmentPreview source={{ kind: 'file', name: selected.name, mimeType: selected.mimeType,
      size: selected.size, ref: { jobId: job.id, source: 'output', id: selected.id } }} onClose={closePreview}/>}
    {notice && <p className={'turn-output-notice' + (notice.error ? ' is-error' : '')} role={notice.error ? 'alert' : 'status'}>{notice.text}</p>}
  </section>
}
