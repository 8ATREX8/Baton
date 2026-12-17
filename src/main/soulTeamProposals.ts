import { randomUUID } from 'node:crypto'
import { sameRef } from '../shared/dispatchSoul'
import { teamDraftKey, type SoulTeamApply, type SoulTeamPlan, type SoulTeamRequest } from '../shared/soulTeamBuilder'
import type { ConnectionRegistry } from './connections'

const expired = () => new Error('配队预览已失效，请按当前设置重新生成。')

/** One preview across both entry points. Revoke synchronously, before any asynchronous IPC. */
export class SoulTeamProposals {
  private revision = 0
  private saving = 0
  private active?: {id:string; request:SoulTeamRequest; plan?:SoulTeamPlan}

  constructor(private registry:ConnectionRegistry, private stop:()=>Promise<void>) {}

  get settingsRevision() { return this.revision }

  cancel() {
    const current = this.active
    this.active = undefined
    if (current && !current.plan) return this.stop()
    return Promise.resolve()
  }

  async saveSettings<T>(save:()=>Promise<T>) {
    this.saving++
    try {
      await this.cancel()
      const result = await save()
      this.revision++
      return result
    } finally { this.saving-- }
  }

  async design(request:SoulTeamRequest, run:()=>Promise<SoulTeamPlan>) {
    if (this.saving || request.settingsRevision !== this.revision) throw expired()
    if (this.active && !this.active.plan) throw new Error('队长正在分工，请等待或取消本次请求。')
    this.active = undefined
    this.registry.checkTeamSnapshot(request.connectionSnapshot)
    const entry = {id:randomUUID(),request}
    this.active = entry
    try {
      const plan = await run()
      if (this.active !== entry) throw expired()
      this.registry.checkTeamSnapshot(request.connectionSnapshot)
      this.active.plan = plan
      return {...plan,proposalId:entry.id}
    } catch (error) {
      if (this.active === entry) this.active = undefined
      throw error
    }
  }

  apply(changes:SoulTeamApply) {
    const pending = this.active
    if (!pending?.plan || pending.id !== changes.proposalId) throw expired()
    this.active = undefined
    if (this.saving || changes.settingsRevision !== this.revision ||
        teamDraftKey(changes) !== teamDraftKey(pending.request) ||
        !sameRef(pending.plan.captain,changes.captain)) throw expired()
    this.registry.checkTeamSnapshot(changes.connectionSnapshot)
    return this.registry.applySoulTeam({...pending.request,captain:pending.plan.captain,rows:changes.rows})
  }
}
