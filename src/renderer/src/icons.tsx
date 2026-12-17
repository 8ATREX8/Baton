import { msg } from '../../shared/locale'
import type { ReactNode } from 'react'
import type { AgentId, ConnectionSnapshot, JobMode, ModelConnection } from '../../shared/types'
import type { Models } from './ui'

/** Small stroke icons (24×24 grid, currentColor) so the UI needs no icon dependency. */
const PATHS = {
  plus: <path d="M12 5v14M5 12h14"/>,
  paperclip: <path d="m21 11-8.5 8.5a5 5 0 0 1-7-7l9-9a3.5 3.5 0 0 1 5 5L10 18a2 2 0 0 1-3-3l8-8"/>,
  image: <><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="m21 16-5-5L5 21"/></>,
  chevron: <path d="m6 9 6 6 6-6"/>,
  chat: <path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12Z"/>,
  chart: <path d="M6 20V11M12 20V4M18 20v-7M21 20H3"/>,
  settings: <><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1Z"/></>,
  folder: <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z"/>,
  pin: <path d="M9 3h6l-1 6 3 3.5H7L10 9 9 3ZM12 12.5V21"/>,
  folderPlus: <><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z"/><path d="M12 11v5M9.5 13.5h5"/></>,
  swap: <path d="M7 4 3 8l4 4M3 8h14M17 20l4-4-4-4M21 16H7"/>,
  sun: <><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></>,
  moon: <path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z"/>,
  monitor: <><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/></>,
  send: <path d="M12 19V5M5 12l7-7 7 7"/>,
  board: <><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16M15 4v16"/></>,
  diff: <><path d="M12 3v12M6 9h12"/><path d="M6 20h12"/></>,
  list: <path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>,
  close: <path d="M18 6 6 18M6 6l12 12"/>,
  check: <path d="M20 6 9 17l-5-5"/>,
  merge: <><circle cx="6" cy="6" r="2.5"/><circle cx="6" cy="18" r="2.5"/><circle cx="18" cy="12" r="2.5"/><path d="M6 8.5v7M8.3 7.3C11 9 13 12 15.5 12"/></>,
  stop: <rect x="6" y="6" width="12" height="12" rx="2"/>,
  archive: <><rect x="3" y="4" width="18" height="4" rx="1"/><path d="M5 8v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8M10 12h4"/></>,
  trash: <path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/>,
  sparkles: <path d="M12 3l1.8 4.7L18.5 9.5l-4.7 1.8L12 16l-1.8-4.7L5.5 9.5l4.7-1.8L12 3ZM19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8L19 15Z"/>,
  hand: <path d="M7 11V6a1.5 1.5 0 0 1 3 0v4M10 10V4.5a1.5 1.5 0 0 1 3 0V10M13 10V5.5a1.5 1.5 0 0 1 3 0V12M16 9.5a1.5 1.5 0 0 1 3 0V15a6 6 0 0 1-6 6h-1.5a6 6 0 0 1-4.6-2.2L4 15.5a1.5 1.5 0 0 1 2.2-2L7 14.3"/>,
  users: <><circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0"/><path d="M16 4.6a3.5 3.5 0 0 1 0 6.8M18 14a6.5 6.5 0 0 1 3.5 6"/></>,
  crown: <path d="M3 18h18M4 16 3 7l5 4 4-6 4 6 5-4-1 9H4Z"/>,
  route: <><circle cx="6" cy="19" r="2.5"/><circle cx="18" cy="5" r="2.5"/><path d="M8.5 19H17a3.5 3.5 0 0 0 0-7H7a3.5 3.5 0 0 1 0-7h8.5"/></>,
  shield: <path d="M12 3 4 6v6c0 4.5 3.4 8.3 8 9 4.6-.7 8-4.5 8-9V6l-8-3Z"/>,
  plug: <path d="M9 3v5M15 3v5M6 8h12v3a6 6 0 0 1-12 0V8ZM12 17v4"/>,
  wallet: <><path d="M4 7h14a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a1 1 0 0 1-1-1V7Z"/><path d="M4 7V6a2 2 0 0 1 2-2h10v3M16 13.5h.01"/></>,
  arrowLeft: <path d="M19 12H5M11 18l-6-6 6-6"/>,
  info: <><circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/></>,
  clock: <><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></>,
  terminal: <><rect x="3" y="4" width="18" height="16" rx="2"/><path d="m7 9 3 3-3 3M13 15h4"/></>,
  expand: <path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/>,
  shrink: <path d="M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7"/>,
  columns: <><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M12 4v16"/></>,
  panel: <><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/></>,
  gauge: <><path d="M3.5 16.5a8.5 8.5 0 1 1 17 0"/><path d="m12 16.5 4-5.5"/><circle cx="12" cy="16.5" r="1" fill="currentColor"/></>,
  copy: <><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h9"/></>,
  retry: <><path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/></>,
  search: <><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></>,
  more: <path d="M5 12h.01M12 12h.01M19 12h.01" strokeWidth="3"/>,
  edit: <path d="M4 20h4L19 9l-4-4L4 16v4ZM13.5 6.5l4 4"/>,
  file: <><path d="M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8l-5-5Z"/><path d="M14 3v5h5"/></>,
  download: <><path d="M12 4v11"/><path d="m7 10 5 5 5-5"/><path d="M5 20h14"/></>,
  eye: <><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></>,
  bell: <><path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M10.3 21a2 2 0 0 0 3.4 0"/></>,
  bellOff: <><path d="M10.3 21a2 2 0 0 0 3.4 0"/><path d="M8.7 3A6 6 0 0 1 18 8c0 2.9.7 4.9 1.3 6"/><path d="M6.3 6.3A6 6 0 0 0 6 8c0 7-3 9-3 9h14"/><path d="M2 2l20 20"/></>,
  globe: <><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/></>
} satisfies Record<string, ReactNode>

export type IconName = keyof typeof PATHS

export function Icon({ name, size = 16, className }: { name: IconName; size?: number; className?: string }) {
  return <svg className={'icon' + (className ? ' ' + className : '')} width={size} height={size} viewBox="0 0 24 24" fill="none"
    stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{PATHS[name]}</svg>
}

/** Orbital sphere brand mark matching Baton's window icon. */
export function BrandMark({ size = 20 }: { size?: number }) {
  return <svg className="icon brand-glyph" width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
    <ellipse cx="12" cy="12" rx="8.8" ry="3.6" stroke="currentColor" strokeWidth="1.45"/>
    <ellipse cx="12" cy="12" rx="8.8" ry="3.6" stroke="currentColor" strokeWidth="1.45" transform="rotate(60 12 12)"/>
    <ellipse cx="12" cy="12" rx="8.8" ry="3.6" stroke="currentColor" strokeWidth="1.45" transform="rotate(120 12 12)"/>
    <circle cx="12" cy="12" r="1.8" fill="currentColor"/>
    <circle cx="3.2" cy="12" r="1.25" fill="currentColor"/>
    <circle cx="16.4" cy="19.62" r="1.25" fill="currentColor"/>
    <circle cx="16.4" cy="4.38" r="1.25" fill="currentColor"/>
  </svg>
}

export const MODE_META: Record<JobMode, { icon: IconName; label: string; hint: string }> = {
  auto: { icon: 'sparkles', get label() { return msg('派单') }, get hint() { return msg('队长按派单手册分配任务，检查改动后由你决定是否合并。') } },
  manual: { icon: 'chat', get label() { return msg('聊天') }, get hint() { return msg('选一个模型直接聊天，可以追问、发送附件，或让它查阅项目。') } },
  consensus: { icon: 'users', get label() { return msg('讨论') }, get hint() { return msg('2–3 个模型各自读代码独立作答，再由主导模型汇总结论。不改代码。') } }
}

export function ModeIcon({ mode, size = 14 }: { mode: JobMode; size?: number }) {
  return <span className={'mode-icon ' + mode} title={MODE_META[mode].label}><Icon name={MODE_META[mode].icon} size={size}/></span>
}

/** Provider-coloured avatar for a model connection: Anthropic orange, OpenAI green, others a stable hue from the name. */
export function AgentAvatar({ agent, models, snapshot, connection, size = 18 }: {
  agent: AgentId; models?: Models | null; snapshot?: ConnectionSnapshot; connection?: Pick<ModelConnection, 'name' | 'provider'>; size?: number
}) {
  const provider = (connection?.provider ?? snapshot?.[agent]?.provider ?? models?.[agent]?.[0]?.provider ?? agent).toLowerCase()
  const name = connection?.name ?? snapshot?.[agent]?.name ?? models?.[agent]?.[0]?.connectionName ?? agent
  const kind = /anthropic|claude/.test(provider) ? 'anthropic' : /openai|codex|gpt/.test(provider) ? 'openai' : /google|gemini|antigravity/.test(provider) ? 'google' : 'other'
  let hue = 0
  for (const ch of name) hue = (hue * 31 + ch.charCodeAt(0)) % 360
  return <span className={'agent-avatar ' + kind} title={name} aria-hidden="true"
    style={{ width: size, height: size, fontSize: size * 0.55, ...(kind === 'other' ? { background: `hsl(${hue} 45% 46%)` } : {}) }}>
    {kind === 'anthropic' ? <svg viewBox="0 0 24 24" width={size * 0.66} height={size * 0.66} fill="currentColor">
      <path d="M12 2.5L13.22 9.04L18.72 5.28L14.96 10.78L21.5 12L14.96 13.22L18.72 18.72L13.22 14.96L12 21.5L10.78 14.96L5.28 18.72L9.04 13.22L2.5 12L9.04 10.78L5.28 5.28L10.78 9.04Z"/>
    </svg> : kind === 'openai' ? <svg viewBox="0 0 24 24" width={size * 0.62} height={size * 0.62} fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round">
      <path d="m6 8 4 4-4 4M13 16h5"/>
    </svg> : kind === 'google' ? <svg viewBox="0 0 24 24" width={size * 0.68} height={size * 0.68} fill="currentColor">
      <path d="M12 2.5C12.9 8.1 15.9 11.1 21.5 12C15.9 12.9 12.9 15.9 12 21.5C11.1 15.9 8.1 12.9 2.5 12C8.1 11.1 11.1 8.1 12 2.5Z"/>
    </svg> : name.trim().charAt(0).toUpperCase()}
  </span>
}
