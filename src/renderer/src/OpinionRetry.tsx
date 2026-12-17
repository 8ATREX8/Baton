import { msg } from '../../shared/locale'
// Whether a failed participant can answer again right now, and the 仅让 X 补答 control built on that.
import type { JobInfo, Opinion } from '../../shared/types'
import { isClaudeLoginError } from '../../shared/claudeAuth'
import { connectionLabel, modelName, type Models } from './ui'
import { useAvailability } from './AvailabilityBar'
import { Icon } from './icons'
import { STOPPED } from './consensusParts'

export interface ParticipantAccess {
  retryName: string
  retryHint: string
  /** The last error was a Claude login failure; the card says so instead of showing the raw message. */
  previousLoginError: boolean
  /** Login missing or still being checked: the retry button waits. */
  blocked: boolean
}

/** One availability read for a whole discussion; call the returned function per participant. */
export function useParticipantAccess(job: JobInfo, models: Models | null): (o: Opinion) => ParticipantAccess {
  const { rows, checked, connections, error } = useAvailability()
  const opinions = job.consensus?.opinions ?? []
  return o => {
    const name = connectionLabel(models, o.ref.agent, job.connectionSnapshot)
    const state = rows.find(r => r.agent === o.ref.agent)?.state
    const needsLogin = state === 'auth-required' || state === 'authenticating'
    const connection = connections.find(c => c.id === o.ref.agent)
    const claudeCLI = connection ? connection.protocol === 'claude-cli'
      : !checked || o.ref.agent === 'claude' || job.connectionSnapshot?.[o.ref.agent]?.provider === 'anthropic'
    const previousLoginError = claudeCLI && !!o.error && (isClaudeLoginError(o.error) || o.error === connection?.name + msg(' 需要重新登录'))
    const checking = previousLoginError && !needsLogin && !checked
    const missing = previousLoginError && checked && !state
    const retryName = opinions.some(other => other !== o && other.ref.agent === o.ref.agent)
      ? modelName(models, o.ref, job.connectionSnapshot) : name
    let retryHint = msg('补答成功后，主导模型会重新汇总。')
    if (state === 'authenticating') retryHint = msg('等待登录完成，随后即可补答。')
    else if (needsLogin) retryHint = msg('请点左下角的「需要登录」，完成登录后即可补答。')
    else if (checking) retryHint = error ? msg('暂时无法确认登录状态，请检查模型连接。') : msg('正在检查登录状态…')
    else if (missing) retryHint = msg('当前找不到此模型连接，请在设置中检查。')
    return { retryName, retryHint, previousLoginError, blocked: needsLogin || checking || missing }
  }
}

/** Whether the leader can summarize now; it may need to log in first. */
export function useLeaderLogin(job: JobInfo): { state?: string; needsLogin: boolean } {
  const { rows } = useAvailability()
  const agent = job.leader?.agent ?? job.consensus?.synthRef?.agent
  const state = rows.find(r => r.agent === agent)?.state
  return { state, needsLogin: state === 'auth-required' || state === 'authenticating' }
}

export function OpinionErrorText({ o, access, active }: { o: Opinion; access: ParticipantAccess; active: boolean }) {
  return <p className={o.error && !STOPPED.test(o.error) ? 'bad-text' : 'muted'}
    title={access.previousLoginError ? o.error : undefined}>
    {access.previousLoginError ? msg('上次作答时未通过登录验证。') : o.error ?? (active ? msg('正在作答…') : msg('未完成'))}
  </p>
}

export function RetryOpinion({ access, busy, onRetry }: { access: ParticipantAccess; busy: boolean; onRetry: () => void }) {
  return <>
    <p className="opinion-retry-hint">{access.retryHint}</p>
    <button type="button" className="turn-action" disabled={busy || access.blocked} onClick={onRetry}>
      <Icon name="retry" size={14}/>{msg("仅让")} {access.retryName} {msg("补答")}</button>
  </>
}
