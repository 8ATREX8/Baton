import { useLocale } from './LocaleProvider'
import { msg } from '../../shared/locale'
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from 'react'
import { permissionCommands } from '../../shared/promptTemplates'
import { GOAL_COMMAND } from '../../shared/goal'
import type { JobMode, PermissionMode, PromptTemplate, RepoFileIndex, SkillEntry } from '../../shared/types'
import { matchConversations, mentionMeta, type MentionConversation } from './conversationMentions'
import { ModeIcon } from './icons'
import { isExternalSkill, rankSkills, SCOPE_LABEL, skillSummary } from './skillsStore'

const cache = new Map<string, { at: number; result: Promise<RepoFileIndex> }>()
function fileIndex(repo: string) {
  const now = Date.now()
  for (const [key, entry] of cache) if (now - entry.at >= 30_000) cache.delete(key)
  const cached = cache.get(repo)
  if (cached) return cached.result
  const result = window.baton.listRepoFiles(repo).catch(error => {
    if (cache.get(repo)?.result === result) cache.delete(repo)
    throw error
  })
  cache.set(repo, { at: now, result })
  return result
}

const initials = (s: string) => (s.match(/(?:^|[^\p{L}\p{N}])[\p{L}\p{N}]|(?<=[a-z])[A-Z]/gu) ?? [])
  .map(part => part.at(-1)).join('').toLowerCase()

function segmentMatch(path: string, segments: string[]) {
  if (segments.length < 2) return false
  let next = 0
  for (const part of path.split('/')) {
    if (part.startsWith(segments[next]) && ++next === segments.length) return true
  }
  return false
}

export function matchingFiles(files: string[], query: string) {
  const q = query.toLowerCase()
  if (!q) return files.slice(0, 12)
  const segments = q.split('/').filter(Boolean)
  const matches: { path: string; score: number }[] = []
  for (const path of files) {
    const lower = path.toLowerCase(), name = lower.slice(lower.lastIndexOf('/') + 1)
    const score = name === q ? 0 : name.startsWith(q) ? 1 : name.includes(q) ? 2 : lower.includes(q) ? 3
      : initials(path.slice(path.lastIndexOf('/') + 1)).startsWith(q) ? 4 : segmentMatch(lower, segments) || initials(path).includes(q) ? 5 : -1
    if (score >= 0) matches.push({ path, score })
  }
  return matches.sort((a, b) => a.score - b.score || a.path.length - b.path.length || a.path.localeCompare(b.path))
    .slice(0, 12).map(match => match.path)
}

interface Choice {
  key: string; label: string; insert: string; permission?: PermissionMode; clear?: boolean; conversation?: MentionConversation
  /** What follows `/` for a command, skill or template. */
  trigger?: string
  skill?: SkillEntry
  offMode?: boolean
  group?: SlashGroup
}
type SlashGroup = 'commands' | 'skills' | 'templates'
const SLASH_GROUPS: { id: SlashGroup; label: string }[] = [
  { id: 'commands', get label() { return msg('快捷指令') } }, { id: 'skills', label: 'Skills' }, { id: 'templates', get label() { return msg('自定义模板') } }
]
const NO_SKILLS: readonly SkillEntry[] = []

/** Extras a box may offer. Without them the menu behaves exactly as on the new-conversation page. */
export interface SuggestionOptions {
  /** A follow-up offers `/btw`, the side question that never interrupts the running turn. */
  allowBtw?: boolean
  /** Offer the native goal only at the beginning of a supported message. */
  allowGoal?: boolean
  /** Earlier conversations offered after `@`, next to the project's files. */
  conversations?: readonly MentionConversation[]
  /** Called with the conversation picked from the 「历史对话」 group. */
  onMention?: (conversation: MentionConversation) => void
  /** The project's skills, offered after `/` between the built-in commands and the saved templates. */
  skills?: readonly SkillEntry[]
  /** The mode the message will be sent in; skills meant for other modes sort last. */
  mode?: JobMode
}

const NO_CHATS: readonly MentionConversation[] = []

export function useComposerSuggestions(input: RefObject<HTMLTextAreaElement | null>, value: string, repo: string,
  templates: PromptTemplate[] | undefined, allowPermission: boolean, readOnly: boolean | undefined,
  update: (value: string) => void, changePermission: (mode: PermissionMode) => void, clear: () => void,
  options: SuggestionOptions = {}) {
  const { allowBtw = false, allowGoal = false, onMention, skills = NO_SKILLS, mode } = options
  const conversations = onMention ? options.conversations ?? NO_CHATS : NO_CHATS
  const id = useId()
  const [caret, setCaret] = useState<number | null>(null)
  const [closed, setClosed] = useState(false)
  const [selected, select] = useState(0)
  const restore = useRef<number | null>(null)
  const shortcut = useRef<'@' | '/' | null>(null)
  const prefix = caret === null || readOnly || closed ? '' : value.slice(0, caret)
  const file = /(?:^|\s)@([^\s@"\\]*)$/u.exec(prefix)
  const slash = /(?:^|\n)\/([\p{L}\p{N}_-]*)$/u.exec(prefix)
  const offerGoal = allowGoal && slash?.index === 0
  const mention = !!file
  const showFiles = !!(file && repo)
  const query = file?.[1] ?? slash?.[1] ?? ''
  const mentionQuery = file ? file[1] : null
  const chats = useMemo(() => mentionQuery === null ? NO_CHATS : matchConversations(conversations, mentionQuery),
    [mentionQuery, conversations])
  const visible = showFiles || chats.length > 0 || !!slash
  const [index, setIndex] = useState<{ repo: string; data?: RepoFileIndex; error?: boolean }>()
  useEffect(() => {
    if (!showFiles) return
    let live = true
    void fileIndex(repo).then(data => { if (live) setIndex({ repo, data }) },
      () => { if (live) setIndex({ repo, error: true }) })
    return () => { live = false }
  }, [showFiles, repo])
  const data = index?.repo === repo ? index.data : undefined
  const { locale } = useLocale()
  const choices = useMemo((): Choice[] => {
    if (!visible) return []
    if (mention) {
      const files: Choice[] = showFiles ? matchingFiles(data?.files ?? [], query).map(path => ({
        key: path, label: path, insert: '@' + (/[\s"\\]/.test(path) ? JSON.stringify(path) : path) + ' '
      })) : []
      return [...files, ...chats.map(c => ({ key: 'chat:' + c.id, label: c.title, insert: '', conversation: c }))]
    }
    const q = query.toLowerCase()
    const commands: Choice[] = allowPermission ? Object.entries(permissionCommands).map(([key, label]) =>
      ({ key, trigger: key, label, insert: '', permission: key as keyof typeof permissionCommands })) : []
    if (allowBtw) commands.unshift({ key: 'btw', trigger: 'btw', label: msg('临时侧问 · 不打断当前任务'), insert: '/btw ' })
    if (offerGoal) commands.push({ key: GOAL_COMMAND, trigger: GOAL_COMMAND,
      label: mode === 'manual' ? msg('目标模式 · 用当前模型串行推进') : msg('目标模式 · 持续派单并检查结果'), insert: '/goal ' })
    commands.push({ key: 'clear', trigger: 'clear', label: msg('清空当前草稿'), insert: '', clear: true })
    const skillTriggers = new Set(skills.map(s => s.trigger))
    const found: Choice[] = rankSkills(skills, q, mode).filter(({skill}) => !offerGoal || skill.trigger !== GOAL_COMMAND).slice(0, 30).map(({ skill, offMode }) =>
      ({ key: 'skill:' + skill.trigger, trigger: skill.trigger, label: skill.title, insert: skill.content, skill, offMode }))
    // A template that shares a skill's trigger would offer the same `/word` twice; the skill wins.
    const saved: Choice[] = (templates ?? []).filter(t => (!offerGoal || t.trigger !== GOAL_COMMAND) && !skillTriggers.has(t.trigger) &&
      (t.trigger.startsWith(q) || (!!q && t.title.toLowerCase().includes(q))))
      .map(t => ({ key: 'template:' + t.trigger, trigger: t.trigger, label: t.title, insert: t.content }))
    const tag = (group: SlashGroup, list: Choice[]) => list.map(c => ({ ...c, group }))
    return [...tag('commands', commands.filter(c => c.trigger!.startsWith(q))), ...tag('skills', found), ...tag('templates', saved.slice(0, 12))]
  }, [locale, visible, mention, showFiles, data, query, chats, allowPermission, allowBtw, offerGoal, templates, skills, mode])
  const fileCount = choices.filter(c => !c.conversation).length
  const sectioned = mention && chats.length > 0
  const active = Math.min(selected, Math.max(choices.length - 1, 0))
  useEffect(() => {
    if (visible) document.getElementById(id + '-' + active)?.scrollIntoView?.({ block: 'nearest' })
  }, [active, visible, id])
  useLayoutEffect(() => {
    if (restore.current === null) return
    input.current?.setSelectionRange(restore.current, restore.current)
    restore.current = null
  }, [value, input, closed])
  function openShortcut(trigger: '@' | '/') {
    if (value || readOnly) return
    input.current?.focus({ preventScroll: true })
    shortcut.current = trigger
    restore.current = 1
    setCaret(1)
    setClosed(false)
    select(0)
    update(trigger)
  }
  function pick(choice: Choice) {
    if (caret === null) return
    shortcut.current = null
    const start = caret - query.length - 1
    if (choice.conversation) {
      // A conversation becomes a chip: the `@query` that found it leaves the text, and nothing else is added.
      const head = value.slice(0, start)
      let tail = value.slice(caret).replace(/^[^\s@"]*/, '')
      if ((!head || /\s$/.test(head)) && /^[ \t]/.test(tail)) tail = tail.slice(1)
      restore.current = head.length
      setClosed(true)
      update(head + tail)
      onMention?.(choice.conversation)
      input.current?.focus({ preventScroll: true })
      return
    }
    const tail = value.slice(caret).replace(mention ? /^[^\s@"]*/ : /^[\p{L}\p{N}_-]*/u, '')
    const insert = mention && /^\s/.test(tail) ? choice.insert.trimEnd() : choice.insert
    const next = choice.clear ? '' : value.slice(0, start) + insert + tail
    restore.current = choice.clear ? 0 : start + insert.length + (mention && insert !== choice.insert ? 1 : 0)
    if (choice.permission) changePermission(choice.permission)
    if (choice.clear) clear()
    setClosed(true)
    update(next)
    input.current?.focus({ preventScroll: true })
  }
  function dismiss() {
    // Only undo a button's untouched trigger. Never clear text the user typed.
    if (shortcut.current === value) update('')
    shortcut.current = null
    setClosed(true)
  }
  function keyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (!visible || e.shiftKey || !['ArrowDown','ArrowUp','Escape','Tab','Enter'].includes(e.key)) return false
    e.preventDefault()
    e.stopPropagation()
    if (e.key === 'Escape') dismiss()
    else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (choices.length) select((active + (e.key === 'ArrowDown' ? 1 : -1) + choices.length) % choices.length)
    } else if (choices[active]) pick(choices[active])
    return true
  }
  const tracker = (el: HTMLTextAreaElement, changed = false) => {
    if (changed) shortcut.current = null
    const pos = el.selectionStart === el.selectionEnd ? el.selectionStart : null
    if (changed || pos !== caret) { setClosed(false); select(0); setCaret(pos) }
  }
  const option = (c: Choice, i: number) => <button type="button" role="option" tabIndex={-1} key={c.key} id={id + '-' + i}
    aria-selected={active === i} className={c.conversation ? 'suggestion-chat' : c.skill ? 'suggestion-skill' : undefined}
    data-off-mode={c.offMode || undefined} title={c.offMode ? msg('这个 Skill 主要用于其他模式，仍可插入') : undefined}
    onMouseDown={e => e.preventDefault()} onClick={() => pick(c)}>
    {c.conversation ? <>
      <ModeIcon mode={c.conversation.mode} size={12}/>
      <span className="suggestion-chat-title">{c.label}</span>
      <span className="suggestion-chat-meta">{mentionMeta(c.conversation)}</span>
    </> : c.skill ? <>
      <code>/{c.trigger}</code>
      <span className="suggestion-skill-title">{c.label}</span>
      <span className="suggestion-skill-desc">{skillSummary(c.skill)}</span>
      <span className="skill-scope" data-scope={c.skill.scope}
        title={isExternalSkill(c.skill.scope) ? msg('外部只读 Skill') : undefined}>{SCOPE_LABEL[c.skill.scope]}</span>
    </> : <>{!mention && <code>/{c.trigger}</code>}{c.label}</>}
  </button>
  function slashMenu() {
    return <div className="composer-suggestions sectioned" id={id} role="listbox" aria-label={msg("快捷指令、Skills 与模板")}>
      {SLASH_GROUPS.map(group => {
        const start = choices.findIndex(c => c.group === group.id), list = choices.filter(c => c.group === group.id)
        return list.length > 0 && <div key={group.id} className="suggestion-group" role="group" aria-label={group.label}>
          <div className="suggestion-heading" aria-hidden="true">{group.label}</div>
          {list.map((c, i) => option(c, start + i))}
        </div>
      })}
      {!choices.length && <small>{msg("没有匹配的指令")}</small>}
    </div>
  }
  const fileStatus = showFiles && !fileCount && <small>{!data ? index?.repo === repo && index.error ? msg('无法读取文件索引') : msg('正在读取文件索引…')
    : msg('没有匹配的文件')}</small>
  const truncated = showFiles && data?.truncated && <small>{msg("仅检索前 5000 个已跟踪文件")}</small>
  return {
    tracker, keyDown, openShortcut, dismiss,
    aria: { 'aria-autocomplete': 'list' as const, 'aria-controls': visible ? id : undefined,
      'aria-activedescendant': visible && choices.length ? id + '-' + active : undefined },
    menu: visible && (sectioned
      ? <div className="composer-suggestions sectioned" id={id} role="listbox" aria-label={msg("引用仓库文件或历史对话")}>
        {showFiles && <div className="suggestion-group" role="group" aria-label={msg("仓库文件")}>
          <div className="suggestion-heading" aria-hidden="true">{msg("仓库文件")}</div>
          {choices.slice(0, fileCount).map(option)}
          {fileStatus}
          {truncated}
        </div>}
        <div className="suggestion-group" role="group" aria-label={msg("历史对话")}>
          <div className="suggestion-heading" aria-hidden="true">{msg("历史对话")}</div>
          {choices.slice(fileCount).map((c, i) => option(c, fileCount + i))}
        </div>
      </div>
      : slash && !mention ? slashMenu()
      : <div className="composer-suggestions" id={id} role="listbox" aria-label={msg("仓库文件")}>
        {choices.map(option)}
        {!choices.length && <small>{!data ? index?.repo === repo && index.error ? msg('无法读取文件索引') : msg('正在读取文件索引…') : msg('没有匹配的文件')}</small>}
        {truncated}
      </div>)
  }
}
