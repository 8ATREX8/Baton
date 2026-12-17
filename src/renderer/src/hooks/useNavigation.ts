import { msg } from '../../../shared/locale'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { BatonApi, JobInfo, ThemeSource } from '../../../shared/types'
import type { SettingsSection } from '../SettingsDialog'
import type { WorkbenchTab } from '../Workbench'
import type { TurnLocation } from '../ConversationPane'

type Theme = ThemeSource
/** The right-hand panel's pages in the order Alt+1–4 opens them. */
export const PANEL_KEYS: WorkbenchTab[] = ['changes', 'tasks', 'files', 'records']
const THEME_NEXT: Record<Theme, Theme> = { system: 'light', light: 'dark', dark: 'system' }
function useTheme(api: Pick<BatonApi, 'setTheme'>): [Theme, () => void] {
  const [theme, setTheme] = useState<Theme>(() => {
    const saved = localStorage.getItem('baton.theme')
    return saved === 'light' || saved === 'dark' ? saved : 'system'
  })
  useEffect(() => {
    if (theme === 'system') delete document.documentElement.dataset.theme
    else document.documentElement.dataset.theme = theme
    localStorage.setItem('baton.theme', theme)
    // The main process remembers it too, so the next launch opens on the right background colour.
    void api.setTheme(theme)
  }, [theme, api])
  return [theme, () => setTheme(t => THEME_NEXT[t])]
}

/** Colour palettes, independent of light and dark: styles.css keys them off data-palette on <html>. */
export type Palette = 'aion' | 'classic' | 'warm'
export const PALETTES: Palette[] = ['aion', 'classic', 'warm']
export const PALETTE_LABEL: Record<Palette, string> = { get aion() { return msg('静谧灰蓝') }, get classic() { return msg('经典靛紫') }, get warm() { return msg('暖纸') } }
function readPalette(): Palette {
  try {
    const saved = localStorage.getItem('baton.palette')
    return PALETTES.includes(saved as Palette) ? saved as Palette : 'aion'
  } catch { return 'aion' }
}
function usePalette(): [Palette, () => void, (next: Palette) => void] {
  const [palette, setPalette] = useState<Palette>(readPalette)
  useEffect(() => {
    document.documentElement.dataset.palette = palette
    try { localStorage.setItem('baton.palette', palette) } catch { /* only a convenience */ }
  }, [palette])
  return [palette, () => setPalette(p => PALETTES[(PALETTES.indexOf(p) + 1) % PALETTES.length]),
    next => { if (PALETTES.includes(next)) setPalette(next) }]
}

export function useNavigation(selectRepo: (path: string) => void, api: Pick<BatonApi, 'setTheme'> = window.baton) {
  const [selected, setSelected] = useState<string | null>(() => localStorage.getItem('baton.turn'))
  const [location, setLocation] = useState<TurnLocation | null>(() => selected ? { id: selected, align: 'question' } : null)
  // The panel starts closed: opening a conversation shows the conversation. The last page used is still saved.
  const [workbenchTab, setWorkbenchTab] = useState<WorkbenchTab | null>(null)
  const changeWorkbenchTab = useCallback((tab: WorkbenchTab | null) => {
    setWorkbenchTab(tab)
    localStorage.setItem('baton.workbench', tab ?? 'closed')
  }, [])
  const [view, setView] = useState<'chat' | 'stats' | 'settings'>('chat')
  const [settingsSection, setSettingsSection] = useState<SettingsSection>()
  const [theme, cycleTheme] = useTheme(api)
  const [palette, cyclePalette, choosePalette] = usePalette()
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem('baton.sidebar') === 'collapsed')
  function toggleSidebar(next = !collapsed) {
    setCollapsed(next)
    try { localStorage.setItem('baton.sidebar', next ? 'collapsed' : 'open') } catch { /* only a convenience */ }
  }

  const [switcherOpen, setSwitcherOpen] = useState(false)
  const [paletteOpen, setPaletteOpen] = useState(false)
  // Keyboard shortcuts. Settings handles its own leaving (it may hold unsaved changes), so they pause there.
  const shortcuts = useRef<(e: KeyboardEvent) => void>(() => {})
  shortcuts.current = e => {
    if (e.isComposing || view === 'settings') return
    // Alt+1–4 opens a page of the right-hand panel, or closes the panel when that page is already open.
    if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && view === 'chat') {
      const digit = /^Digit[1-4]$/.test(e.code) ? Number(e.code.slice(5)) : /^[1-4]$/.test(e.key) ? Number(e.key) : 0
      if (!digit) return
      const tab = PANEL_KEYS[digit - 1]
      changeWorkbenchTab(workbenchTab === tab ? null : tab)
      e.preventDefault()
      return
    }
    if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return
    const key = e.key.toLowerCase()
    if (key === 'n') newChat()
    else if (key === 'b') toggleSidebar()
    else if (key === ',') openSettings()
    else if (key === 'k') setPaletteOpen(open => !open)
    else if (key === 'o') setSwitcherOpen(open => !open)
    else return
    e.preventDefault()
  }
  useEffect(() => {
    const listener = (e: KeyboardEvent) => shortcuts.current(e)
    window.addEventListener('keydown', listener)
    return () => window.removeEventListener('keydown', listener)
  }, [])

  useEffect(() => {
    if (selected) localStorage.setItem('baton.turn', selected)
    else localStorage.removeItem('baton.turn')
  }, [selected])

  function openTurn(job: Pick<JobInfo,'id'|'repoPath'>, align: TurnLocation['align']) {
    selectRepo(job.repoPath)
    setView('chat')
    setSelected(job.id)
    setLocation({ id: job.id, align })
  }
  const clearSelection = useCallback(() => {
    setSelected(null)
    setLocation(null)
    setWorkbenchTab(null)
  }, [])
  function newChat() {
    setView('chat')
    clearSelection()
  }
  function openSettings(section?: SettingsSection) {
    setSettingsSection(section)
    setView('settings')
  }
  function closeSettings() { setView('chat'); setSettingsSection(undefined) }
  return { selected, location, workbenchTab, changeWorkbenchTab, view, setView, settingsSection,
    theme, cycleTheme, palette, cyclePalette, choosePalette, collapsed, toggleSidebar, openTurn, newChat, clearSelection, openSettings, closeSettings,
    switcherOpen, setSwitcherOpen, paletteOpen, setPaletteOpen }
}
