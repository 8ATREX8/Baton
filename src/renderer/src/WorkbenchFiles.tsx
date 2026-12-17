import { useLocale } from './LocaleProvider'
import { msg } from '../../shared/locale'
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { ProjectFileLink } from '../../shared/projectFileLink'
import type { WorkbenchScope } from '../../shared/workbench'
import { Icon } from './icons'
import { highlightLines, langForPath } from './codeHighlight'
import Markdown, { CopyButton } from './Markdown'
import { MediaLoaderProvider, useBlobUrl, ZoomableImage, type MediaLoader } from './MediaImage'
import { imageTypeForName } from '../../shared/media'
import SnippetPreview, { HtmlFrame, SNIPPET_LABEL, ViewportSwitch, ViewSwitch, type SnippetPreviewData, type Viewport } from './SnippetPreview'
import { cleanError } from './ui'

interface Source { scope: WorkbenchScope; live: boolean }
export interface OpenFile extends ProjectFileLink { nonce: number }

/**
 * Only mounted views read their scope. A slow read finishes before the next refresh is scheduled.
 * `put` shows data the caller already knows (a file it just saved); `reload` reads again now.
 */
function useRead<T>(read: () => Promise<T>, live: boolean) {
  const [state, setState] = useState<{ data?: T; error?: string }>({})
  const [tick, setTick] = useState(0)
  useEffect(() => {
    let active = true, pending = false
    let timer: ReturnType<typeof setTimeout>
    async function refresh() {
      clearTimeout(timer)
      if (document.hidden || pending) return
      pending = true
      try {
        const data = await read()
        if (active) setState({ data })
      } catch (error) {
        if (active) setState({ error: cleanError(error) })
      } finally {
        pending = false
        if (active && live && !document.hidden) timer = setTimeout(refresh, 2500)
      }
    }
    void refresh()
    document.addEventListener('visibilitychange', refresh)
    return () => {
      active = false
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [read, live, tick])
  const put = useCallback((data: T) => setState({ data }), [])
  const reload = useCallback(() => setTick(n => n + 1), [])
  return { ...state, put, reload }
}

function ReadNotice({ error }: { error?: string }) {
  return <p className={'wb-notice' + (error ? ' wb-error' : '')} role="status">{error || msg('正在读取…')}</p>
}

const Directory = memo(function Directory({ dir, scope, live, selected, onSelect }: Source & {
  dir: string; selected: string; onSelect: (path: string) => void
}) {
  useLocale()
  const [openDirs, setOpenDirs] = useState<string[]>([])
  const read = useCallback(() => window.baton.workbenchFiles(scope, dir), [scope, dir])
  const { data, error } = useRead(read, live)
  if (!data) return <ReadNotice error={error}/>
  return <>
    {!data.entries.length && <p className="wb-notice">{msg("目录为空")}</p>}
    <ul className="wb-tree">{data.entries.map(entry => {
      const directory = entry.kind === 'directory'
      const open = openDirs.includes(entry.path)
      return <li key={entry.path}>
        <button type="button" className="wb-file" data-path={entry.path} aria-expanded={directory ? open : undefined}
          aria-current={!directory && selected === entry.path ? 'true' : undefined} title={entry.path}
          onClick={() => directory
            ? setOpenDirs(dirs => dirs.includes(entry.path) ? dirs.filter(d => d !== entry.path) : [...dirs, entry.path])
            : onSelect(entry.path)}>
          {directory && <Icon name="chevron" size={12} className="wb-caret"/>}
          <Icon name={directory ? 'folder' : 'file'} size={15}/><span>{entry.name}</span>
        </button>
        {directory && open && <Directory dir={entry.path} scope={scope} live={live} selected={selected} onSelect={onSelect}/>}
      </li>
    })}</ul>
    {data.truncated && <p className="wb-notice">{msg("此目录仅显示部分条目。")}</p>}
  </>
})

/** A layout preference that survives reopening the workbench. Storage can be unavailable; the default still works. */
export function usePref<T extends string>(key: string, fallback: T): [T, (value: T) => void] {
  const [value, setValue] = useState<T>(() => {
    try { return (localStorage.getItem(key) as T | null) ?? fallback } catch { return fallback }
  })
  const save = useCallback((next: T) => {
    setValue(next)
    try { localStorage.setItem(key, next) } catch { /* the choice lasts for this window only */ }
  }, [key])
  return [value, save]
}

/** True while the element is at least `min` pixels wide, so a reader can offer the side-by-side diff. */
export function useWide(min: number) {
  const [node, setNode] = useState<HTMLElement | null>(null)
  const [wide, setWide] = useState(false)
  useEffect(() => {
    if (!node || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(([entry]) => setWide(entry.contentRect.width >= min))
    observer.observe(node)
    return () => observer.disconnect()
  }, [node, min])
  return [setNode, wide] as const
}

function ListToggle({ hidden, onToggle }: { hidden: boolean; onToggle: () => void }) {
  const label = hidden ? msg('显示文件列表') : msg('收起文件列表')
  return <button type="button" className="wb-tool" aria-pressed={!hidden} title={label} aria-label={label} onClick={onToggle}>
    <Icon name="panel" size={14}/></button>
}

/** Images are read as checked bytes rather than as text, so the reader shows the picture. */
function DocumentTitle({ path, icon }: { path: string; icon: 'image' | 'edit' | 'file' | 'diff' }) {
  return <h3 className="wb-document-title" title={path}>
    <Icon name={icon} size={15}/><span>{path}</span>
    <CopyButton key={path} source={path} label={msg("复制相对路径")} iconOnly/>
  </h3>
}

function ImagePreview({ scope, path, list, tools, banner }: Source & { path: string; list: ReactNode; tools?: ReactNode; banner?: ReactNode }) {
  const { url, error } = useBlobUrl(() => window.baton.workbenchMedia(scope, path), JSON.stringify(scope) + '\0' + path)
  return <section className="wb-reader" aria-label={msg("文件预览")}>
    <div className="wb-reader-head">
      <DocumentTitle path={path} icon="image"/>
      <div className="wb-reader-tools"><small>{msg("只读 · 图片")}</small>{tools}{list}</div>
    </div>
    {banner}
    {url ? <div className="wb-preview wb-image" data-path={path} tabIndex={0}><ZoomableImage src={url} alt={path}/></div>
      : <ReadNotice error={error}/>}
  </section>
}

/** A Markdown file's relative image paths resolve from its own folder within the same scope. */
function markdownLoader(scope: WorkbenchScope, file: string): MediaLoader {
  const dir = file.includes('/') ? file.slice(0, file.lastIndexOf('/') + 1) : ''
  return path => window.baton.workbenchMedia(scope, dir + path)
}

/** An open edit: the draft and the text it started from, both with LF line ends, and the file's own line end for saving. */
export interface FileEdit { draft: string; base: string; eol: '\n' | '\r\n' }
const isDirty = (edit?: FileEdit) => !!edit && edit.draft !== edit.base

interface TextProps extends Source {
  path: string; list: ReactNode; open?: OpenFile
  /** The scope accepts writes. Truncated files stay read-only whatever this says. */
  editable: boolean
  edit?: FileEdit; onEdit: (edit?: FileEdit) => void
}

function Preview(props: TextProps) {
  return imageTypeForName(props.path) ? <ImagePreview {...props}/> : <TextPreview {...props}/>
}

const isHtml = (path: string) => /\.html?$/i.test(path)
const isMarkdown = (path: string) => /\.(md|markdown)$/i.test(path)

/** Asks before something throws away unsaved or committed work; Esc or the second button backs out. */
function Confirm({ children, action, cancel = msg('取消'), busy, onConfirm, onCancel, label }: {
  children: ReactNode; action: string; cancel?: string; busy?: boolean; label: string
  onConfirm: () => void; onCancel: () => void
}) {
  const back = useRef<HTMLButtonElement>(null)
  useEffect(() => { back.current?.focus() }, [])
  return <div className="wb-confirm" role="group" aria-label={label} onKeyDown={e => {
    if (e.key !== 'Escape' || busy) return
    e.preventDefault()
    e.stopPropagation()
    onCancel()
  }}>
    <p>{children}</p>
    <button type="button" className="wb-btn danger" disabled={busy} onClick={onConfirm}>{action}</button>
    <button type="button" className="wb-btn" ref={back} disabled={busy} onClick={onCancel}>{cancel}</button>
  </div>
}

function TextPreview({ scope, live, path, list, open, editable, edit, onEdit }: TextProps) {
  const editing = !!edit
  const read = useCallback(() => window.baton.workbenchRead(scope, path), [scope, path])
  const loader = useMemo(() => markdownLoader(scope, path), [scope, path])
  // While editing, a live scope stops refreshing this file so a background read never replaces what is being typed.
  const { data, error, put } = useRead(read, live && !editing)
  const [limit, setLimit] = useState(2000)
  const [earlier, setEarlier] = useState(0)
  const rendered = isHtml(path) || isMarkdown(path)
  // A link to particular lines opens the source; otherwise HTML and Markdown open rendered.
  const [view, setView] = useState<'preview' | 'source'>(open?.startLine ? 'source' : 'preview')
  useEffect(() => { if (open?.startLine) setView('source') }, [open?.nonce])
  const [viewport, setViewport] = useState<Viewport>('desktop')
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState('')
  const [discarding, setDiscarding] = useState(false)
  const editor = useRef<HTMLTextAreaElement>(null)
  const lines = useMemo(() => data?.text ? data.text.replace(/\r?\n$/, '').split(/\r?\n/) : [], [data?.text])
  const first = open?.startLine, last = open?.endLine ?? first
  const start = first && first <= lines.length && first > 2000 ? first - 21 : 0
  const offset = Math.max(0, start - earlier)
  const visible = useMemo(() => lines.slice(offset, start + limit), [lines, offset, start, limit])
  const highlighted = useMemo(() => highlightLines(visible.join('\n'), langForPath(path)), [visible, path])
  const target = useRef<HTMLDivElement>(null)
  useEffect(() => { target.current?.scrollIntoView?.({block:'center'}) }, [open?.nonce, !!data])
  const canEdit = editable && !!data && !data.truncated
  const dirty = isDirty(edit)
  // Markdown is edited as source; HTML can flip to its live preview while editing.
  const showRendered = view === 'preview' && rendered && (!editing || isHtml(path))
  useEffect(() => { if (editing && !showRendered) editor.current?.focus() }, [editing, showRendered])

  function startEdit() {
    if (!data) return
    const base = data.text.replace(/\r\n/g, '\n')
    setSaveError('')
    setDiscarding(false)
    if (isHtml(path)) setView('source')
    onEdit({ draft: base, base, eol: /\r\n/.test(data.text) ? '\r\n' : '\n' })
  }
  async function save() {
    if (!edit || saving || !dirty) return
    setSaving(true)
    setSaveError('')
    const text = edit.eol === '\r\n' ? edit.draft.replace(/\n/g, '\r\n') : edit.draft
    try {
      await window.baton.workbenchWrite(scope, path, text)
      put({ text, truncated: false })
      setDiscarding(false)
      onEdit(undefined)
    } catch (e) {
      setSaveError(cleanError(e))
    } finally {
      setSaving(false)
    }
  }
  function cancel() {
    if (saving) return
    if (dirty && !discarding) { setDiscarding(true); return }
    setDiscarding(false)
    setSaveError('')
    onEdit(undefined)
  }

  const htmlPreview = (html: string) => <div className="wb-preview wb-html-body" data-path={path}>
    {html ? <HtmlFrame html={html} viewport={viewport}/> : <p className="wb-notice">{msg("文件为空")}</p>}</div>
  return <section className="wb-reader" aria-label={msg("文件预览")} data-editing={editing || undefined} onKeyDown={e => {
    if (!editing) return
    if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 's') {
      e.preventDefault()
      e.stopPropagation()
      void save()
    } else if (e.key === 'Escape' && !e.nativeEvent.isComposing) {
      e.preventDefault()
      e.stopPropagation()
      if (discarding) setDiscarding(false)
      else cancel()
    }
  }}>
    <div className="wb-reader-head">
      <DocumentTitle path={path} icon={editing ? 'edit' : 'file'}/>
      <div className="wb-reader-tools">
        {showRendered && isHtml(path) && <ViewportSwitch value={viewport} onChange={setViewport}/>}
        {rendered && (editing ? isHtml(path) : true) && <ViewSwitch value={view} onChange={setView}/>}
        {editing ? <>
          <small className="wb-edit-state" data-dirty={dirty || undefined}>{saving ? msg('正在保存…') : dirty ? msg('● 未保存') : msg('未修改')}</small>
          <button type="button" className="wb-btn primary" disabled={saving || !dirty} onClick={() => void save()}>{msg("保存（Ctrl+S）")}</button>
          <button type="button" className="wb-btn" disabled={saving} onClick={cancel}>{msg("取消（Esc）")}</button>
        </> : <>
          <small>{canEdit ? '' : msg('只读')}{canEdit ? lines.length + msg(' 行') : lines.length ? ' · ' + lines.length + msg(' 行') : ''}</small>
          {canEdit && <button type="button" className="wb-btn" onClick={startEdit} title={msg("在这里修改并保存这个文件")}>
            <Icon name="edit" size={13}/>{msg("编辑")}</button>}
        </>}
        {list}
      </div>
    </div>
    {saveError && <p className="wb-notice wb-error wb-save-error" role="alert">{msg("保存失败：")}{saveError}{msg("。草稿仍保留，可修改后再次保存。")}</p>}
    {discarding && <Confirm label={msg("放弃修改")} action={msg("放弃修改")} cancel={msg("继续编辑")} onConfirm={cancel} onCancel={() => setDiscarding(false)}>{msg("放弃对")} {path.slice(path.lastIndexOf('/') + 1)} {msg("的未保存修改？")}</Confirm>}
    {!data ? <ReadNotice error={error}/> : edit ? (showRendered ? htmlPreview(edit.draft)
      : <textarea ref={editor} className="wb-editor" data-path={path} value={edit.draft} spellCheck={false} aria-label={msg('编辑 ') + path}
        readOnly={saving} onChange={e => onEdit({ ...edit, draft: e.target.value })} onKeyDown={e => {
          if (e.key !== 'Tab' || e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) return
          // Tab indents; Shift+Tab still moves focus out of the editor.
          e.preventDefault()
          const box = e.currentTarget
          if (!document.execCommand?.('insertText', false, '\t')) {
            box.setRangeText('\t', box.selectionStart, box.selectionEnd, 'end')
            onEdit({ ...edit, draft: box.value })
          }
        }}/>) : <>
      {data.truncated && <p className="wb-notice">{msg("仅预览文件开头。")}</p>}
      {first && first > lines.length && <p className="wb-notice">{msg("第 {0} 行超出当前可预览范围。", first)}</p>}
      {showRendered && isHtml(path) ? htmlPreview(data.text)
        : <div className="wb-preview" data-path={path} tabIndex={0}>{!data.text ? <p className="wb-notice">{msg("文件为空")}</p>
        : showRendered ? <MediaLoaderProvider value={loader}><Markdown source={data.text}/></MediaLoaderProvider>
        : <div className="wb-lines wb-source">
          {offset > 0 && <button type="button" className="wb-more" onClick={() => setEarlier(n => n + 2000)}>{msg("展开前面的行")}</button>}
          {visible.map((_, i) => {
          const n = offset + i + 1
          const parts = highlighted[i] ?? []
          return <div key={n} className="wb-line" ref={n === first ? target : undefined}
            data-highlighted={first && last && n >= first && n <= last || undefined}><span className="wb-gutter">{n}</span><code>{parts.map((part, j) =>
              typeof part === 'string' ? part : <span className={'syntax-' + part.ink} key={j}>{part.text}</span>)}</code></div>
        })}
          {lines.length > start + limit && <button type="button" className="wb-more" onClick={() => setLimit(n => n + 2000)}>{msg("展开后续行")}</button>}
        </div>}</div>}
    </>}
  </section>
}

/** The open tabs of one scope, kept by the workbench so they survive switching pages, scopes and back. */
export interface FileTabs {
  tabs: string[]; active: string; edits: Record<string, FileEdit>
  /** The nonce of the last file link and snippet already opened, so coming back does not reopen them. */
  opened?: number; snippet?: number
}
export type FileTabStore = Map<string, FileTabs>
/** The id of the temporary tab that holds a snippet sent from the conversation. */
const SNIPPET = '\0snippet'

export function scopeKey(scope: WorkbenchScope) {
  return scope.jobId + '/' + scope.target + (scope.target === 'subtask' ? '/' + scope.subtaskId : '')
}

const baseName = (path: string) => path.slice(path.lastIndexOf('/') + 1)
const withTab = (s: FileTabs, path: string): FileTabs => ({ ...s, tabs: s.tabs.includes(path) ? s.tabs : [...s.tabs, path], active: path })

function arrive(s: FileTabs, open?: OpenFile, snippet?: SnippetPreviewData): FileTabs {
  if (open && s.opened !== open.nonce) s = { ...withTab(s, open.path), opened: open.nonce }
  if (snippet && s.snippet !== snippet.nonce) s = { ...s, active: SNIPPET, snippet: snippet.nonce }
  return s
}

/** The tab that takes over when `id` closes: the one to its right, else the one to its left. */
function neighbour(items: string[], id: string, active: string) {
  if (active !== id) return active
  const i = items.indexOf(id)
  return items[i + 1] ?? items[i - 1] ?? ''
}

function FileTabBar({ items, active, snippet, dirty, onActivate, onClose }: {
  items: string[]; active: string; snippet?: SnippetPreviewData; dirty: (id: string) => boolean
  onActivate: (id: string) => void; onClose: (id: string, refocus?: boolean) => void
}) {
  const bar = useRef<HTMLDivElement>(null)
  useEffect(() => {
    bar.current?.querySelector('[aria-selected=true]')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }, [active, items.length])
  // Two open files with one name show their folder too.
  const names = items.map(id => id === SNIPPET ? '' : baseName(id))
  return <div ref={bar} className="wb-ftabs" role="tablist" aria-label={msg("已打开的文件")} onWheel={e => {
    if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return
    e.currentTarget.scrollLeft += e.deltaY
  }}>
    {items.map((id, i) => {
      const selected = id === active, changed = dirty(id), name = id === SNIPPET ? SNIPPET_LABEL[snippet!.kind] : names[i]
      const twin = id !== SNIPPET && names.filter(n => n === name).length > 1
      const folder = twin && id.includes('/') ? id.slice(0, id.lastIndexOf('/')).split('/').pop() : ''
      return <div key={id} className="wb-ftab" role="presentation" data-path={id === SNIPPET ? undefined : id}
        data-snippet={id === SNIPPET || undefined} data-active={selected || undefined} data-dirty={changed || undefined}
        onMouseDown={e => { if (e.button === 1) e.preventDefault() }}
        onAuxClick={e => { if (e.button !== 1) return; e.preventDefault(); onClose(id) }}>
        <button type="button" role="tab" aria-selected={selected} tabIndex={selected ? 0 : -1} aria-controls="wb-file-reader"
          title={(id === SNIPPET ? name + msg('（对话中的代码片段）') : id) + (changed ? msg(' · 未保存') : '')}
          onClick={() => onActivate(id)} onKeyDown={e => {
            const next = e.key === 'ArrowRight' ? (i + 1) % items.length : e.key === 'ArrowLeft' ? (i + items.length - 1) % items.length
              : e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1 : -1
            if (e.key === 'Delete') { e.preventDefault(); onClose(id, true); return }
            if (next < 0) return
            e.preventDefault()
            onActivate(items[next])
            bar.current?.querySelectorAll<HTMLElement>('[role=tab]')[next]?.focus()
          }}>
          <Icon name={id === SNIPPET ? 'eye' : imageTypeForName(id) ? 'image' : 'file'} size={13}/>
          <span>{name}</span>{folder && <small>{folder}</small>}
          {changed && <i className="wb-ftab-dot" role="img" aria-label={msg("未保存")}>●</i>}
        </button>
        <button type="button" className="wb-ftab-close" tabIndex={-1} aria-label={msg('关闭 ') + name} title={msg("关闭（中键单击标签也可关闭）")}
          onClick={() => onClose(id)}><Icon name="close" size={12}/></button>
      </div>
    })}
  </div>
}

/**
 * The file tree and a tab per opened file. Clicking a file, or a link to one from the conversation, opens or
 * selects its tab without closing the others. `open` previews a file chosen elsewhere, e.g. from a discussion's
 * list of referenced files; `snippet` is a code block sent from the conversation, shown as a temporary tab.
 */
export function WorkbenchFiles({ scope, live, open, editable = false, store, snippet, onCloseSnippet }: Source & {
  open?: OpenFile; editable?: boolean; store?: FileTabStore; snippet?: SnippetPreviewData; onCloseSnippet?: () => void
}) {
  const key = scopeKey(scope)
  const [state, setState] = useState<FileTabs>(() => arrive(store?.get(key) ?? { tabs: [], active: '', edits: {} }, open, snippet))
  useEffect(() => { store?.set(key, state) }, [store, key, state])
  useEffect(() => { setState(s => arrive(s, open, snippet)) }, [open?.nonce, snippet?.nonce])
  const [confirm, setConfirm] = useState('')
  const refocus = useRef(false)
  const items = useMemo(() => snippet ? [SNIPPET, ...state.tabs] : state.tabs, [snippet, state.tabs])
  // The snippet tab goes when the conversation clears it; the last file tab takes over.
  const active = state.active === SNIPPET && !snippet ? state.tabs.at(-1) ?? '' : state.active
  const [list, setList] = usePref<'shown' | 'hidden'>('baton.workbench.list', 'shown')
  const hidden = !!active && list === 'hidden'
  const openPath = useCallback((path: string) => { setConfirm(''); setState(s => withTab(s, path)) }, [])
  const setEdit = useCallback((path: string, edit?: FileEdit) => setState(s => {
    const edits = { ...s.edits }
    if (edit) edits[path] = edit
    else delete edits[path]
    return { ...s, edits }
  }), [])
  useEffect(() => {
    if (!refocus.current) return
    refocus.current = false
    document.querySelector<HTMLElement>('.wb-ftabs [aria-selected=true]')?.focus()
  }, [active])

  function close(id: string, focusNext = false) {
    if (id !== SNIPPET && isDirty(state.edits[id]) && confirm !== id) {
      setState(s => ({ ...s, active: id }))
      setConfirm(id)
      return
    }
    refocus.current = focusNext
    setConfirm('')
    const next = neighbour(items, id, active)
    if (id === SNIPPET) {
      setState(s => ({ ...s, active: next }))
      onCloseSnippet?.()
      return
    }
    setState(s => {
      const edits = { ...s.edits }
      delete edits[id]
      return { ...s, tabs: s.tabs.filter(t => t !== id), active: next, edits }
    })
  }

  const tree = useMemo(() => <Directory dir="" scope={scope} live={live} selected={active === SNIPPET ? '' : active} onSelect={openPath}/>,
    [scope, live, active, openPath])
  const toggle = <ListToggle hidden={hidden} onToggle={() => setList(hidden ? 'shown' : 'hidden')}/>
  return <div className="wb-split" data-list={hidden ? 'hidden' : 'shown'}>
    {!hidden && <section className="wb-browser" aria-label={msg("文件树")} data-preview={!!active}>{tree}</section>}
    {!!active && <div className="wb-tabbed">
      <FileTabBar items={items} active={active} snippet={snippet} dirty={id => isDirty(state.edits[id])}
        onActivate={id => { setConfirm(''); setState(s => ({ ...s, active: id })) }} onClose={close}/>
      {confirm && <Confirm label={msg("关闭未保存的文件")} action={msg("放弃修改并关闭")} cancel={msg("继续编辑")}
        onConfirm={() => close(confirm, true)} onCancel={() => setConfirm('')}>
        {baseName(confirm)} {msg("有未保存的修改，关闭标签会丢弃这些修改。")}</Confirm>}
      <div className="wb-tab-panel" id="wb-file-reader" role="tabpanel" aria-label={active === SNIPPET ? msg('代码片段') : active}>
        {active === SNIPPET && snippet ? <SnippetPreview key={snippet.nonce} snippet={snippet} onBack={() => close(SNIPPET)} list={toggle}/>
          : <Preview key={active} scope={scope} live={live} path={active} open={open?.path === active ? open : undefined} list={toggle}
            editable={editable} edit={state.edits[active]} onEdit={edit => setEdit(active, edit)}/>}
      </div>
    </div>}
  </div>
}

export interface DiffRow { kind: 'hunk' | 'meta' | 'add' | 'del' | 'context'; text: string; oldLine?: number; newLine?: number }

export function diffRows(text: string): DiffRow[] {
  const rows: DiffRow[] = []
  let oldLine = 0, newLine = 0, inHunk = false
  const lines = text.split(/\r?\n/)
  if (lines.at(-1) === '') lines.pop()
  for (const line of lines) {
    if (line.startsWith('diff --git ')) { inHunk = false; continue }
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line)
    if (hunk) {
      oldLine = Number(hunk[1])
      newLine = Number(hunk[2])
      inHunk = true
      rows.push({ kind: 'hunk', text: line })
    } else if (inHunk && line.startsWith('+')) {
      rows.push({ kind: 'add', text: line, newLine: newLine++ })
    } else if (inHunk && line.startsWith('-')) {
      rows.push({ kind: 'del', text: line, oldLine: oldLine++ })
    } else if (inHunk && line.startsWith(' ')) {
      rows.push({ kind: 'context', text: line, oldLine: oldLine++, newLine: newLine++ })
    } else if (!/^(index |--- |\+\+\+ )/.test(line)) {
      rows.push({ kind: 'meta', text: line })
    }
  }
  return rows
}

/** One line of the side-by-side diff: the old text on the left, the new on the right, or a full-width hunk or note. */
export type SplitRow = { kind: 'hunk' | 'meta'; text: string } | { kind: 'pair'; left?: DiffRow; right?: DiffRow }

/** Lines a run of deletions up against the additions that replaced them, as side-by-side views do. */
export function splitRows(rows: DiffRow[]): SplitRow[] {
  const out: SplitRow[] = []
  let dels: DiffRow[] = [], adds: DiffRow[] = []
  const flush = () => {
    for (let i = 0; i < Math.max(dels.length, adds.length); i++) out.push({ kind: 'pair', left: dels[i], right: adds[i] })
    dels = []
    adds = []
  }
  for (const row of rows) {
    if (row.kind === 'del') {
      if (adds.length) flush()
      dels.push(row)
    } else if (row.kind === 'add') adds.push(row)
    else {
      flush()
      out.push(row.kind === 'context' ? { kind: 'pair', left: row, right: row } : { kind: row.kind, text: row.text })
    }
  }
  flush()
  return out
}

function Side({ row, line }: { row?: DiffRow; line?: number }) {
  const kind = row ? row.kind : 'empty'
  return <><span className={'wb-gutter wb-' + kind}>{line}</span><code className={'wb-' + kind}>{row?.text.slice(1)}</code></>
}

interface Nav { index: number; total: number; onStep: (step: number) => void }

function Patch({ scope, live, path, nav, list, tools, banner }: Source & { path: string; nav: Nav; list: ReactNode; tools?: ReactNode; banner?: ReactNode }) {
  const read = useCallback(() => window.baton.workbenchPatch(scope, path), [scope, path])
  const { data, error } = useRead(read, live)
  const rows = useMemo(() => diffRows(data?.text ?? ''), [data?.text])
  const [limit, setLimit] = useState(400)
  const [view, setView] = usePref<'split' | 'unified'>('baton.workbench.diff', 'split')
  const [measure, wide] = useWide(860)
  const split = wide && view === 'split'
  const shown = rows.slice(0, limit)
  return <section className="wb-reader" aria-label={msg("逐行改动")} ref={measure}>
    <div className="wb-reader-head">
      <DocumentTitle path={path} icon="diff"/>
      <div className="wb-reader-tools">
        {wide && <div className="wb-seg" role="group" aria-label={msg("差异显示方式")}>
          <button type="button" aria-pressed={split} onClick={() => setView('split')} title={msg("左边是改动前，右边是改动后")}>{msg("并排")}</button>
          <button type="button" aria-pressed={!split} onClick={() => setView('unified')} title={msg("改动前后按行上下排列")}>{msg("统一")}</button>
        </div>}
        {nav.total > 1 && <span className="wb-step">
          <button type="button" className="wb-tool" title={msg("上一个文件（Alt+↑）")} aria-label={msg("上一个文件")} disabled={nav.index === 0}
            onClick={() => nav.onStep(-1)}><Icon name="chevron" size={14} className="wb-up"/></button>
          <small>{nav.index + 1}/{nav.total}</small>
          <button type="button" className="wb-tool" title={msg("下一个文件（Alt+↓）")} aria-label={msg("下一个文件")} disabled={nav.index === nav.total - 1}
            onClick={() => nav.onStep(1)}><Icon name="chevron" size={14}/></button>
        </span>}
        {tools}
        {list}
      </div>
    </div>
    {banner}
    {!data ? <ReadNotice error={error}/> : !rows.length ? <p className="wb-notice">{msg("没有可显示的逐行改动。")}</p> : <>
      <div className="wb-patch" data-path={path} data-view={split ? 'split' : 'unified'} tabIndex={0} aria-label={path + msg(' 的差异')}>
        {split ? <div className="wb-lines wb-split-lines">
          <div className="wb-sline wb-columns"><span>{msg("原")}</span><span>{msg("改动前")}</span><span>{msg("新")}</span><span>{msg("改动后")}</span></div>
          {splitRows(shown).map((row, i) => row.kind === 'pair'
            ? <div key={i} className="wb-sline" data-old-line={row.left?.oldLine} data-new-line={row.right?.newLine}>
              <Side row={row.left} line={row.left?.oldLine}/><Side row={row.right} line={row.right?.newLine}/></div>
            : <div key={i} className={'wb-sline wb-' + row.kind}><span>{row.text}</span></div>)}</div>
          : <div className="wb-lines"><div className="wb-line wb-columns"><span>{msg("原")}</span><span>{msg("新")}</span><span>{msg("改动")}</span></div>
          {shown.map((row, i) => <div key={i} className={'wb-line wb-' + row.kind}
            data-old-line={row.oldLine} data-new-line={row.newLine}>
            {row.kind === 'hunk' || row.kind === 'meta' ? <span>{row.text}</span>
              : <><span className="wb-gutter">{row.oldLine}</span><span className="wb-gutter">{row.newLine}</span><code>{row.text}</code></>}
          </div>)}</div>}
        {rows.length > limit && <button type="button" className="wb-more" onClick={() => setLimit(n => n + 400)}>{msg("展开后续行")}</button>}
      </div>
      {data.truncated && <p className="wb-notice">{msg("差异过大，仅显示开头。")}</p>}
    </>}
  </section>
}

const STATUS = { get A() { return msg('新增') }, get M() { return msg('修改') }, get D() { return msg('删除') }, get R() { return msg('重命名') } }
const REVERT_EFFECT = { get A() { return msg('这个新文件会被删除') }, get M() { return msg('文件回到这轮改动之前的内容') }, get D() { return msg('被删除的文件会恢复') }, get R() { return msg('文件改回原来的名字和内容') } }

/** The file name first, then its folder dimmed, so a narrow list still shows which file it is. */
function FileName({ path }: { path: string }) {
  const cut = path.lastIndexOf('/')
  return <span className="wb-filename"><b>{path.slice(cut + 1)}</b>{cut > 0 && <i>{path.slice(0, cut)}</i>}</span>
}

/** `canRevert`: the round is a candidate waiting to merge, so one file's changes can be undone in its draft. */
export function WorkbenchChanges({ scope, live, canRevert = false }: Source & { canRevert?: boolean }) {
  const [selected, setSelected] = useState('')
  const [list, setList] = usePref<'shown' | 'hidden'>('baton.workbench.list', 'shown')
  const read = useCallback(() => window.baton.workbenchChanges(scope), [scope])
  const { data, error, put, reload } = useRead(read, live)
  const [revert, setRevert] = useState<{ path: string; busy?: boolean; error?: string }>()
  if (!data) return <ReadNotice error={error}/>
  if (!data.files.length) return <p className="wb-notice" role="status">{live ? msg('当前还没有文件改动。') : msg('这个范围没有文件改动。')}</p>
  const files = data.files
  const index = Math.max(0, files.findIndex(file => file.path === selected))
  const file = files[index], path = file.path
  const hidden = list === 'hidden'
  const step = (by: number) => {
    const next = files[Math.min(files.length - 1, Math.max(0, index + by))]
    setSelected(next.path)
    setRevert(undefined)
    document.querySelector('.wb-change[data-path="' + CSS.escape(next.path) + '"]')?.scrollIntoView({ block: 'nearest' })
  }
  async function confirmRevert() {
    const target = path, next = files[index + 1] ?? files[index - 1]
    setRevert({ path: target, busy: true })
    try {
      await window.baton.workbenchRevertFile(scope, target)
      // Show the shorter list at once and move on to the next changed file, then read the new candidate.
      put({ ...data!, files: files.filter(f => f.path !== target) })
      setSelected(next?.path ?? '')
      setRevert(undefined)
      reload()
    } catch (e) {
      setRevert({ path: target, error: cleanError(e) })
    }
  }
  const asking = revert?.path === path ? revert : undefined
  const tools = canRevert && <button type="button" className="wb-btn" aria-expanded={!!asking} disabled={asking?.busy}
    title={msg("撤销这个文件在本轮的改动，其他文件不受影响")} onClick={() => setRevert(asking ? undefined : { path })}>
    <Icon name="retry" size={13}/>{msg("还原此文件")}</button>
  const banner = canRevert && asking && <>
    {asking.error && <p className="wb-notice wb-error" role="alert">{msg("还原失败：")}{asking.error}</p>}
    <Confirm label={msg("确认还原")} action={asking.busy ? msg('正在还原…') : msg('确认还原')} busy={asking.busy}
      onConfirm={() => void confirmRevert()} onCancel={() => setRevert(undefined)}>{msg("还原")} <b>{path.slice(path.lastIndexOf('/') + 1)}</b>{msg("？")}{REVERT_EFFECT[file.status]}{msg("，本轮其他文件的改动保留。")}</Confirm>
  </>
  const added = files.reduce((n, f) => n + (f.additions ?? 0), 0), removed = files.reduce((n, f) => n + (f.deletions ?? 0), 0)
  return <div className="wb-split" data-list={hidden ? 'hidden' : 'shown'} onKeyDown={e => {
    if (!e.altKey || (e.key !== 'ArrowDown' && e.key !== 'ArrowUp')) return
    e.preventDefault()
    step(e.key === 'ArrowDown' ? 1 : -1)
  }}>
    {!hidden && <section className="wb-change-list" aria-label={msg("改动文件")}>
      <p className="wb-list-head"><span>{files.length} {msg("个文件")}</span><small className="wb-plus">+{added}</small><small className="wb-minus">−{removed}</small></p>
      {files.map(file => <button className="wb-change" key={file.path} data-path={file.path} type="button"
        aria-current={file.path === path ? 'true' : undefined} onClick={() => { setSelected(file.path); setRevert(undefined) }} title={file.path}>
        <span className={'wb-status s' + file.status} title={STATUS[file.status]}>{file.status}</span>
        <FileName path={file.path}/>
        {file.additions != null && <small className="wb-plus">+{file.additions}</small>}
        {file.deletions != null && <small className="wb-minus">−{file.deletions}</small>}
      </button>)}
      {data.truncated && <p className="wb-notice">{msg("仅显示部分改动文件。")}</p>}
    </section>}
    {/* Git has no line diff for an image. Show the changed picture itself unless it was deleted. */}
    {imageTypeForName(path) && file.status !== 'D'
      ? <ImagePreview key={path} path={path} scope={scope} live={live} tools={tools} banner={banner}
        list={<ListToggle hidden={hidden} onToggle={() => setList(hidden ? 'shown' : 'hidden')}/>}/>
      : <Patch key={path} path={path} scope={scope} live={live} nav={{ index, total: files.length, onStep: step }} tools={tools} banner={banner}
        list={<ListToggle hidden={hidden} onToggle={() => setList(hidden ? 'shown' : 'hidden')}/>}/>}
  </div>
}
