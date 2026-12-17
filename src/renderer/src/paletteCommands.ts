import { msg } from '../../shared/locale'
import type { JobInfo, JobMode } from '../../shared/types'
import { PERMISSION_MODES } from '../../shared/permissionMode'
import { MODE_META, type IconName } from './icons'
import { panelTabs, type WorkbenchTab } from './Workbench'
import { PANEL_KEYS } from './hooks/useNavigation'
import { sendComposerCommand } from './composerCommands'
import type { PaletteCommand } from './CommandPalette'

export interface PaletteContext {
  view: 'chat' | 'stats' | 'settings'
  /** True while the new-conversation box is on screen. */
  home: boolean
  /** The newest turn of the open conversation, if one is open. */
  latest?: JobInfo
  /** A turn of the open conversation runs or waits; its way of working can change only after that. */
  busy?: boolean
  workbenchTab: WorkbenchTab | null
  collapsed: boolean
  theme: { label: string; icon: IconName }
  newChat: () => void
  showStats: () => void
  openSettings: () => void
  openSwitcher: () => void
  toggleSidebar: () => void
  cycleTheme: () => void
  /** The colour palette's name, and the step to the next one. */
  palette?: string
  cyclePalette?: () => void
  changeWorkbenchTab: (tab: WorkbenchTab | null) => void
}

/**
 * What the command palette offers on the current screen. The new-conversation box takes a mode and a permission;
 * an open conversation takes a mode while nothing runs, a permission (a discussion is always read-only) and the
 * pages of its panel.
 */
export function paletteCommands(c: PaletteContext): PaletteCommand[] {
  const chat = c.view === 'chat' ? c.latest : undefined
  return [
    { id: 'new', label: msg('新对话'), keys: 'Ctrl+N', icon: 'plus', keywords: msg('新建 new chat'), run: c.newChat },
    ...((c.view === 'chat' && c.home) || (chat && !c.busy) ? (Object.keys(MODE_META) as JobMode[]).map(mode => ({ id: 'mode-' + mode,
      label: msg('工作方式：') + MODE_META[mode].label, icon: MODE_META[mode].icon, keywords: msg('模式 mode ') + MODE_META[mode].hint,
      run: () => sendComposerCommand({ mode }) })) : []),
    ...((c.view === 'chat' && c.home) || (chat && chat.mode !== 'consensus') ? PERMISSION_MODES.map(item => ({ id: 'permission-' + item.value,
      label: msg('权限：') + item.label, icon: 'shield' as const, keywords: msg('权限 permission ') + item.description,
      run: () => sendComposerCommand({ permission: item.value }) })) : []),
    ...(chat ? panelTabs(chat).map(tab => {
      const idx = PANEL_KEYS.indexOf(tab.id)
      return {
        id: 'panel-' + tab.id,
        label: msg('打开') + tab.name,
        icon: tab.icon,
        ...(idx >= 0 ? { keys: 'Alt+' + (idx + 1) } : {}),
        keywords: tab.id === 'btw' ? msg('工作台 面板 侧问 btw panel') : msg('工作台 面板 panel'),
        run: () => c.changeWorkbenchTab(tab.id)
      }
    }) : []),
    ...(chat && c.workbenchTab ? [{ id: 'panel-close', label: msg('收起工作台'), icon: 'close' as const, keywords: msg('工作台 面板 panel'),
      run: () => c.changeWorkbenchTab(null) }] : []),
    { id: 'stats', label: msg('使用统计'), icon: 'chart', keywords: msg('统计 用量 费用 stats'), run: c.showStats },
    { id: 'settings', label: msg('设置'), keys: 'Ctrl+,', icon: 'settings', keywords: msg('设置 settings 连接 派单规则'), run: c.openSettings },
    { id: 'project', label: msg('切换项目'), keys: 'Ctrl+O', icon: 'folder', keywords: msg('项目 project 文件夹 新建项目'), run: c.openSwitcher },
    { id: 'sidebar', label: c.collapsed ? msg('展开侧边栏') : msg('收起侧边栏'), keys: 'Ctrl+B', icon: 'panel', keywords: msg('侧栏 sidebar'), run: c.toggleSidebar },
    { id: 'theme', label: msg('切换主题（当前：') + c.theme.label + msg("）"), icon: c.theme.icon, keywords: msg('主题 深色 浅色 theme'), run: c.cycleTheme },
    ...(c.cyclePalette ? [{ id: 'palette', label: msg('切换配色（当前：') + c.palette + msg("）"), icon: 'sparkles' as const,
      keywords: msg('配色 风格 颜色 灰蓝 靛紫 暖 palette color'), run: c.cyclePalette }] : [])
  ]
}
