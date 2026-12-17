// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { BatonApi, Settings, UpdateCheckState } from '../../shared/types'
import AboutUpdatePanel from './AboutUpdatePanel'
import SettingsDialog from './SettingsDialog'
import { LocaleProvider, restoreLocale } from './LocaleProvider'
import Workbench from './Workbench'
import type { JobInfo } from '../../shared/types'
import App from './App'

const defaults: Settings = { activeStrategyId: 'balanced', maxParallel: 3, repos: {} }
const LATEST = {
  version: '0.6.0',
  tag: 'v0.6.0',
  releaseUrl: 'https://github.com/8ATREX8/Baton/releases/tag/v0.6.0',
  publishedAt: '2026-12-10T08:30:00Z'
}

function makeState(patch: Partial<UpdateCheckState> = {}): UpdateCheckState {
  return {
    currentVersion: '0.5.0',
    repoSlug: '8ATREX8/Baton',
    enabled: true,
    envDisabled: false,
    status: 'up-to-date',
    checkedAt: Date.parse('2026-12-10T09:00:00Z'),
    updateAvailable: false,
    ...patch
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

let root: Root
let host: HTMLElement

beforeEach(() => {
  localStorage.clear()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('confirm', vi.fn(() => true))
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})

afterEach(async () => {
  await act(async () => { root.unmount() })
  host.remove()
  vi.unstubAllGlobals()
})

function stubUpdateApi(initial: UpdateCheckState) {
  let current = initial
  const listeners = new Set<(state: UpdateCheckState) => void>()
  const emit = (next: UpdateCheckState) => {
    current = next
    for (const cb of listeners) cb(next)
  }
  const api = {
    getUpdateState: vi.fn(async () => current),
    checkForUpdates: vi.fn(async () => current),
    setUpdateCheckEnabled: vi.fn(async (enabled: boolean) => {
      const next: UpdateCheckState = {
        ...current,
        enabled,
        status: enabled ? (current.latest ? 'update-available' : 'up-to-date') : 'disabled',
        updateAvailable: enabled && !!current.latest && current.dismissedVersion !== current.latest.version
      }
      emit(next)
      return next
    }),
    dismissUpdateVersion: vi.fn(async (version: string | null) => {
      const dismissed = !!version && !!current.latest && current.latest.version === version
      const next: UpdateCheckState = {
        ...current,
        dismissedVersion: version ?? undefined,
        status: dismissed ? 'dismissed' : current.latest ? 'update-available' : 'up-to-date',
        updateAvailable: !dismissed && !!current.latest && current.enabled && !current.envDisabled
      }
      emit(next)
      return next
    }),
    openUpdateRelease: vi.fn(async () => {}),
    onUpdateState: vi.fn((cb: (state: UpdateCheckState) => void) => {
      listeners.add(cb)
      return () => { listeners.delete(cb) }
    })
  }
  vi.stubGlobal('baton', api)
  return { api, emit }
}

function stubAppBaseApi(extra: Partial<BatonApi> = {}) {
  const api: Partial<BatonApi> = {
    setTheme: vi.fn(async () => {}),
    listJobs: vi.fn(async () => []),
    onJobUpdate: vi.fn(() => () => {}),
    listApprovals: vi.fn(async () => []),
    onApprovals: vi.fn(() => () => {}),
    listModels: vi.fn(async () => ({})),
    listConnections: vi.fn(async () => []),
    listStrategies: vi.fn(async () => []),
    getSettings: vi.fn(async () => defaults),
    saveSettings: vi.fn(async (s: Settings) => s),
    getAvailability: vi.fn(async () => []),
    onAvailability: vi.fn(() => () => {}),
    checkFolder: vi.fn(async () => ({ exists: false, git: false })),
    ...extra
  }
  vi.stubGlobal('baton', api)
  return api
}

const findButton = (text: string) =>
  [...host.querySelectorAll<HTMLButtonElement>('button')].find(el => el.textContent?.includes(text))

const click = (el: HTMLElement) => act(async () => { el.click() })

it('renders version, repo, timestamp, toggles auto-check and blocks manual checks when disabled', async () => {
  const { api } = stubUpdateApi(makeState())
  await act(async () => { root.render(<AboutUpdatePanel/>) })

  expect(host.textContent).toContain('v0.5.0')
  expect(host.textContent).toContain('8ATREX8/Baton')
  expect(host.textContent).toContain('已是最新')
  expect(host.textContent).not.toContain('尚未检查')

  const checkbox = host.querySelector<HTMLInputElement>('input[type=checkbox]')!
  expect(checkbox.checked).toBe(true)
  expect(checkbox.disabled).toBe(false)

  await click(checkbox)
  expect(api.setUpdateCheckEnabled).toHaveBeenCalledExactlyOnceWith(false)
  expect(host.textContent).toContain('已禁用')
  expect(host.textContent).toContain('不会发起任何外网请求')
  const checkBtn = findButton('检查更新')!
  expect(checkBtn.disabled).toBe(true)

  await click(checkBtn)
  expect(api.checkForUpdates).not.toHaveBeenCalled()
})

it('locks toggle and check button when disabled via BATON_DISABLE_UPDATE_CHECK=1', async () => {
  const { api } = stubUpdateApi(makeState({
    enabled: true,
    envDisabled: true,
    status: 'disabled',
    checkedAt: undefined
  }))
  await act(async () => { root.render(<AboutUpdatePanel/>) })

  const checkbox = host.querySelector<HTMLInputElement>('input[type=checkbox]')!
  const checkBtn = findButton('检查更新')!
  expect(checkbox.disabled).toBe(true)
  expect(checkbox.checked).toBe(false)
  expect(checkBtn.disabled).toBe(true)
  expect(host.textContent).toContain('BATON_DISABLE_UPDATE_CHECK=1')
  expect(host.textContent).toContain('不会发起任何外网请求')
  expect(host.textContent).toContain('尚未检查')

  await click(checkbox)
  await click(checkBtn)
  expect(api.setUpdateCheckEnabled).not.toHaveBeenCalled()
  expect(api.checkForUpdates).not.toHaveBeenCalled()
})

it('prevents re-entry during manual check and degrades check failures inline without modals', async () => {
  const pending = deferred<UpdateCheckState>()
  const { api, emit } = stubUpdateApi(makeState({ status: 'idle', checkedAt: undefined }))
  api.checkForUpdates.mockImplementationOnce(() => {
    emit(makeState({ status: 'checking', checkedAt: undefined }))
    return pending.promise
  })

  await act(async () => { root.render(<AboutUpdatePanel/>) })
  expect(host.textContent).toContain('未检查')

  const checkBtn = findButton('检查更新')!
  await act(async () => { checkBtn.click() })
  expect(api.checkForUpdates).toHaveBeenCalledTimes(1)

  const checkingBtn = findButton('检查中')!
  expect(checkingBtn.disabled).toBe(true)
  await act(async () => { checkingBtn.click() })
  expect(api.checkForUpdates).toHaveBeenCalledTimes(1)

  await act(async () => {
    const failed = makeState({ status: 'error', error: 'GitHub release check timed out' })
    emit(failed)
    pending.resolve(failed)
  })
  expect(host.textContent).toContain('检查失败')
  expect(host.querySelector('[role=alert]')?.textContent).toContain('GitHub release check timed out')
  expect(host.querySelector('.modal')).toBeNull()

  api.checkForUpdates.mockRejectedValueOnce(new Error('IPC unavailable'))
  await click(findButton('检查更新')!)
  expect(host.querySelector('[role=alert]')?.textContent).toContain('IPC unavailable')
})

it('shows release card with safe open button, dismisses version and restores via undo', async () => {
  const { api } = stubUpdateApi(makeState({
    status: 'update-available',
    latest: LATEST,
    updateAvailable: true
  }))
  await act(async () => { root.render(<AboutUpdatePanel/>) })

  expect(host.textContent).toContain('发现新版本')
  expect(host.textContent).toContain('v0.6.0')
  expect(host.textContent).toContain('发布于')
  expect(host.querySelector('a[target="_blank"]')).toBeNull()

  await click(findButton('前往 Release 页面')!)
  expect(api.openUpdateRelease).toHaveBeenCalledExactlyOnceWith(LATEST.releaseUrl)

  await click(findButton('忽略此版本')!)
  expect(api.dismissUpdateVersion).toHaveBeenCalledExactlyOnceWith('0.6.0')
  expect(host.textContent).toContain('已忽略版本 v0.6.0')
  expect(findButton('前往 Release 页面')).toBeUndefined()

  await click(findButton('取消忽略')!)
  expect(api.dismissUpdateVersion).toHaveBeenLastCalledWith(null)
  expect(findButton('前往 Release 页面')).toBeDefined()
})

it('integrates 关于与更新 in SettingsDialog without showing bottom save bar unless another section is dirty', async () => {
  stubUpdateApi(makeState({
    status: 'update-available',
    latest: LATEST,
    updateAvailable: true
  }))
  await act(async () => {
    root.render(
      <SettingsDialog
        settings={defaults}
        strategies={[]}
        models={null}
        connections={[]}
        jobs={[]}
        repo=""
        onSave={async () => {}}
        onConnections={async () => {}}
        onStrategies={() => {}}
        onClose={() => {}}
      />
    )
  })

  expect(host.querySelector('.settings-nav')?.textContent).toContain('通用')
  const aboutNav = [...host.querySelectorAll<HTMLButtonElement>('.settings-nav button')]
    .find(el => el.textContent?.includes('关于与更新'))!
  expect(aboutNav).toBeDefined()

  await click(aboutNav)
  expect(host.querySelector('.settings-head h1')?.textContent).toBe('关于与更新')
  expect(host.querySelector('.settings-foot')).toBeNull()
  expect(host.textContent).toContain('v0.5.0')

  // Dirty another section -> bottom save bar follows when switching back to about.
  const reviewNav = [...host.querySelectorAll<HTMLButtonElement>('.settings-nav button')]
    .find(el => el.textContent?.includes('验收方式'))!
  await click(reviewNav)
  const parallelInput = host.querySelector<HTMLInputElement>('input[type=number]')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(parallelInput, '5')
    parallelInput.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await click(aboutNav)
  expect(host.querySelector('.settings-foot.dirty')).not.toBeNull()
})

it('renders SettingsDialog and App safely when window.baton omits update APIs', async () => {
  stubAppBaseApi()
  await act(async () => {
    root.render(
      <SettingsDialog
        settings={defaults}
        strategies={[]}
        models={null}
        connections={[]}
        jobs={[]}
        repo=""
        initialSection="about"
        onSave={async () => {}}
        onConnections={async () => {}}
        onStrategies={() => {}}
        onClose={() => {}}
      />
    )
  })
  expect(host.textContent).toContain('当前环境未启用更新检查服务')

  await act(async () => { root.render(<App/>) })
  expect(host.querySelector('.update-dot')).toBeNull()
})

it('shows restrained sidebar update dot in expanded and collapsed states and opens 关于与更新 without modals', async () => {
  const availableState = makeState({
    status: 'update-available',
    latest: LATEST,
    updateAvailable: true
  })
  stubAppBaseApi({
    getUpdateState: vi.fn(async () => availableState),
    checkForUpdates: vi.fn(async () => availableState),
    setUpdateCheckEnabled: vi.fn(async () => availableState),
    dismissUpdateVersion: vi.fn(async () => availableState),
    openUpdateRelease: vi.fn(async () => {}),
    onUpdateState: vi.fn(() => () => {})
  })

  await act(async () => { root.render(<App/>) })
  expect(host.querySelector('.modal')).toBeNull()
  expect(host.querySelector('.sidebar .sidebar-foot-row .nav-item.has-update .update-dot')).not.toBeNull()

  // Collapse sidebar -> rail settings button also shows restrained dot.
  await click(host.querySelector<HTMLButtonElement>('button[aria-label="收起侧边栏"]')!)
  const railSettings = host.querySelector<HTMLButtonElement>('.sidebar-rail .rail-btn.has-update')!
  expect(railSettings).not.toBeNull()
  expect(railSettings.querySelector('.update-dot')).not.toBeNull()

  // Clicking opens Settings directly on 关于与更新 with nav indicator dot and no bottom save bar.
  await click(railSettings)
  expect(host.querySelector('.settings-head h1')?.textContent).toBe('关于与更新')
  expect(host.querySelector('.settings-nav .nav-item .update-dot')).not.toBeNull()
  expect(host.querySelector('.settings-foot')).toBeNull()
})

it('keeps fresher onUpdateState push over stale initial read, unsubscribes on unmount, and surfaces openRelease errors inline', async () => {
  const initialRead = deferred<UpdateCheckState>()
  const off = vi.fn()
  let push!: (next: UpdateCheckState) => void
  const api = {
    getUpdateState: vi.fn(() => initialRead.promise),
    checkForUpdates: vi.fn(async () => makeState()),
    setUpdateCheckEnabled: vi.fn(async () => makeState()),
    dismissUpdateVersion: vi.fn(async () => makeState()),
    openUpdateRelease: vi.fn(async () => { throw new Error('No verified update release URL') }),
    onUpdateState: vi.fn((cb: (next: UpdateCheckState) => void) => {
      push = cb
      return off
    })
  }
  vi.stubGlobal('baton', api)

  await act(async () => { root.render(<AboutUpdatePanel/>) })
  expect(host.textContent).toContain('正在读取版本与更新状态')

  // Push newer update-available state before initial getUpdateState resolves.
  await act(async () => {
    push(makeState({ status: 'update-available', latest: LATEST, updateAvailable: true }))
    initialRead.resolve(makeState({ status: 'idle', checkedAt: undefined }))
  })
  expect(host.textContent).toContain('发现新版本')
  expect(host.textContent).toContain('v0.6.0')

  await click(findButton('前往 Release 页面')!)
  expect(host.querySelector('[role=alert]')?.textContent).toContain('No verified update release URL')
  expect(host.querySelector('.modal')).toBeNull()

  await act(async () => { root.unmount() })
  expect(off).toHaveBeenCalledOnce()
})

it('removes sidebar update dot after dismissing the available version', async () => {
  const { api } = stubUpdateApi(makeState({
    status: 'update-available',
    latest: LATEST,
    updateAvailable: true
  }))
  stubAppBaseApi(api)

  await act(async () => { root.render(<App/>) })
  expect(host.querySelector('.sidebar .sidebar-foot-row .nav-item.has-update .update-dot')).not.toBeNull()

  await click(host.querySelector<HTMLButtonElement>('.sidebar .sidebar-foot-row .nav-item.has-update')!)
  await click(findButton('忽略此版本')!)
  expect(host.querySelector('.settings-nav .nav-item .update-dot')).toBeNull()

  await click(findButton('返回对话')!)
  expect(host.querySelector('.sidebar .update-dot')).toBeNull()
})


it('switches App, settings and an open Workbench together and searches in both languages', async () => {
  const api = stubAppBaseApi({
    getArcAgi2: vi.fn().mockRejectedValue(new Error('Offline')),
    getOctathlon: vi.fn().mockRejectedValue(new Error('Offline'))
  })
  const job: JobInfo = { id: 'round', title: 'Sample', prompt: '', repoPath: 'project', mode: 'auto',
    status: 'merged', createdAt: 1, worktreePath: '', branch: '', baseBranch: 'main', subtasks: [] }
  const showSettings = async (language: string) => {
    await click(host.querySelector<HTMLButtonElement>('button[title^="' + language + '"]')!)
  }
  const search = async (query: string) => {
    const input = host.querySelector<HTMLInputElement>('.settings-search input')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, query)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }
  localStorage.setItem('baton.locale', 'en')
  restoreLocale()
  expect(document.documentElement.lang).toBe('en')
  localStorage.setItem('baton.locale', 'invalid')
  restoreLocale()
  try {
    await act(async () => root.render(<LocaleProvider>
      <App/>
      <Workbench job={job} turns={[job]} models={null} value="project" tab="tasks"
        onJump={vi.fn()} onTab={vi.fn()} onScope={vi.fn()} onInspectTask={vi.fn()} onClose={vi.fn()}/>
    </LocaleProvider>))
    expect(document.documentElement.lang).toBe('zh-CN')
    await showSettings('设置')
    await click(findButton('外观')!)
    await click(findButton('English')!)
    expect(document.documentElement.lang).toBe('en')
    expect(localStorage.getItem('baton.locale')).toBe('en')
    expect(host.querySelector('.settings-head h1')?.textContent).toBe('Appearance')
    expect(host.querySelector('.wb-tabs')?.textContent).toContain('Progress')
    const checkEnglish = () => {
      expect(host.textContent?.replace('简体中文', '')).not.toMatch(/\p{Script=Han}/u)
      for (const el of host.querySelectorAll('[aria-label],[title],[placeholder]')) {
        for (const attr of ['aria-label','title','placeholder'])
          expect(el.getAttribute(attr) ?? '').not.toMatch(/\p{Script=Han}/u)
      }
    }
    checkEnglish()
    for (const query of ['language', '语言', 'English', '外观']) {
      await search(query)
      expect(host.querySelector('.settings-categories')?.textContent).toContain('Appearance')
    }
    await search('')
    const sections = [...host.querySelectorAll<HTMLButtonElement>('.settings-categories button')]
    expect(sections).toHaveLength(14)
    for (const section of sections) {
      await click(section)
      checkEnglish()
    }
    await click(findButton('Back to conversation')!)
    expect(host.textContent).toContain('New conversation')
    checkEnglish()
    await showSettings('Settings')
    await click(findButton('Appearance')!)
    await click(findButton('简体中文')!)
    expect(localStorage.getItem('baton.locale')).toBe('zh-CN')
    expect(document.documentElement.lang).toBe('zh-CN')
    expect(host.querySelector('.wb-tabs')?.textContent).toContain('进度')
    expect(host.querySelector('.settings-head h1')?.textContent).toBe('外观')
    expect(api.saveSettings).not.toHaveBeenCalled()
  } finally {
    localStorage.clear()
    restoreLocale()
  }
})
