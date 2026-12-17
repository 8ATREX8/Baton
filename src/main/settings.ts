import { modelRef } from '../shared/dispatchSoul'
import { validateBudgets } from '../shared/connectionBudget'
import { existsSync, readFileSync } from 'node:fs'
import { writeConfigFile } from './configFile'
import { join, relative } from 'node:path'
import { createHash } from 'node:crypto'
import type { Band, ModelConnection, ModelRef, Recommendation, RepoSettings, Settings, Strategy } from '../shared/types'
import { isRepoContextMode } from '../shared/repoContext'
import { validateWebSearchSettings } from '../shared/webSearch'
import { validateMcpServers } from '../shared/mcpConfig'
import { validTemplates } from '../shared/promptTemplates'
import { connectionStrategies, validateStrategy } from './core/router'
import { AUTO_PRESET_IDS, DEFAULT_STRATEGY_ID, dispatchPresets, enabledProviders, NO_DISPATCH_MODELS, PROVIDER_FIRST } from '../shared/dispatchPresets'
import { initialModelOptions, providerId, type ConnectionRegistry } from './connections'

// Old or manually edited settings must never implicitly activate an invalid server list.
function savedMcpServers(value: unknown) {
  try { return validateMcpServers(value) }
  catch { return [] }
}

function savedWebSearch(value: unknown) {
  try { return validateWebSearchSettings(value) }
  catch { return undefined }
}

const DEFAULT_REPO: RepoSettings = { checkCommand: '', linkNodeModules: true }

export class SettingsStore {
  private file: string
  private data: Settings

  constructor(dataDir: string, private registry?: ConnectionRegistry, batonProject?: string) {
    this.file = join(dataDir, 'settings.json')
    const saved: Partial<Settings> = existsSync(this.file) ? JSON.parse(readFileSync(this.file, 'utf8')) : {}
    // Missing reviewMode in a pre-SOUL settings file originally meant no paid subtask review.
    this.data = this.normalize(existsSync(this.file) && saved.reviewMode === undefined ? {...saved,reviewMode:'off'} : saved)
    if (batonProject) {
      const key = Object.keys(this.data.repos).find(path => relative(path, batonProject) === '') ?? batonProject
      const settings = this.repo(key)
      if (settings.finalCheckCommand === undefined) {
        const quick = settings.checkCommand.trim()
        this.data.repos[key] = { ...settings, finalCheckCommand: 'npm.cmd test',
          checkCommand: !quick || /^npm(?:\.cmd)? test$/i.test(quick) ? 'npm.cmd run typecheck && npm.cmd run test:unit' : quick }
      }
    }
  }

  private normalize(s: Partial<Settings>): Settings {
    validateBudgets(s.connectionBudgets)
    const customStrategies = Array.isArray(s.customStrategies) ? s.customStrategies.filter(strategy => typeof strategy?.id === 'string' && strategy.ladders) : []
    const legacy = s.activeStrategyId === 'codex-first'
    const id = legacy ? PROVIDER_FIRST : s.activeStrategyId
    const known = id && (AUTO_PRESET_IDS.includes(id) ||
      id.startsWith('connection-') || customStrategies.some(x => x.id === id))
    const preferred = typeof s.preferredProvider === 'string' ? providerId(s.preferredProvider) : ''
    const max = Number(s.maxParallel)
    const webSearch = savedWebSearch(s.webSearch)
    return {
      ...(typeof s.dispatchSoul === 'string' && s.dispatchSoul.trim() && {dispatchSoul:s.dispatchSoul.trim()}),
      ...(modelRef(s.captainRef) && {captainRef:modelRef(s.captainRef)}),
      activeStrategyId: known ? id : DEFAULT_STRATEGY_ID,
      providerOnly: s.providerOnly === true,
      preferredProvider: legacy ? 'openai' : preferred || undefined,
      customStrategies,
      promptTemplates: validTemplates(s.promptTemplates),
      ...(webSearch !== undefined && {webSearch}),
      ...(s.mcpServers !== undefined && {mcpServers:savedMcpServers(s.mcpServers)}),
      optimizeFor: s.optimizeFor === 'time' ? 'time' : 'claude',
      avoidClaudeOverage: s.avoidClaudeOverage !== false,
      claudeDailyBudgetUsd: s.claudeDailyBudgetUsd,
      ...(s.connectionBudgets && { connectionBudgets: structuredClone(s.connectionBudgets) }),
      maxParallel: Number.isInteger(max) && max >= 1 && max <= 8 ? max : 3,
      reviewMode: s.reviewMode === 'off' || s.reviewMode === 'single' || s.reviewMode === 'cross' || s.reviewMode === 'dual' ? s.reviewMode : 'cross',
      finalReview: s.finalReview !== false,
      repos: Object.fromEntries(Object.entries(s.repos ?? {}).map(([repoPath, cfg]) => {
        const mode = cfg?.finalCheckMode
        const next: RepoSettings = { ...cfg }
        if (typeof next.injectProjectRules !== 'boolean') delete next.injectProjectRules
        if (!isRepoContextMode(next.defaultRepoContext)) delete next.defaultRepoContext
        if (mode !== 'related' && mode !== 'full' && mode !== 'off') delete next.finalCheckMode
        return [repoPath, next]
      }))
    }
  }

  private persist(s: Settings) {
    const next = this.normalize(s)
    writeConfigFile(this.file,next)
    this.data = next
    return this.get()
  }

  get(): Settings {
    const enabled = this.options()
    const providers = enabledProviders(enabled)
    const requested = this.data.activeStrategyId
    const connectionId = requested.startsWith('connection-') ? requested.slice('connection-'.length) : undefined
    const dispatch = connectionId && this.dispatchOptions()
    const lostDispatchConnection = !!(connectionId && dispatch && (!Object.hasOwn(dispatch,connectionId) || !dispatch[connectionId].length))
    const activeStrategyId = lostDispatchConnection || (!providers.length && !(this.data.providerOnly && requested === PROVIDER_FIRST))
      ? DEFAULT_STRATEGY_ID : AUTO_PRESET_IDS.includes(requested) ? requested : this.strategy(undefined, false).id
    const manualAnalystConnection = lostDispatchConnection && connectionId && Object.hasOwn(enabled,connectionId) && enabled[connectionId].length ? connectionId : undefined
    return structuredClone({ ...this.data, activeStrategyId,
      ...(lostDispatchConnection && {lockedDispatchConnection:connectionId}),
      ...(manualAnalystConnection && {manualAnalystConnection}),
      preferredProvider: this.data.preferredProvider ?? providers[0] })
  }

  save(s: Settings): Settings {
    validateMcpServers(s.mcpServers)
    validateWebSearchSettings(s.webSearch)
    if (s.promptTemplates !== undefined && (!Array.isArray(s.promptTemplates) || validTemplates(s.promptTemplates).length !== s.promptTemplates.length))
      throw new Error('模板需要标题、正文和唯一的触发词（小写字母开头，最多 32 位，不能使用内置指令）')
    const budget = s.claudeDailyBudgetUsd
    if (budget != null && (!Number.isFinite(budget) || budget < 0)) throw new Error('每日预算必须是非负金额')
    const savedConnection = this.get().lockedDispatchConnection
    // Saving an unrelated setting must not commit the temporary balanced fallback as the user's choice.
    const retainConnection = savedConnection && s.activeStrategyId === DEFAULT_STRATEGY_ID
    return this.persist({ ...s, activeStrategyId:retainConnection ? this.data.activeStrategyId : s.activeStrategyId,
      customStrategies: this.data.customStrategies })
  }

  repo(path: string): RepoSettings { return { ...DEFAULT_REPO, ...this.data.repos[path] } }

  private options() { return this.registry?.options() ?? initialModelOptions }

  private dispatchOptions() { return this.registry?.dispatchOptions() ?? initialModelOptions }

  strategies(options = this.dispatchOptions(), preferred = this.data.preferredProvider): Strategy[] {
    return structuredClone([...dispatchPresets(options, preferred, this.data.providerOnly), ...connectionStrategies(options), ...(this.data.customStrategies ?? [])])
  }

  strategy(id?: string, automatic = true): Strategy {
    const options = automatic ? this.dispatchOptions() : this.options()
    const legacy = id === 'codex-first'
    const all = this.strategies(options, legacy ? 'openai' : this.data.preferredProvider)
    const balanced = all.find(s => s.id === DEFAULT_STRATEGY_ID)
    if (!balanced) throw new Error(automatic ? NO_DISPATCH_MODELS : '请先在模型设置中启用至少一个模型')
    const requested = all.find(s => s.id === (legacy ? PROVIDER_FIRST : id || this.data.activeStrategyId))
    if (!requested && this.data.providerOnly && (id || this.data.activeStrategyId) === PROVIDER_FIRST) throw new Error('限定供应商没有启用的模型，请在设置中启用模型或调整供应商限制')
    if (requested) {
      if (requested.custom && automatic) {
        const refs = [requested.planner, requested.reviewer, ...requested.reviewers ?? [],
          ...Object.values(requested.altReviewers ?? {}), ...Object.values(requested.ladders).flat()]
        const blocked = refs.find(ref => this.registry?.get(ref.agent)?.models.some(m => m.id === ref.model && m.dispatchable === false))
        if (blocked) throw new Error('派单策略「' + requested.name + '」包含未参与自动派单的模型，请先编辑策略或切换策略。')
      }
      if (id || !requested.custom) return requested
      const enabled = (r: ModelRef) => options[r.agent]?.some(m => m.id === r.model)
      const reviewers = [requested.reviewer, ...(requested.reviewers ?? []), ...Object.values(requested.altReviewers ?? {})]
      if (requested.allowedProvider) return requested
      if (reviewers.some(enabled) && Object.values(requested.ladders).every(ladder => ladder.some(enabled))) return requested
    }
    return balanced
  }

  saveStrategy(strategy: Strategy): Strategy[] {
    validateStrategy(strategy, this.dispatchOptions())
    const item = structuredClone({ ...strategy, name: strategy.name.trim(), custom: true })
    const custom = [...this.data.customStrategies ?? []]
    const index = custom.findIndex(s => s.id === item.id)
    if (index < 0) custom.push(item)
    else custom[index] = item
    this.persist({ ...this.data, customStrategies: custom })
    return this.strategies()
  }

  checkManualScoreAnalyst(connection: Pick<ModelConnection,'id'|'provider'>) {
    // This call is an explicit analyst selection; only the saved scope, not automatic eligibility, applies.
    const strategy = this.strategy(undefined,false)
    if (strategy.allowedProvider && connection.provider !== strategy.allowedProvider ||
        strategy.id.startsWith('connection-') && strategy.id !== 'connection-' + connection.id)
      throw new Error('解读模型不属于当前策略允许的供应商或连接')
  }

  deleteStrategy(id: string): Strategy[] {
    if (!this.data.customStrategies?.some(s => s.id === id)) throw new Error('只能删除自定义策略')
    this.persist({ ...this.data, customStrategies: this.data.customStrategies.filter(s => s.id !== id) })
    return this.strategies()
  }

  applyRecommendation(id: string, band: Band, rec: Recommendation | undefined): Strategy {
    const source = this.strategies().find(s => s.id === id)
    if (!source || rec?.strategyId !== id || rec.band !== band || !rec.suggested) throw new Error('当前没有可应用的建议')
    const scope = id === PROVIDER_FIRST ? JSON.stringify([id, this.get().preferredProvider, ...(this.data.providerOnly ? ['only'] : [])]) : id
    const sourceKey = id.startsWith('connection-') || id === PROVIDER_FIRST ? createHash('sha256').update(scope).digest('hex').slice(0,16) : id
    const tunedId = source.custom ? id : 'custom-' + sourceKey + '-tuned'
    const tuned = this.strategies().find(s => s.id === tunedId) ?? { ...source, id: tunedId, name: source.name + '（按数据调整）' }
    tuned.custom = true
    tuned.ladders[band] = rec.suggested.ladder
    this.saveStrategy(tuned)
    return this.strategy(tunedId)
  }
}
