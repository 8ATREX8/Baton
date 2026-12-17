import { msg } from '../../shared/locale'
import { useEffect, useState } from 'react'
import type { ChatWebSearchMode, ConnectionProtocol, ModelConnection } from '../../shared/types'
import { hasCodexSearchProviderOverride, protocolCapabilities, supportedChatWebSearch } from '../../shared/protocolCapabilities'
import Chip from './ui/Chip'
import Menu, { type MenuItem, type MenuPlacement } from './ui/Menu'

export const CHAT_WEB_SEARCH_STORAGE_KEY = 'baton.chatWebSearch'
const DEFAULT_UNSUPPORTED_NOTE = () => msg('当前连接不支持内置联网搜索，可在消息中粘贴链接使用网页快照。')

const prefListeners = new Set<() => void>()

/** Read the user's persisted chat web-search preference; corrupt or unknown values fall back to 'off'. */
export function readChatWebSearchPref(): ChatWebSearchMode {
  try {
    const saved = localStorage.getItem(CHAT_WEB_SEARCH_STORAGE_KEY)
    return saved === 'cached' || saved === 'live' ? saved : 'off'
  } catch {
    return 'off'
  }
}

/** Persist the user's chat web-search preference and notify active composers. */
export function writeChatWebSearchPref(mode: ChatWebSearchMode) {
  try {
    localStorage.setItem(CHAT_WEB_SEARCH_STORAGE_KEY, mode)
  } catch { /* ignore storage quota/privacy failures */ }
  for (const listener of prefListeners) listener()
}

/** Shared persisted chat web-search preference used by both new-chat and follow-up composers. */
export function useChatWebSearchPref(): [ChatWebSearchMode, (next: ChatWebSearchMode) => void] {
  const [pref, setPref] = useState<ChatWebSearchMode>(readChatWebSearchPref)
  useEffect(() => {
    const sync = () => setPref(readChatWebSearchPref())
    const onStorage = (e: StorageEvent) => {
      if (e.key === null || e.key === CHAT_WEB_SEARCH_STORAGE_KEY) sync()
    }
    prefListeners.add(sync)
    window.addEventListener('storage', onStorage)
    sync()
    return () => {
      prefListeners.delete(sync)
      window.removeEventListener('storage', onStorage)
    }
  }, [])
  return [pref, writeChatWebSearchPref]
}

/** Resolve the effective web-search mode for a connection without mutating the user's stored preference. */
export function resolveChatWebSearch(
  requested: ChatWebSearchMode,
  connection?: Pick<ModelConnection, 'protocol' | 'args'>,
  fallbackProtocol?: ConnectionProtocol
) {
  const protocol = connection?.protocol ?? fallbackProtocol
  const supported = supportedChatWebSearch(protocol, connection)
  let effective: ChatWebSearchMode = 'off'
  if (requested !== 'off' && supported.length > 0) {
    if (supported.includes(requested)) effective = requested
    else if (requested === 'cached' && supported.includes('live')) effective = 'live'
  }
  let note = (protocol && protocolCapabilities[protocol]?.chatWebSearchNote) || DEFAULT_UNSUPPORTED_NOTE()
  if (protocol === 'codex-cli' && hasCodexSearchProviderOverride(connection?.args)) {
    note = msg('当前 Codex 连接配置了自定义提供方参数（--oss / --local-provider / --remote），不支持内置联网搜索，可在消息中粘贴链接使用网页快照。')
  } else if (protocol && connection?.args?.some(arg => arg === '--' || protocolCapabilities[protocol]?.reservedArgs?.test(arg))) {
    note = msg('当前连接包含保留启动参数，暂不支持内置联网搜索，可在消息中粘贴链接使用网页快照。')
  }
  return { supported, effective, note }
}

/** Menu choices adapted to what the active connection supports. */
export function webSearchMenuItems(supported: readonly ChatWebSearchMode[]): MenuItem<ChatWebSearchMode>[] {
  if (!supported.length) return []
  if (supported.includes('cached')) {
    return [
      { value: 'off', label: msg('关闭'), description: msg('默认离线聊天，不触发服务商联网搜索') },
      { value: 'cached', label: msg('索引搜索（推荐）'), description: msg('查服务商缓存索引，命令沙盒仍断网') },
      { value: 'live', label: msg('实时搜索'), description: msg('实时检索网页，命令沙盒仍断网') }
    ]
  }
  return [
    { value: 'off', label: msg('关闭'), description: msg('默认离线聊天，不开启网页工具') },
    { value: 'live', label: msg('联网搜索'), description: msg('使用受控网页工具检索与读取，不含终端命令') }
  ]
}

/** Short label for the active web-search state shown in tooltips and accessible labels. */
export function webSearchModeLabel(effective: ChatWebSearchMode, supported: readonly ChatWebSearchMode[]) {
  if (effective === 'off') return msg('关闭')
  if (effective === 'cached') return msg('索引搜索')
  return supported.includes('cached') ? msg('实时搜索') : msg('联网搜索')
}

/**
 * Standalone per-turn controlled web-search chip (kept as a reusable helper; composer now embeds web search inside PermissionModePicker).
 */
export default function WebSearchChip({ value, connection, fallbackProtocol, disabled = false, placement = 'top-start', onChange }: {
  value: ChatWebSearchMode
  connection?: Pick<ModelConnection, 'protocol' | 'args'>
  fallbackProtocol?: ConnectionProtocol
  disabled?: boolean
  placement?: MenuPlacement
  onChange: (next: ChatWebSearchMode) => void
}) {
  const { supported, effective, note } = resolveChatWebSearch(value, connection, fallbackProtocol)
  if (!supported.length) {
    return <Chip className="web-search-chip unsupported" icon="globe" label={msg("联网")} value={msg("不支持")} disabled
      aria-label={msg("联网搜索：不支持")} title={note}/>
  }

  const hasCached = supported.includes('cached')
  const items = webSearchMenuItems(supported)
  const labelText = webSearchModeLabel(effective, supported)
  const tip = effective === 'off'
    ? (hasCached ? msg('联网搜索：关闭（可选索引搜索或实时搜索，命令沙盒仍断网）') : msg('联网搜索：关闭（开启后使用受控网页工具，不含终端命令）'))
    : effective === 'cached'
      ? msg('联网搜索：索引搜索（查服务商缓存索引，命令沙盒仍断网）')
      : hasCached
        ? msg('联网搜索：实时搜索（实时检索网页，命令沙盒仍断网）')
        : msg('联网搜索：已开启（使用受控网页工具，不含终端命令）')

  return <Menu label={msg("联网搜索")} heading={msg("聊天联网搜索")} value={effective} disabled={disabled} placement={placement}
    items={items} onSelect={onChange}
    trigger={triggerProps => <Chip {...triggerProps} className={'web-search-chip' + (effective !== 'off' ? ' active' : '')}
      icon="globe" tone={effective !== 'off' ? 'running' : 'default'} label={msg("联网")} value={labelText} chevron
      aria-label={msg('联网搜索：') + labelText} title={tip}/>}/>
}
