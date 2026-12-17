import { msg } from '../../shared/locale'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { ChatWebSearchMode, JobMode } from '../../shared/types'
import { discussionUrls, MAX_SNAPSHOT_URLS } from '../../shared/urlDetect'
import { useChatAttachments } from './ChatAttachments'
import { cleanError } from './ui'

export type SnapshotAction = 'send' | 'attach' | 'ignore'

export function useDiscussionUrls(mode: JobMode, text: string, scope: string, sending: boolean, draftKey?: string,
  webSearch: ChatWebSearchMode = 'off') {
  const urls = useMemo(() => (mode === 'consensus' || mode === 'manual') ? discussionUrls(text) : [], [mode, text])
  const draft = useChatAttachments(sending, mode === 'consensus' && urls.length === 1 ? urls[0] : undefined, draftKey)
  const covered = new Set(draft.items.map(item => item.sourceUrl))
  const missing = urls.filter(url => !covered.has(url))
  const [failure, setFailure] = useState<{ key: string; message: string }>()
  const key = (links: string[]) => JSON.stringify([scope, text, links])
  const error = failure?.key === key(missing) ? failure.message : ''
  const generation = useRef(0)
  useEffect(() => () => { generation.current++ }, [scope, text, mode])

  async function prepare(action: SnapshotAction) {
    const files = draft.items.map(({ input, imageType, sourceUrl }) =>
      imageType && sourceUrl && urls.includes(sourceUrl) ? { ...input, sourceUrl } : input)
    if (!missing.length || (action === 'ignore' && error)) return files
    // Chat mode never blocks plain sends on unfetched URLs; only an explicit click fetches snapshots.
    if (mode === 'manual' && action !== 'attach') return files
    const batch = missing.slice(0, MAX_SNAPSHOT_URLS)
    const current = generation.current
    try {
      const results = await window.baton.fetchUrlSnapshots(batch, files.length, files.reduce((sum, f) => sum + f.data.byteLength, 0))
      if (generation.current !== current) return
      const added = results.filter(result => result.ok)
      draft.addSnapshots(added)
      const unresolved = missing.filter(url => !added.some(item => item.url === url))
      if (unresolved.length) {
        const messages = results.filter(result => !result.ok).map(result => result.url + ' — ' + result.message)
        if (missing.length > batch.length) messages.push(msg('每次最多抓取三个网址，可再次抓取剩余链接。'))
        setFailure({ key:key(unresolved), message:messages.join(' ') })
        return
      }
      setFailure(undefined)
      return [...files, ...added.map(item => item.attachment)]
    } catch (err) {
      if (generation.current === current) setFailure({ key:key(missing), message:cleanError(err) })
    }
  }

  function note(act: (action: SnapshotAction) => void) {
    if (!missing.length) return false
    if (mode === 'manual') {
      const hint = webSearch !== 'off'
        ? msg('检测到网页链接：已开启联网搜索，如需固定网页正文也可抓取一次静态快照作为只读附件。')
        : msg('检测到网页链接：沙盒聊天默认不直连外网，可由 Baton 抓取一次作为只读附件。')
      return <div key="web-snapshot" className="discussion-url-note">
        <span>{hint}</span>
        {error && <div role="alert">{error}</div>}
        <button type="button" className="link" disabled={draft.disabled} onClick={() => act('attach')}>
          {sending ? msg('正在处理网页链接…') : msg('抓取网页作为附件')}
        </button>
      </div>
    }
    return <div key="web-snapshot" className="discussion-url-note">
      <span>{msg("检测到网页链接：讨论参与者无法联网，可由 Baton 抓取一次作为共享快照，或直接粘贴正文 / 附截图。")}</span>
      {error && <div role="alert">{error} {msg("请粘贴正文或附截图后再发。")}</div>}
      {draft.items.filter(item => item.imageType && !urls.includes(item.sourceUrl ?? '')).map(item =>
        <label key={item.id}>{item.input.name}
          <select aria-label={msg('截图对应的网址：') + item.input.name} value="" disabled={draft.disabled}
            onChange={e => draft.linkImage(item.id, e.target.value)}>
            <option value="">{msg("选择此截图对应的网址")}</option>
            {missing.map(url => <option key={url} value={url}>{url}</option>)}
          </select>
        </label>)}
      <button type="button" className="link" disabled={draft.disabled} onClick={() => act('attach')}>{sending ? msg('正在处理网页链接…') : msg('抓取网页作为共享附件')}</button>
      {error && <button type="button" className="link" disabled={draft.disabled} onClick={() => act('ignore')}>{msg("忽略链接，仍然发送")}</button>}
    </div>
  }
  return { draft, prepare, note }
}
