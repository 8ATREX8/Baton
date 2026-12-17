import { msg, formatLocale } from '../../shared/locale'
import { useState } from 'react'
import type { UpdateCheckStatus } from '../../shared/types'
import { Icon } from './icons'
import { useUpdateCheck, type UpdateCheckController } from './hooks/useUpdateCheck'
import './about-update.css'

const STATUS_META: Record<UpdateCheckStatus, { label: string; tone: 'neutral' | 'ok' | 'accent' | 'error' }> = {
  idle: { get label() { return msg('未检查') }, tone: 'neutral' },
  checking: { get label() { return msg('检查中') }, tone: 'accent' },
  'up-to-date': { get label() { return msg('已是最新') }, tone: 'ok' },
  'update-available': { get label() { return msg('发现新版本') }, tone: 'accent' },
  dismissed: { get label() { return msg('已忽略此版本') }, tone: 'neutral' },
  disabled: { get label() { return msg('已禁用') }, tone: 'neutral' },
  error: { get label() { return msg('检查失败') }, tone: 'error' }
}

function formatLocalTime(value: number | string | undefined): string | null {
  if (value === undefined) return null
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return null
  return date.toLocaleString(formatLocale())
}

function AboutUpdatePanelView({ updateCheck }: { updateCheck: UpdateCheckController }) {
  const { state, available, busy, error, checkNow, setEnabled, dismissVersion, openRelease } = updateCheck
  const [toggling, setToggling] = useState(false)

  if (!state) {
    return (
      <section className="about-update" aria-label={msg("关于与更新")}>
        <div className="about-update-empty" role="status">
          {available ? msg('正在读取版本与更新状态…') : msg('当前环境未启用更新检查服务。')}
        </div>
        {error && <div className="about-update-error" role="alert">{error}</div>}
      </section>
    )
  }

  const statusMeta = STATUS_META[state.status]
  const checking = state.status === 'checking'
  const checkDisabled = state.envDisabled || !state.enabled || checking || busy
  const checkedAtText = formatLocalTime(state.checkedAt) ?? msg('尚未检查')
  const publishedText = formatLocalTime(state.latest?.publishedAt)

  async function handleToggle(nextEnabled: boolean) {
    if (state?.envDisabled || toggling) return
    setToggling(true)
    try {
      await setEnabled(nextEnabled)
    } finally {
      setToggling(false)
    }
  }

  return (
    <section className="about-update" aria-label={msg("关于与更新")}>
      <div className="about-update-card">
        <div className="about-update-head">
          <div className="about-update-brand">
            <Icon name="info" size={16}/>
            <h3>Baton</h3>
            <span className="about-update-version">v{state.currentVersion}</span>
          </div>
          <span className={'about-update-status' + (statusMeta.tone === 'neutral' ? '' : ' ' + statusMeta.tone)} role="status">
            {statusMeta.label}
          </span>
        </div>

        <dl className="about-update-meta">
          <div>
            <dt>{msg("当前版本")}</dt>
            <dd className="mono">v{state.currentVersion}</dd>
          </div>
          <div>
            <dt>{msg("检查仓库")}</dt>
            <dd className="mono">{state.repoSlug || msg('未配置')}</dd>
          </div>
          <div>
            <dt>{msg("最近检查")}</dt>
            <dd>{checkedAtText}</dd>
          </div>
        </dl>

        <div className="about-update-controls">
          <label className="check about-update-toggle">
            <input
              type="checkbox"
              checked={!state.envDisabled && state.enabled}
              disabled={state.envDisabled || toggling}
              onChange={e => void handleToggle(e.target.checked)}
            />{msg("启动时自动检查 GitHub Release 新版本")}</label>

          {state.envDisabled && (
            <p className="about-update-note" role="status">{msg("已通过环境变量")} <code>BATON_DISABLE_UPDATE_CHECK=1</code> {msg("禁用更新检查，应用不会发起任何外网请求。")}</p>
          )}
          {!state.envDisabled && !state.enabled && (
            <p className="about-update-note" role="status">{msg("已关闭更新检查，当前不会发起任何外网请求。如需手动检查，请先开启上方开关。")}</p>
          )}

          <div className="about-update-actions">
            <button
              type="button"
              className="btn"
              disabled={checkDisabled}
              onClick={() => void checkNow()}
            >
              <Icon name="retry" size={14}/>
              {checking ? msg('检查中…') : msg('检查更新')}
            </button>
          </div>
        </div>

        {error && <div className="about-update-error" role="alert">{error}</div>}
      </div>

      {state.updateAvailable && state.latest && (
        <div className="about-update-release" aria-label={msg("发现新版本")}>
          <div className="about-update-release-head">
            <div className="about-update-release-title">
              <span>{msg("发现新版本")}</span>
              <span className="about-update-release-pill">v{state.latest.version}</span>
            </div>
            {publishedText && <span className="about-update-release-date">{msg("发布于")} {publishedText}</span>}
          </div>
          <p className="about-update-note">{msg("可前往 GitHub Release 页面查看更新说明并按需下载安装。")}</p>
          <div className="about-update-actions">
            <button
              type="button"
              className="btn primary"
              disabled={busy}
              onClick={() => void openRelease()}
            >{msg("前往 Release 页面")}</button>
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={() => void dismissVersion(state.latest!.version)}
            >{msg("忽略此版本")}</button>
          </div>
        </div>
      )}

      {state.status === 'dismissed' && state.latest && (
        <div className="about-update-dismissed" role="status">
          <div className="about-update-dismissed-copy">
            <strong>{msg("已忽略版本 v")}{state.latest.version}</strong>
            <span>{msg("更高正式版本发布时会再次提醒。")}</span>
          </div>
          <button
            type="button"
            className="btn"
            disabled={busy}
            onClick={() => void dismissVersion(null)}
          >{msg("取消忽略")}</button>
        </div>
      )}
    </section>
  )
}

function StandaloneAboutUpdatePanel() {
  const updateCheck = useUpdateCheck()
  return <AboutUpdatePanelView updateCheck={updateCheck}/>
}

export default function AboutUpdatePanel({ updateCheck }: { updateCheck?: UpdateCheckController }) {
  return updateCheck
    ? <AboutUpdatePanelView updateCheck={updateCheck}/>
    : <StandaloneAboutUpdatePanel/>
}
