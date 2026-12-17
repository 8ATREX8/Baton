import { isDeepStrictEqual } from 'node:util'
import { teamCatalog, containsCaptain, needsConfirmation, type SoulTeamChanges } from '../shared/soulTeamBuilder'
import { modelNote } from '../shared/dispatchSoul'
import { createHash } from 'node:crypto'
import { constants, copyFileSync, existsSync, readFileSync } from 'node:fs'
import { writeConfigFile } from './configFile'
import { join } from 'node:path'
import { CONNECTION_LEVELS as levels } from '../shared/types'
import { familySettings, groupConnectionModels, isEffort, modelReasoning, normalizeReasoningDefaults, refreshModelCatalog } from '../shared/modelReasoning'
import type { ConnectionEdit, ModelConnection, ModelOption } from '../shared/types'
import { dispatchCatalog } from '../shared/dispatchPresets'
import { getDriver } from './core/agents/registry'
import { apiEndpoint } from './core/agents/protocol'
import { priceFields } from '../shared/billing'
import { MODEL_OPTIONS } from './core/agents'

export interface KeyEncryption {
  isEncryptionAvailable(): boolean
  encryptString(value: string): Buffer
  decryptString(value: Buffer): string
}

interface Entry {
  connection: ModelConnection
  encryptedKey?: string
}

const legacyProviders = { codex: 'openai', claude: 'anthropic' } as const


function builtin(id: keyof typeof legacyProviders): Entry {
  return {
    connection: {
      id,
      name: id === 'codex' ? 'Codex' : 'Claude',
      provider: legacyProviders[id],
      protocol: id === 'codex' ? 'codex-cli' : 'claude-cli',
      tierCount: 3,
      models: MODEL_OPTIONS[id].map(model => ({
        id: model.id, label: model.label, enabled: true,
        level: model.tier === 'strong' ? 'high' : model.tier === 'cheap' ? 'low' : 'mid'
      }))
    }
  }
}

function required(value: unknown, label: string) {
  if (typeof value !== 'string' || !value.trim() || /[\x00-\x1f\x7f]/.test(value)) {
    throw new Error(label + '不能为空或含控制字符')
  }
  return value.trim()
}

function optional(value: unknown, label: string) {
  if (value === undefined || value === '') return ''
  if (typeof value !== 'string' || /[\x00-\x1f\x7f]/.test(value)) {
    throw new Error(label + '不能含控制字符')
  }
  return value.trim()
}

export function providerId(value: string): string { return value.trim().normalize('NFKC').toLowerCase() }

function normalize(draft: ModelConnection, forDiscovery = false): ModelConnection {
  if (!draft || typeof draft.id !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(draft.id) || draft.id in Object.prototype) {
    throw new Error('连接标识无效')
  }
  const driver = getDriver(draft.protocol)
  if (!driver) throw new Error('请选择支持的连接协议')
  if (![1, 3, 5].includes(draft.tierCount)) throw new Error('请选择单档、三档或五档')
  const rawProvider = forDiscovery ? optional(draft.provider, '厂商') : required(draft.provider, '厂商')
  const provider = rawProvider ? providerId(rawProvider) : ''
  if (provider && provider in Object.prototype) throw new Error('厂商标识无效')
  const ids = new Set<string>()
  if (!Array.isArray(draft.models)) throw new Error('模型列表格式无效')
  const models = draft.models.map(model => {
    const id = required(model?.id, '模型 ID')
    if (ids.has(id)) throw new Error('模型 ID 重复：' + id)
    if (!levels[draft.tierCount].includes(model.level)) throw new Error('请为模型选择当前方案内的档位：' + id)
    if (model.source !== undefined && model.source !== 'manual' && model.source !== 'catalog') throw new Error('模型来源无效：' + id)
    if (model.dispatchable !== undefined && typeof model.dispatchable !== 'boolean') throw new Error('自动派单开关无效：' + id)
    if (model.withdrawnId !== undefined && (!model.unlisted || typeof model.withdrawnId !== 'string' || !model.withdrawnId ||
        !id.startsWith(model.withdrawnId) || !/^@+$/.test(id.slice(model.withdrawnId.length)))) throw new Error('暂缺模型 ID 无效：' + id)
    ids.add(id)
    const selection = { id, label: required(model.label, '模型名称'), enabled: model.enabled === true, level: model.level,
      ...(modelNote(model.note) && {note:modelNote(model.note)}),
      ...(model.dispatchable !== undefined && {dispatchable:model.dispatchable}),
      ...(model.unlisted === true && {unlisted:true as const}),
      ...(model.withdrawnId && {withdrawnId:model.withdrawnId}),
      ...(model.noReasoningEfforts === true && {noReasoningEfforts:true as const}),
      ...(model.source && {source:model.source}) }
    if (model.reasoning === undefined) return selection
    if (!isEffort(model.reasoning?.effort)) throw new Error('模型推理强度无效')
    const base = required(model.reasoning.model, '基础模型 ID'), effort = model.reasoning.effort
    if (model.reasoning.effortInId && (!['model-id','model-id-or-argument'].includes(driver.capabilities.reasoning) || (model.withdrawnId ?? id) !== base + '-' + effort))
      throw new Error('推理档与 CLI 模型 ID 不符：' + id)
    return { ...selection, reasoning: { model:base, effort, ...(model.reasoning.effortInId && { effortInId:true as const }) } }
  })

  const connection: ModelConnection = {
    id: draft.id, name: forDiscovery ? optional(draft.name, '连接名称') : required(draft.name, '连接名称'), provider, protocol: draft.protocol,
    tierCount: draft.tierCount, canFallback: draft.tierCount === 1 && draft.canFallback === true, models:familySettings(models,draft.protocol),
    ...(draft.defaultReasoning !== undefined && {defaultReasoning:draft.defaultReasoning})
  }
  if (draft.maxParallel !== undefined) {
    if (!Number.isSafeInteger(draft.maxParallel) || draft.maxParallel < 1) throw new Error('连接并发上限必须是正整数')
    connection.maxParallel = draft.maxParallel
  }
  if (draft.billing !== undefined) {
    if (!['api','subscription','local','unknown'].includes(draft.billing)) throw new Error('连接计费方式无效')
    connection.billing = draft.billing
  }
  if (draft.prices) {
    const rows = Object.entries(draft.prices).filter(([id]) => connection.models.some(m => m.id === id || m.reasoning?.model === id))
    for (const [,rate] of rows) {
      if (!rate || typeof rate !== 'object' || Object.entries(rate).some(([k,v]) =>
        !priceFields.some(field => field === k) || typeof v !== 'number' || !Number.isFinite(v) || v < 0)) throw new Error('模型单价必须是非负美元金额')
    }
    connection.prices = Object.fromEntries(rows)
  }
  if (driver.capabilities.transport === 'http') {
    connection.baseUrl = apiEndpoint(required(draft.baseUrl, 'API 地址')).href.replace(/\/+$/, '')
  } else {
    if (draft.executable) connection.executable = required(draft.executable, '程序路径')
    if (!driver.native && !connection.executable) throw new Error('请指定第三方 CLI 程序')
    if (draft.args != null) {
      if (!Array.isArray(draft.args) || !draft.args.every(arg => typeof arg === 'string' && !arg.includes('\0'))) {
        throw new Error('CLI 参数格式无效')
      }
      connection.args = [...draft.args]
    }
  }
  return normalizeReasoningDefaults(connection)
}

function optionsFor(connection: ModelConnection): ModelOption[] {
  return groupConnectionModels(connection,true).flatMap(group => group.options.map(m => ({
    id:m.id, label:m.label, level:m.level, connectionName:connection.name, provider:connection.provider, tierCount:connection.tierCount,
    protocol:connection.protocol,
    ...(m.note && {note:m.note}),
    ...(m.dispatchable !== undefined && {dispatchable:m.dispatchable}),
    ...(m === group.defaultModel && {familyDefault:true as const}),
    reasoning:modelReasoning(m, connection.protocol),
    tier:m.level === 'high' || (m.level === 'single' && connection.canFallback) ? 'strong' : m.level === 'low' ? 'cheap' : 'mid'
  })))
}

export const initialModelOptions: Record<string, ModelOption[]> = Object.fromEntries((['codex','claude'] as const).map(id => {
  const c = builtin(id).connection
  return [id, optionsFor({ ...c, models:familySettings(c.models,c.protocol) })]
}))

export class ConnectionRegistry {
  private readonly file: string
  private entries: Entry[] = []
  private migrationBackup?: string

  constructor(private readonly dir: string, private readonly encryption: KeyEncryption | ((ciphertext: string) => Promise<string>)) {
    this.file = join(dir, 'connections.json')
    this.reload()
  }

  reload() {
    this.migrationBackup = undefined
    const saved = existsSync(this.file)
    const stored: Entry[] = saved ? JSON.parse(readFileSync(this.file, 'utf8')) : [builtin('codex'), builtin('claude')]
    this.entries = stored.map(({connection, encryptedKey}) => {
      const {wholeModels, ...rest} = connection
      const models = familySettings(rest.models,rest.protocol)
      const byId = new Map(models.map(m => [m.id,m]))
      if (saved && (wholeModels || models.length !== rest.models.length || rest.models.some(m =>
        m.enabled !== byId.get(m.id)?.enabled || m.level !== byId.get(m.id)?.level ||
        m.reasoning?.effortInId !== byId.get(m.id)?.reasoning?.effortInId))) {
        this.migrationBackup = join(this.dir,'connections.before-model-selection.json')
      }
      return {connection:normalizeReasoningDefaults({...rest, models}), encryptedKey}
    })
  }

  private exposed({ connection, encryptedKey }: Entry): ModelConnection {
    const hostChatSearch = getDriver(connection.protocol)?.capabilities.hostChatSearch === 'prefetch'
    return { ...structuredClone(connection), hasApiKey: !!encryptedKey, ...(hostChatSearch && { hostChatSearch: true }) }
  }

  list(): ModelConnection[] {
    return this.entries.map(entry => ({...this.exposed(entry), catalogRevision:this.authorizationRevision(entry.connection.id)}))
  }

  checkTeamSnapshot(snapshot: ModelConnection[]) {
    // JSON persistence drops undefined optional properties on the worker's reload.
    const persisted = (value: unknown) => JSON.parse(JSON.stringify(value))
    if (!Array.isArray(snapshot) || !isDeepStrictEqual(persisted(snapshot),persisted(this.list()))) {
      throw new Error('连接或模型目录已变化，请刷新后重新配队。')
    }
  }

  applySoulTeam(changes: SoulTeamChanges) {
    if (typeof this.encryption === 'function') throw new Error('只能由主进程应用配队')
    this.checkTeamSnapshot(changes.connectionSnapshot)
    new ConnectionRegistry(this.dir,this.encryption).checkTeamSnapshot(changes.connectionSnapshot)
    const catalog = teamCatalog(this.list(),changes)
    const invalid = new Error('配队目录不匹配，请重新配队。')
    if (!Array.isArray(changes.rows) || changes.rows.length !== catalog.length ||
        !catalog.some(row => containsCaptain(row,changes.captain))) throw invalid
    const next = structuredClone(this.entries)
    const families = new Map(next.map(({connection}) => [connection.id,
      new Map(groupConnectionModels(connection).map(group => [group.id,group.options]))]))
    for (const row of catalog) {
      const edit = changes.rows.find(item => item.agent === row.agent && item.family === row.family)
      if (!edit || typeof edit.selected !== 'boolean' || !Array.isArray(edit.options) ||
          edit.options.length !== row.options.length) throw invalid
      const risk = needsConfirmation(row.billing)
      if (risk && edit.selected && edit.confirmedBilling !== true) throw new Error('请手动确认按量付费或计费未知的模型。')
      // Dispatch enrollment is a family property, including dormant efforts. Never change enabled.
      const selected = edit.selected || (!risk && containsCaptain(row,changes.captain))
      for (const option of families.get(row.agent)!.get(row.family)!) {
        option.dispatchable = selected
        if (!row.options.some(item => item.id === option.id)) continue
        const updated = edit.options.find(item => item.id === option.id)
        if (!updated || (updated.note !== undefined && typeof updated.note !== 'string')) throw invalid
        const note = modelNote(updated.note)
        if (note) option.note = note
        else delete option.note
      }
    }
    this.write(next)
    return {connections:this.list(),models:this.options()}
  }

  /** Main-process identities for quota ownership, including explicit credential replacements. */
  quotaConnections() {
    return this.entries.map(({connection, encryptedKey}) => {
      const {id, provider, protocol, executable, args, baseUrl} = connection
      return {id, provider, protocol, executable, args, baseUrl,
        credentialRevision: encryptedKey ? createHash('sha256').update(encryptedKey).digest('hex') : undefined}
    })
  }

  /** Pin the target and credential generation without exporting the address, arguments or ciphertext. */
  authorizationRevision(id: string) {
    const entry = this.entries.find(item=>item.connection.id===id)
    if (!entry) return
    const {provider,protocol,baseUrl,executable,args}=entry.connection
    return createHash('sha256').update(JSON.stringify([id,provider,protocol,baseUrl,executable,args ?? [],entry.encryptedKey])).digest('hex')
  }

  get(id: string): ModelConnection | undefined {
    const entry = this.entries.find(item => item.connection.id === id)
    return entry && this.exposed(entry)
  }

  options(): Record<string, ModelOption[]> {
    return Object.fromEntries(this.entries.map(({connection}) => [connection.id, optionsFor(connection)]))
  }

  dispatchOptions(): Record<string, ModelOption[]> {
    return dispatchCatalog(this.options())
  }

  key(id: string): string | undefined {
    const ciphertext = this.entries.find(entry => entry.connection.id === id)?.encryptedKey
    if (!ciphertext) return
    if (typeof this.encryption === 'function' || !this.encryption.isEncryptionAvailable()) throw new Error('当前系统无法解锁该连接的 API Key')
    return this.encryption.decryptString(Buffer.from(ciphertext, 'base64'))
  }

  /** Only the Electron main thread can unlock the OS keyring. Capture the ciphertext alongside the chosen endpoint. */
  executionKey(id: string) {
    if (typeof this.encryption !== 'function') return this.key(id)
    const ciphertext = this.entries.find(item => item.connection.id === id)?.encryptedKey
    return ciphertext ? this.encryption(ciphertext) : undefined
  }

  private prepare(draft: ModelConnection, key?: string, forDiscovery = false) {
    const connection = normalize(draft, forDiscovery)
    if (key !== undefined && typeof key !== 'string') throw new Error('API Key 格式无效')
    const previous = this.entries.find(entry => entry.connection.id === connection.id)
    const legacy = Object.hasOwn(legacyProviders, connection.id) ? legacyProviders[connection.id as keyof typeof legacyProviders] : undefined
    const provider = previous?.connection.provider ?? legacy
    if (provider && provider !== connection.provider) throw new Error('已有连接的厂商标识固定，使用其他厂商请新建连接')
    const api = getDriver(connection.protocol)?.capabilities.transport === 'http'
    if (!api && key?.trim()) throw new Error('CLI 连接使用 CLI 自己的认证')
    if (api && previous?.encryptedKey && key === undefined &&
        (previous.connection.baseUrl !== connection.baseUrl || previous.connection.protocol !== connection.protocol)) {
      throw new Error('API 地址或协议已修改，请重新输入密钥或明确清除旧密钥')
    }
    return { connection, previous, api }
  }

  discovery(draft: ModelConnection, key?: string) {
    const { connection, api } = this.prepare(draft, key, true)
    const apiKey = api ? (key === undefined ? this.key(connection.id) : key.trim() || undefined) : undefined
    return { connection, apiKey }
  }

  save(draft: ModelConnection, key?: string) {
    const { connection, previous, api } = this.prepare(draft, key)
    let encryptedKey = api && key === undefined ? previous?.encryptedKey : undefined
    if (api && key?.trim()) {
      if (typeof this.encryption === 'function' || !this.encryption.isEncryptionAvailable()) throw new Error('系统凭据加密不可用，无法保存 API Key')
      encryptedKey = this.encryption.encryptString(key.trim()).toString('base64')
    }
    const entry = { connection, encryptedKey }
    this.write(previous ? this.entries.map(item => item === previous ? entry : item) : [...this.entries, entry])
    return this.list()
  }

  saveEdit(draft: ModelConnection, key?: string, edit?: ConnectionEdit) {
    if (edit === undefined) return this.save(draft,key)
    const current = this.get(draft.id)
    if (edit.kind === 'models') {
      const previous = edit.previous
      const selection = (c:ModelConnection) => JSON.stringify([c.models,c.defaultReasoning,c.prices])
      const endpoint = (c:ModelConnection) => JSON.stringify([c.provider,c.protocol,c.baseUrl,c.executable,c.args,c.tierCount,c.canFallback])
      if (!current || !previous || current.id !== previous.id || endpoint(current) !== endpoint(previous) ||
          selection(current) !== selection(previous)) throw new Error('模型目录或连接已变化，请重新打开模型设置再编辑。')
      if (key !== undefined) throw new Error('请在连接管理中更新密钥。')
      return this.save({...current, models:draft.models, defaultReasoning:draft.defaultReasoning, prices:draft.prices})
    }
    if (edit.kind !== 'connection') throw new Error('连接编辑范围无效')
    const modelSettings = current?.protocol === draft.protocol ? current : undefined
    const connection = {...draft, tierCount:modelSettings?.tierCount ?? 1 as const, canFallback:modelSettings?.canFallback,
      models:modelSettings?.models ?? [], defaultReasoning:modelSettings?.defaultReasoning, prices:modelSettings?.prices}
    if (edit.discovered !== undefined && (!Array.isArray(edit.discovered) || !edit.discovered.length))
      throw new Error('模型目录为空，已保留原设置。')
    return this.save(edit.discovered ? refreshModelCatalog(connection,edit.discovered) : connection,key)
  }

  delete(id: string) {
    if (!this.entries.some(entry => entry.connection.id === id)) throw new Error('找不到连接')
    this.write(this.entries.filter(entry => entry.connection.id !== id))
    return this.list()
  }

  private write(next: Entry[]) {
    if (this.migrationBackup && !existsSync(this.migrationBackup)) {
      copyFileSync(this.file,this.migrationBackup,constants.COPYFILE_EXCL)
    }
    writeConfigFile(this.file,next)
    this.entries = next
    this.migrationBackup = undefined
  }
}
