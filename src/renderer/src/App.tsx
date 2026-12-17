import { useLocale } from './LocaleProvider'
import { msg } from '../../shared/locale'
import { useEffect, useMemo, useState } from 'react'
import type { JobInfo, ThemeSource } from '../../shared/types'
import ConversationPane from './ConversationPane'
import ConversationList from './ConversationList'
import './conversation.css'
import './about-update.css'
import SettingsDialog from './SettingsDialog'
import Composer from './Composer'
import Kbd from './ui/Kbd'
import StatsView from './StatsView'
import AvailabilityBar, { AvailabilityProvider } from './AvailabilityBar'
import { BrandMark, Icon, type IconName } from './icons'
import { useJobs } from './hooks/useJobs'
import { useApprovals } from './hooks/useApprovals'
import { useConfiguration } from './hooks/useConfiguration'
import { PALETTE_LABEL, useNavigation } from './hooks/useNavigation'
import { useProject } from './hooks/useProject'
import { useDismissedNeeds } from './hooks/useDismissedNeeds'
import { useUpdateCheck } from './hooks/useUpdateCheck'
import ProjectSwitcher from './ProjectSwitcher'
import { folderKey, projectName } from './projects'
import { needReason } from './historyGroups'
import CommandPalette from './CommandPalette'
import { paletteCommands } from './paletteCommands'

const THEME_META: Record<ThemeSource, { icon: IconName; label: string }> = {
  system: { icon: 'monitor', get label() { return msg('跟随系统') } }, light: { icon: 'sun', get label() { return msg('浅色') } }, dark: { icon: 'moon', get label() { return msg('深色') } }
}

export default function App() {
  useLocale()
  const project = useProject()
  const [budgetAgent, setBudgetAgent] = useState<string>()
  const { repo, selectRepo } = project
  const { selected, location, workbenchTab, changeWorkbenchTab, view, setView, settingsSection,
    theme, cycleTheme, palette, cyclePalette, choosePalette, collapsed, toggleSidebar, openTurn, newChat, clearSelection, openSettings, closeSettings,
    switcherOpen, setSwitcherOpen, paletteOpen, setPaletteOpen } = useNavigation(selectRepo)
  function openBudget(agent: string) {
    setBudgetAgent(agent)
    openSettings('budget')
  }
  const { jobs, conversations, archivedConversations, selectedArchived, current, currentChat, selectedGroup, working, addStarted, loading, error:historyError, retry } =
    useJobs(view === 'chat' ? selected : null)
  // Clear a hidden selection (including one restored from localStorage) without changing the current page.
  const selectionInArchive = selectedArchived || (!!selected && view !== 'chat' &&
    archivedConversations.some(turns => turns.some(turn => turn.id === selected)))
  useEffect(() => { if (selectionInArchive) clearSelection() }, [selectionInArchive, clearSelection])
  const approvals = useApprovals()
  const dismissedNeeds = useDismissedNeeds(conversations)
  const updateCheck = useUpdateCheck()
  const availableRelease = updateCheck.state?.updateAvailable ? updateCheck.state.latest : undefined
  const { models, connections, strategies, settings, savingSettings, saveSettings, strategiesChanged, connectionsChanged } = useConfiguration()
  // Choosing a project opens the quick list first; the system folder dialog is one option inside it.
  const openSwitcher = () => setSwitcherOpen(true)
  function jobStarted(job: JobInfo) { addStarted(job); openTurn(job, 'end') }
  function openConversation(turns: Pick<JobInfo, 'id' | 'repoPath'>[]) {
    if (workbenchTab && !turns.some(turn => turn.id === selected)) changeWorkbenchTab(null)
    openTurn(turns[turns.length - 1], 'end')
  }
  const repoName = repo ? projectName(repo) : ''
  const selectedRepo = switcherOpen ? jobs.find(j => j.id === selected && !j.deletedAt)?.repoPath : undefined
  // Conversations waiting on the user, for the collapsed rail; the open sidebar lists them first.
  const referenceConversations = useMemo(() => [...conversations, ...archivedConversations], [conversations, archivedConversations])
  const needsYou = conversations.filter(turns => !turns[0].deletedAt && needReason(turns, approvals, dismissedNeeds.dismissed)).length
  const repoRunning = repo ? jobs.filter(j => !j.deletedAt && folderKey(j.repoPath) === folderKey(repo) &&
    ['queued', 'planning', 'running'].includes(j.status)).length : 0

  const latest = view === 'chat' && current ? currentChat?.at(-1) : undefined
  const home = view === 'chat' && !loading && !latest
  const commands = paletteCommands({ view, home, latest, workbenchTab, collapsed, theme: THEME_META[theme], newChat,
    showStats: () => setView('stats'), openSettings: () => openSettings(), openSwitcher, toggleSidebar: () => toggleSidebar(), cycleTheme,
    palette: PALETTE_LABEL[palette], cyclePalette,
    changeWorkbenchTab, busy: !!currentChat?.some(turn => ['queued', 'planning', 'running'].includes(turn.status)) })
  return (
    <AvailabilityProvider connections={connections} editBudget={openBudget}><div className="app">
      {/* Settings brings its own navigation in place of the sidebar, so the page keeps its full width. */}
      {view !== 'settings' && collapsed && <aside className="sidebar-rail" aria-label={msg("侧边栏（已收起）")}>
        <button className="rail-btn" onClick={() => toggleSidebar(false)} title={msg("展开侧边栏（Ctrl+B）")} aria-label={msg("展开侧边栏")}><Icon name="panel"/></button>
        <button className="rail-btn primary new-chat" onClick={newChat} title={msg("新对话（Ctrl+N）")} aria-label={msg("新对话")}><Icon name="plus"/></button>
        <button className={'rail-btn' + (view === 'stats' ? ' active' : '')} onClick={() => setView('stats')} title={msg("使用统计")} aria-label={msg("使用统计")}><Icon name="chart"/></button>
        <button className="rail-btn" onClick={() => setPaletteOpen(true)} title={msg("搜索对话和命令（Ctrl+K）")} aria-label={msg("搜索对话和命令")}><Icon name="search"/></button>
        <button className="rail-btn" onClick={openSwitcher} title={(repoName ? msg('当前项目：') + repoName + msg("。") : '') + msg('切换项目（Ctrl+O）')} aria-label={msg("切换项目")}><Icon name="folder"/></button>
        {working > 0 && <span className="rail-running" title={working + msg(' 个对话正在运行')}>{working}</span>}
        {needsYou > 0 && <button className="rail-needs" onClick={() => toggleSidebar(false)} title={needsYou + msg(' 个对话需要你处理，展开侧栏查看')}
          aria-label={needsYou + msg(' 个对话需要你处理')}>{needsYou}</button>}
        <div className="spacer"/>
        <AvailabilityBar editBudget={openBudget} onExpand={() => toggleSidebar(false)}/>
        <button
          className={'rail-btn' + (availableRelease ? ' has-update' : '')}
          onClick={() => openSettings(availableRelease ? 'about' : undefined)}
          title={availableRelease ? msg("发现新版本 v{0} · 打开关于与更新（Ctrl+,）", availableRelease.version) : msg('设置（Ctrl+,）')}
          aria-label={availableRelease ? msg("设置（发现新版本 v{0}）", availableRelease.version) : msg('设置')}
        >
          <Icon name="settings"/>
          {availableRelease && <span className="update-dot" aria-hidden="true"/>}
        </button>
        <button className="rail-btn" onClick={cycleTheme} title={msg('主题：') + THEME_META[theme].label + msg('（点击切换）')} aria-label={msg("切换主题")}><Icon name={THEME_META[theme].icon}/></button>
      </aside>}
      {view !== 'settings' && !collapsed && <aside className="sidebar">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true"><BrandMark/></span> Baton
          <button className="icon-btn collapse-btn" onClick={() => toggleSidebar(true)} title={msg("收起侧边栏（Ctrl+B）")} aria-label={msg("收起侧边栏")}><Icon name="panel"/></button>
        </div>
        <button className="nav-item primary new-chat action-nav" onClick={newChat} title={msg("新对话（Ctrl+N）")} aria-keyshortcuts="Control+N">
          <Icon name="edit"/> {msg("新对话")}<Kbd className="nav-kbd" keys="Ctrl+N"/>
        </button>
        <button type="button" className="nav-item action-nav" onClick={() => setPaletteOpen(true)}
          aria-haspopup="dialog" aria-label={msg("搜索对话和命令")} title={msg("搜索对话和命令（Ctrl+K）")} aria-keyshortcuts="Control+K">
          <Icon name="search"/> {msg("搜索与命令")}<Kbd className="nav-kbd" keys="Ctrl+K"/>
        </button>
        <div className="project-line">
          <button className="project-line-main" onClick={openSwitcher} aria-haspopup="dialog"
            title={(repo ? msg('当前项目：') + repo + '\n' : '') + msg('切换项目、打开其他文件夹或新建项目（Ctrl+O）')}>
            <Icon name="folder" size={15}/>
            <span className={'project-line-name' + (repo ? '' : ' empty-name')}>{repoName || msg('选择项目')}</span>
            {working > 0 && <span className="badge status running" title={repoRunning < working ? msg('其中 ') + repoRunning + msg(' 个在当前项目') : undefined}>
              {working} {msg("个进行中")}</span>}
            <Icon name="chevron" size={13} className="project-line-switch"/>
          </button>
        </div>

        <div className="history-nav">
          <ConversationList conversations={conversations} current={selectedGroup} repo={repo} approvals={approvals}
            dismissedNeeds={dismissedNeeds.dismissed} onDismissNeed={dismissedNeeds.dismiss} onRestoreNeed={dismissedNeeds.restore}
            onOpen={openConversation}
            onDeleted={turns => { if (selectedGroup === turns) newChat() }}/>
        </div>

        <div className="sidebar-foot">
          <AvailabilityBar editBudget={openBudget} manage={() => openSettings('connections')}/>
          <div className="sidebar-foot-row">
            <button
              className={'nav-item' + (availableRelease ? ' has-update' : '')}
              onClick={() => openSettings(availableRelease ? 'about' : undefined)}
              title={availableRelease ? msg("发现新版本 v{0} · 打开关于与更新（Ctrl+,）", availableRelease.version) : msg('设置（Ctrl+,）')}
            >
              <Icon name="settings"/> {msg("设置")}{availableRelease && <span className="update-dot" aria-label={msg("发现新版本 v{0}", availableRelease.version)}/>}
            </button>
            <button className={'nav-item stats-nav' + (view === 'stats' ? ' active' : '')} aria-current={view === 'stats' ? 'page' : undefined}
              onClick={() => setView('stats')} title={msg("使用统计：用量、费用和派单效果")}>
              <Icon name="chart"/> {msg("统计")}</button>
            <button className="icon-btn" onClick={cycleTheme} title={msg('主题：') + THEME_META[theme].label + msg('（点击切换）')} aria-label={msg("切换主题")}>
              <Icon name={THEME_META[theme].icon}/>
            </button>
          </div>
        </div>
      </aside>}
      <main className="main">
        {view === 'chat' && historyError && <div role="alert">{msg("读取对话失败：")}{historyError} <button onClick={retry}>{msg("重试")}</button></div>}
        {view === 'settings' && settings ? (
          <SettingsDialog
            key={settingsSection ?? 'default'}
            settings={settings}
            strategies={strategies}
            models={models}
            repo={repo}
            connections={connections}
            jobs={jobs}
            archivedConversations={archivedConversations}
            savingSettings={savingSettings}
            onConnections={connectionsChanged}
            onSave={saveSettings}
            onStrategies={strategiesChanged}
            initialSection={settingsSection}
            budgetAgent={budgetAgent}
            palette={palette}
            onPalette={choosePalette}
            updateCheck={updateCheck}
            onClose={closeSettings}
          />
        ) : view === 'stats' ? <StatsView jobs={jobs} models={models} repo={repo}/>
        : loading ? (!historyError && <div role="status">{msg("正在读取对话…")}</div>)
        : currentChat && current ? (
          <ConversationPane settings={settings ?? undefined} templates={settings?.promptTemplates} key={current.conversationId ?? current.id} turns={currentChat} location={location} approvals={approvals} connections={connections}
            conversations={referenceConversations} defaultRepoContext={settings?.repos?.[currentChat[0].repoPath]?.defaultRepoContext}
            workbenchTab={workbenchTab} onWorkbenchTab={changeWorkbenchTab}
            models={models} strategies={strategies} onSent={jobStarted} onJump={job => openTurn(job, 'question')}
            onModelSettings={() => openSettings('models')}
            onProjectSettings={repo && folderKey(repo) === folderKey(currentChat[0].repoPath) ? () => openSettings('project') : undefined}/>
        ) : (
          <Composer
            savingSettings={savingSettings}
            onConnections={connectionsChanged}
            repo={repo}
            models={models}
            connections={connections}
            strategies={strategies}
            settings={settings}
            onPickRepo={openSwitcher}
            onCreatedProject={selectRepo}
            onStarted={jobStarted}
            onOpenSettings={openSettings}
            conversations={referenceConversations}
          />
        )}
      </main>
      {paletteOpen && <CommandPalette commands={commands} conversations={conversations}
        onOpen={openConversation} onClose={() => setPaletteOpen(false)}/>}
      {switcherOpen && <ProjectSwitcher repo={repo} jobs={jobs} store={project.projects} onClose={() => setSwitcherOpen(false)}
        onSelect={path => { setSwitcherOpen(false); project.switchRepo(path, selectedRepo, newChat) }}
        onBrowse={() => { setSwitcherOpen(false); void project.pickRepo(selectedRepo, newChat) }}
        onCreated={path => { setSwitcherOpen(false); selectRepo(path); newChat() }}
        onPin={project.pinProject} onForget={project.forgetProject}/>}
    </div></AvailabilityProvider>
  )
}
