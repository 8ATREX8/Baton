import { msg } from '../../shared/locale'
import { useMemo, type KeyboardEvent, type ReactNode, type RefObject } from 'react'
import type { JobMode, PromptTemplate, SkillEntry } from '../../shared/types'
import type { HistoryRow } from '../../shared/jobSync'
import type { PermissionMode } from '../../shared/permissionMode'
import ChatInput from './ChatInput'
import Kbd from './ui/Kbd'
import PermissionModePicker, { nextPermission, type PermissionWebSearchConfig } from './PermissionModePicker'
import ReasoningEffortPicker, { type ReasoningEffortInput } from './ReasoningEffortPicker'
import { AddAttachmentButton, DraftAttachments, type useChatAttachments } from './ChatAttachments'
import { useComposerCommands } from './composerCommands'
import { useComposerSuggestions } from './composerSuggestions'
import { goalModeSupported, parseGoalCommand } from '../../shared/goal'
import { mentionConversations, ReferenceChips, type ConversationReferences } from './conversationMentions'
import { useDraftSaveFailed } from './composerDrafts'
import './composer.css'

/** Enter typed while an input method is still composing picks a candidate; it must never send. */
const composing = (e: KeyboardEvent) => e.nativeEvent.isComposing || e.keyCode === 229

/**
 * The message box shared by a new conversation and a follow-up. Every setting for the next message sits
 * in its bottom row: mode, model or participants, dispatch rule on the left; permission, attachments and
 * the send button on the right. The status strip, when given, is attached to its top edge.
 *
 * Keys in the text box: Enter sends, Shift+Enter breaks the line, Shift+Tab steps the permission mode,
 * Esc is offered to `onEscape` (a follow-up uses it to stop the running turn).
 */
export default function ComposerCore({ variant, inputRef, value, onValueChange, readOnly, placeholder, ariaLabel, autoFocus,
  repo, templates, skills, attachments, onSubmit, onEscape, permission, leading, trailing, notes = [], strip, children, submitStatus, reasoningEffort,
  allowBtw = false, conversations, currentConversationId, references, repoContextChip }: {
  repo: string
  templates?: PromptTemplate[]
  /** The project's skills, offered after `/`. */
  skills?: readonly SkillEntry[]
  variant: 'home' | 'followup'
  inputRef: RefObject<HTMLTextAreaElement | null>
  value: string
  onValueChange: (value: string) => void
  readOnly?: boolean
  placeholder: string
  ariaLabel: string
  autoFocus?: boolean
  attachments: ReturnType<typeof useChatAttachments>
  onSubmit: () => void
  /** Return true when Esc was used. */
  onEscape?: () => boolean
  permission: { mode: PermissionMode; jobMode: JobMode; disabled?: boolean; webSearch?: PermissionWebSearchConfig; onChange: (mode: PermissionMode) => void }
  /** The next turn's exact reasoning choice, displayed beside rather than inside the model picker. */
  reasoningEffort?: ReasoningEffortInput
  /** Chips at the start of the bottom row. */
  leading: ReactNode
  /** Send and stop buttons at the end of the bottom row. */
  trailing: ReactNode
  /** Short notes under the row. Falsy entries are dropped; with none left the notes box is not drawn. */
  notes?: ReactNode[]
  strip?: ReactNode
  submitStatus?: string
  /** Extra controls inside the box, under the notes. */
  children?: ReactNode
  /** Offer `/btw` among the slash commands (a follow-up only). */
  allowBtw?: boolean
  /** Conversations that `@` may reference, next to the project's files. Needs `references` to keep the picks. */
  conversations?: readonly HistoryRow[][]
  /** The conversation being written in, which is never offered. */
  currentConversationId?: string
  /** The picked conversations, owned by the page that sends them. */
  references?: ConversationReferences
  /** Optional removable chip for attached repository context. */
  repoContextChip?: ReactNode
}) {
  const goalDraft = parseGoalCommand(value)?.action === 'start'
  const shownNotes = notes.filter(Boolean)
  const draftSaveFailed = useDraftSaveFailed()
  const canStepPermission = permission.jobMode !== 'consensus' && !permission.disabled
  const picked = references?.items.map(r => r.id).join('\n') ?? ''
  const full = !!references?.full, mentionable = !!references
  const offered = useMemo(() => mentionable && !full
    ? mentionConversations(conversations, currentConversationId, repo, picked ? picked.split('\n') : []) : [],
  [mentionable, full, conversations, currentConversationId, repo, picked])
  // /clear empties the whole draft: the text (set by the menu), the files and the picked conversations.
  function clearDraft() {
    attachments.clear()
    references?.clear()
  }
  const suggestions = useComposerSuggestions(inputRef, value, repo, templates, canStepPermission, readOnly,
    onValueChange, permission.onChange, clearDraft, { allowBtw, allowGoal: goalModeSupported(permission.jobMode, permission.mode),
      conversations: offered, onMention: references?.add, skills, mode: permission.jobMode })
  // The command palette sets the permission the same way the chip does, then hands the keyboard back to the box.
  useComposerCommands(command => {
    if (!('permission' in command) || !canStepPermission) return
    if (command.permission !== permission.mode) permission.onChange(command.permission)
    inputRef.current?.focus({ preventScroll: true })
  })
  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (composing(e) || e.altKey || e.ctrlKey || e.metaKey) return
    if (suggestions.keyDown(e)) return
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      onSubmit()
    } else if (e.key === 'Tab' && e.shiftKey && canStepPermission) {
      e.preventDefault()
      permission.onChange(nextPermission(permission.mode))
    } else if (e.key === 'Escape' && onEscape?.()) {
      e.preventDefault()
    }
  }
  const home = variant === 'home'
  return <div className={'composer-core ' + variant}>
    {strip}
    {submitStatus && <p className="permission-hint" role="status" aria-label={msg("消息发送进度")}>{submitStatus}</p>}
    <form className={home ? 'composer' : 'followup-form'} onDragOver={attachments.onDragOver} onDrop={attachments.onDrop}
      onSubmit={e => { e.preventDefault(); onSubmit() }}>
      {suggestions.menu}
      <ChatInput {...suggestions.aria} onSelect={e => suggestions.tracker(e.currentTarget)}
        shortcuts={!value && !readOnly && <div className="composer-shortcuts">
          {(repo || offered.length > 0) && <button type="button" aria-label={msg("引用文件或对话")} title={msg("引用项目文件或对话（@）")}
            onClick={() => suggestions.openShortcut('@')}><Kbd keys="@"/><span className="shortcut-label">{msg("引用")}</span></button>}
          <button type="button" aria-label={msg("打开快捷指令")} title={msg("打开快捷指令、Skills 与模板（/）")}
            onClick={() => suggestions.openShortcut('/')}><Kbd keys="/"/><span className="shortcut-label">{msg("指令")}</span></button>
        </div>}
        onClick={e => suggestions.tracker(e.currentTarget)}
        onKeyUp={e => { if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) suggestions.tracker(e.currentTarget) }}
        onBlur={suggestions.dismiss} ref={inputRef} minHeight={home ? 104 : 46} grip={home ? 'bottom' : 'top'} rows={home ? undefined : 2} autoFocus={autoFocus}
        aria-label={ariaLabel} aria-keyshortcuts="Enter Shift+Enter Shift+Tab" placeholder={placeholder} value={value} readOnly={readOnly}
        onChange={e => { suggestions.tracker(e.currentTarget, true); onValueChange(e.target.value) }} onPaste={attachments.onPaste} onKeyDown={onKeyDown}/>
      <DraftAttachments draft={attachments}/>
      {draftSaveFailed && <p className="chat-attachment-error" role="alert">{msg("草稿未能保存到磁盘，当前内容还在。退出前请先复制重要内容或腾出空间。")}</p>}
      <ReferenceChips refs={references} disabled={readOnly}/>
      {repoContextChip}
      <div className="composer-bar">
        <div className="composer-chips">{leading}</div>
        <div className="composer-buttons">
          {/* The home box sits near the top of the page, so its menus open downward; the follow-up box is at the bottom. */}
          {reasoningEffort && <ReasoningEffortPicker {...reasoningEffort} opensAbove={!home}/>}
          <PermissionModePicker mode={permission.mode} jobMode={permission.jobMode} disabled={permission.disabled}
            webSearch={permission.webSearch} placement={home ? 'bottom-end' : 'top-end'} onChange={permission.onChange}/>
          <AddAttachmentButton draft={attachments}/>
          {trailing}
        </div>
      </div>
      {(shownNotes.length > 0 || goalDraft) && <div className="composer-notes">
        {goalDraft && <p>{permission.jobMode === 'manual' ? permission.mode === 'plan'
          ? msg('聊天目标：用当前模型逐轮调查，只读、不修改文件。')
          : msg('聊天目标：用当前模型逐轮推进，沿用现有权限；代码候选需本地验收。')
          : msg('派单目标：运行当前项目的全量检查，保留现有权限，不会自动合并。')}</p>}{shownNotes}
      </div>}
      {children}
    </form>
  </div>
}
