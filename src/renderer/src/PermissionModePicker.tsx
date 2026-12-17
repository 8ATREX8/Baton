import { msg } from '../../shared/locale'
import { PERMISSION_MODES, type PermissionMode } from '../../shared/permissionMode'
import type { ChatWebSearchMode, JobInfo, JobMode } from '../../shared/types'
import { effectivePermission } from '../../shared/jobs'
import { Icon } from './icons'
import Chip from './ui/Chip'
import Menu, { type MenuPlacement } from './ui/Menu'
import { webSearchMenuItems, webSearchModeLabel } from './WebSearchChip'
import './permission-mode.css'

export interface PermissionWebSearchConfig {
  supported: readonly ChatWebSearchMode[]
  effective: ChatWebSearchMode
  note: string
  onChange: (next: ChatWebSearchMode) => void
}

export function permissionLabel(mode: PermissionMode = 'auto') {
  return PERMISSION_MODES.find(item => item.value === mode)!.label
}

export function turnPermissionLabel(job: JobInfo) {
  return job.mode === 'consensus' ? msg('讨论只读') : permissionLabel(effectivePermission(job))
}

/** The sentence shown under the composer for a permission mode, or '' when the mode needs none. */
export function permissionNote(mode: PermissionMode) {
  return mode === 'acceptEdits' ? msg('部分连接会自动运行工作树内的命令，宿主检查需单独确认。')
    : mode === 'ask' ? msg('执行模型按连接能力逐项确认或先确认整批方案。') : ''
}

/** The mode after `mode` in menu order, wrapping round. Shift+Tab in the composer steps through them. */
export function nextPermission(mode: PermissionMode): PermissionMode {
  const index = PERMISSION_MODES.findIndex(item => item.value === mode)
  return PERMISSION_MODES[(index + 1) % PERMISSION_MODES.length].value
}

export function PermissionHint({ mode }: { mode: PermissionMode }) {
  const note = permissionNote(mode)
  return note ? <p className="permission-hint"><Icon name="info" size={13}/>{note}</p> : null
}

/** The permission chip in the composer: pick with the mouse, the arrow keys or 1–4. A discussion is always read-only. */
export default function PermissionModePicker({ mode, jobMode, disabled, placement = 'top-end', webSearch, onChange }: {
  mode: PermissionMode; jobMode: JobMode; disabled?: boolean; placement?: MenuPlacement
  /** Optional chat-only web-search section shown below the local permission options. */
  webSearch?: PermissionWebSearchConfig
  onChange: (value: PermissionMode) => void
}) {
  const readonly = jobMode === 'consensus'
  const chatWebSearch = jobMode === 'manual' ? webSearch : undefined
  const webItems = chatWebSearch ? webSearchMenuItems(chatWebSearch.supported) : []
  const webActive = !!chatWebSearch && chatWebSearch.effective !== 'off'
  const webLabel = chatWebSearch ? webSearchModeLabel(chatWebSearch.effective, chatWebSearch.supported) : ''
  const label = readonly ? msg('讨论只读') : permissionLabel(mode)
  const triggerAriaLabel = webActive ? msg("权限模式：{0} · 联网：{1}", label, webLabel) : msg('权限模式：') + label
  const triggerTitle = readonly ? msg('讨论始终只读')
    : webActive ? msg("权限：{0} · 联网：{1}（输入框内按 Shift+Tab 切换权限）", label, webLabel)
      : msg('选择这条消息的权限模式（输入框内按 Shift+Tab 切换）')

  return <Menu label={msg("权限模式")} heading={msg("权限模式")} numbered value={mode} disabled={readonly || disabled} placement={placement} onSelect={onChange}
    items={PERMISSION_MODES.map(item => ({ value: item.value, label: item.label, description: item.description }))}
    footer={chatWebSearch ? close => <div className="permission-web-section" role="group" aria-label={msg("联网搜索")}>
      <div className="permission-menu-sep" role="separator"/>
      <div className="ui-menu-heading permission-web-heading" aria-hidden="true">
        <Icon name="globe" size={12}/><span>{msg("联网搜索")}</span>
      </div>
      {webItems.length > 0 ? webItems.map(item => {
        const checked = chatWebSearch.effective === item.value
        return <button type="button" key={item.value} data-web-search={item.value} role="menuitemradio"
          aria-checked={checked} tabIndex={-1}
          onClick={() => {
            close()
            if (item.value !== chatWebSearch.effective) chatWebSearch.onChange(item.value)
          }}>
          <span className="ui-menu-text"><b>{item.label}</b>{item.description && <small>{item.description}</small>}</span>
          {checked && <Icon name="check" size={14}/>}
        </button>
      }) : <p className="permission-web-note"><Icon name="info" size={12}/><span>{chatWebSearch.note}</span></p>}
    </div> : undefined}
    trigger={props => <Chip {...props} className={'permission-trigger' + (webActive ? ' has-web-search' : '')}
      icon="shield" tone={webActive ? 'running' : 'default'} label={msg("权限")} value={label} chevron={!readonly}
      aria-label={triggerAriaLabel} aria-keyshortcuts={readonly ? undefined : 'Shift+Tab'} title={triggerTitle}>
      {webActive && <span className="permission-web-badge" aria-hidden="true"><Icon name="globe" size={12}/></span>}
    </Chip>}/>
}
