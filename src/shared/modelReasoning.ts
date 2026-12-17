import type { ConnectionLevel, ConnectionModel, ConnectionProtocol, DiscoveredModel, ModelConnection, ModelReasoning, ModelRef } from './types'

export const isCodexEffort = (value: unknown): value is string => typeof value === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(value)
export const isEffort = (value: unknown): value is string =>
  typeof value === 'string' && /^[\p{L}\p{N}][\p{L}\p{N}._-]{0,63}$/u.test(value)

export const effortOrder = ['', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']
function compareText(a: string, b: string): number {
  for (let i = 0; i < a.length && i < b.length;) {
    const first = a.codePointAt(i)!, second = b.codePointAt(i)!
    if (first !== second) return first - second
    i += first > 0xffff ? 2 : 1
  }
  return a.length - b.length
}

export function modelReasoning(option: DiscoveredModel, protocol?: ConnectionProtocol): ModelReasoning | undefined {
  if (option.reasoning) return option.reasoning
  if (protocol === 'antigravity-cli' || protocol === 'gemini-cli') {
    // The published wire ID and display name must independently identify the same effort.
    const effort = /\s\(([a-z]+)\)$/i.exec(option.label)?.[1].toLowerCase()
    if (effort && effortOrder.includes(effort) && option.id.endsWith('-' + effort)) {
      const model = option.id.slice(0, -(effort.length + 1))
      if (model) return { model, effort, effortInId:true }
    }
  }
  // Only the original Codex adapter reserved model@effort. Other vendors can use @ in real IDs.
  if (protocol === 'codex-cli') {
    const [model, effort, extra] = option.id.split('@')
    if (model && isCodexEffort(effort) && extra === undefined) return { model, effort }
  }
}

export interface CatalogModel { id: string; label: string; efforts?: unknown; benchmarkModel?: string }

export function catalogOptions(catalog: CatalogModel[], includeDefault = true, literalIds: string[] = []): DiscoveredModel[] {
  const latest = new Map<string, {row: CatalogModel; efforts: string[]}>()
  for (const row of catalog) {
    const efforts = Array.isArray(row.efforts) ? row.efforts.filter(isEffort) : []
    if (Array.isArray(row.efforts) && row.efforts.length && !efforts.length) return []
    // Validate every record before a later page can replace the same ID.
    latest.set(row.id, {row, efforts})
  }
  const options = new Map<string, DiscoveredModel>()
  const reserved = new Set([...literalIds, ...latest.keys()])
  for (const {row, efforts} of latest.values()) {
    const metadata = row.benchmarkModel ? { benchmarkModel: row.benchmarkModel } : {}
    if (includeDefault || !efforts.length) options.set(row.id, { id: row.id, label: row.label, ...metadata,
      ...(Array.isArray(row.efforts) && !row.efforts.length ? { noReasoningEfforts:true } : {}) })
    for (const effort of efforts) {
      let id = row.id + '@' + effort
      // A provider can also publish a literal model with the same ID as a generated choice.
      while (reserved.has(id)) id += '@'
      options.set(id, { id, label: row.label + ' · ' + effort, reasoning: { model: row.id, effort }, ...metadata })
    }
  }
  return [...options.values()]
}

export function baseLabel(model: DiscoveredModel, reasoning = model.reasoning) {
  if (!reasoning) return model.label
  const legacy: Record<string, string> = { low: '低推理', medium: '中推理', high: '高推理' }
  if (model.label === model.id) return reasoning.model
  const terminal = ' (' + reasoning.effort.toLowerCase() + ')'
  if (reasoning.effortInId && model.label.toLowerCase().endsWith(terminal)) return model.label.slice(0, -terminal.length)
  for (const suffix of [reasoning.effort, legacy[reasoning.effort]].filter(Boolean)) {
    if (model.label.endsWith(' · ' + suffix)) return model.label.slice(0, -(suffix.length + 3))
  }
  return model.label
}

export function groupModels<T extends DiscoveredModel & {withdrawnId?:string}>(options: T[], protocol?: ConnectionProtocol) {
  const groups = new Map<string, { id: string; label: string; hasEfforts: boolean; options: T[] }>()
  for (const option of options) {
    const reasoning = modelReasoning(option, protocol)
    const id = reasoning?.model ?? option.withdrawnId ?? option.id
    const group = groups.get(id) ?? { id, label: baseLabel(option, reasoning), hasEfforts: false, options: [] }
    if (!reasoning) group.label = option.label
    group.hasEfforts ||= !!reasoning
    group.options.push(option)
    groups.set(id, group)
  }
  for (const group of groups.values()) {
    if (!group.hasEfforts) continue
    const rank = (effort: string) => effortOrder.includes(effort) ? effortOrder.indexOf(effort) : effortOrder.length
    group.options.sort((a, b) => {
      const left = modelReasoning(a,protocol)?.effort ?? '', right = modelReasoning(b,protocol)?.effort ?? ''
      return rank(left) - rank(right) || compareText(left,right) || compareText(a.id,b.id)
    })
  }
  return [...groups.values()]
}

export function familyRepresentative<T extends DiscoveredModel & {familyDefault?: true}>(options: T[]): T {
  return options.find(m => m.familyDefault) ?? options.find(m => !m.reasoning) ?? options[0]
}

export function defaultModels<T extends DiscoveredModel>(models: T[]): T[] {
  return groupModels(models).map(g => familyRepresentative(g.options))
}

export function isCatalogAvailable(model: ConnectionModel, family: ConnectionModel[], protocol?: ConnectionProtocol): boolean {
  if (model.withdrawnId) return false
  if (protocol === 'gemini-cli' && model.reasoning && !model.reasoning.effortInId) return false
  if (model.unlisted && model.reasoning?.effortInId) return false
  return !model.unlisted || model.source === 'manual' ||
    (model.source === undefined && family.every(m => m.unlisted))
}

export function groupConnectionModels(connection: ModelConnection, enabledOnly = false) {
  const { defaultReasoning, protocol } = connection
  return groupModels(connection.models, protocol).flatMap(group => {
    const available = group.options.filter(m => m.enabled === true && isCatalogAvailable(m, group.options,protocol))
    const options = enabledOnly ? available : group.options
    if (!options.length) return []
    const connectionDefault = options.find(m => !modelReasoning(m, protocol))
    const choice = defaultReasoning?.[group.id]
    // The real base, when enabled, sorts first.
    const defaultModel = available.find(m => m.id === choice) ?? available[0]
    return [{ ...group, agent:connection.id, options, hasEfforts:options.some(m => !!modelReasoning(m, protocol)),
      connectionDefault, defaultModel }]
  })
}

export function resolveFamilyModel(connection: ModelConnection, familyId: string): ModelRef | undefined {
  const model = groupConnectionModels(connection, true).find(group => group.id === familyId)?.defaultModel
  return model && { agent:connection.id, model:model.id }
}

/** Validate identity only. Temporary unavailability never changes a saved preference. */
export function normalizeReasoningDefaults(connection: ModelConnection): ModelConnection {
  const { defaultReasoning } = connection
  if (defaultReasoning === undefined) return connection
  const groups = groupModels(connection.models, connection.protocol)
  const valid = groups.filter(g => g.options.some(m => m.id === defaultReasoning?.[g.id]))
  return { ...connection, defaultReasoning:Object.fromEntries(valid.map(g => [g.id, defaultReasoning![g.id]])) }
}

export function setDefault(connection: ModelConnection, familyId: string, optionId: string): ModelConnection {
  const group = groupConnectionModels(connection, true).find(g => g.id === familyId)
  return group?.options.some(m => m.id === optionId)
    ? {...connection, defaultReasoning:{...connection.defaultReasoning, [familyId]:optionId}}
    : connection
}

export function keepAsManual(connection: ModelConnection, id: string): ModelConnection {
  return {...connection, models:connection.models.map(m => m.id === id ? {...m, source:'manual'} : m)}
}

export function confirmRetired(connection: ModelConnection, id: string): ModelConnection {
  return {...connection, models:connection.models.map(m => m.id === id ? {...m, source:'catalog'} : m)}
}

export function removeModel(connection: ModelConnection, id: string): ModelConnection {
  return normalizeReasoningDefaults({...connection, models:connection.models.filter(m => m.id !== id)})
}

type FamilySelectionChange = { enabled: boolean; model?: string } | { defaultModel: string } | { dispatchable: boolean }

/** Apply a family switch, a checkbox for a concrete option, or a default radio choice. */
export function updateFamilySelection(connection: ModelConnection, familyId: string, change: FamilySelectionChange): ModelConnection {
  const group = groupConnectionModels(connection).find(group => group.id === familyId)
  if (!group) return connection
  if ('defaultModel' in change) return setDefault(connection, familyId, change.defaultModel)
  if ('dispatchable' in change) return { ...connection, models:connection.models.map(m =>
    group.options.includes(m) ? { ...m, dispatchable:change.dispatchable } : m) }
  const selected = change.model === undefined ? undefined : group.options.find(m => m.id === change.model)
  if (change.model !== undefined && !selected) return connection
  const fallback = group.defaultModel ?? group.options.find(m => isCatalogAvailable(m, group.options,connection.protocol))
  const models = connection.models.map(m => {
    if (selected) return m === selected ? { ...m, enabled:change.enabled } : m
    if (!group.options.includes(m)) return m
    return { ...m, enabled:change.enabled && (m.enabled || m === fallback) }
  })
  const updated = {...connection, models}
  const preference = connection.defaultReasoning?.[familyId]
  if (preference && (change.enabled || (selected && preference !== selected.id))) return updated
  const effective = resolveFamilyModel(updated, familyId)
  const defaultReasoning = {...connection.defaultReasoning}
  if (effective) defaultReasoning[familyId] = effective.model
  else delete defaultReasoning[familyId]
  return {...updated, defaultReasoning}
}

/** A family shares a dispatch tier. Enrollment stays on each concrete option. */
export function familySettings(models: ConnectionModel[], protocol: ConnectionProtocol): ConnectionModel[] {
  const levelOrder: ConnectionLevel[] = ['single', 'low', 'lowerMid', 'mid', 'upperMid', 'high']
  return groupModels(models, protocol).flatMap(group => {
    const plain = group.options.find(m => !modelReasoning(m, protocol))
    const checked = group.options.filter(m => m.enabled)
    // Migrate partial selections using the enabled default, otherwise the highest previously enabled tier.
    const tierSource = plain?.enabled ? plain : checked.reduce<ConnectionModel | undefined>((best, m) =>
      !best || levelOrder.indexOf(m.level) > levelOrder.indexOf(best.level) ? m : best, undefined)
    const level = (tierSource ?? plain ?? group.options[0]).level
    const dispatchable = group.options.some(m => m.dispatchable !== undefined && m.dispatchable !== true) ? false
      : group.options.some(m => m.dispatchable === true) ? true : undefined
    return group.options.map(m => {
      const reasoning = protocol === 'antigravity-cli' || protocol === 'gemini-cli' ? modelReasoning(m, protocol) : m.reasoning
      return { ...m, ...(reasoning && { reasoning }), ...(dispatchable !== undefined && {dispatchable}), level }
    })
  })
}

// catalogOptions escapes only the generated base@effort selector. Provider aliases are exact IDs.
function generatedSelector(m: DiscoveredModel, protocol: ConnectionProtocol) {
  const reasoning = modelReasoning(m, protocol)
  if (!reasoning || reasoning.effortInId) return
  const selector = reasoning.model + '@' + reasoning.effort
  if (m.id.replace(/@+$/, '') === selector) return selector
}

/** Reconcile a complete catalog, retaining the family tier and each surviving option's enrollment. */
export function refreshModelCatalog(connection: ModelConnection, discovered: DiscoveredModel[]): ModelConnection {
  const {protocol} = connection
  if (!discovered.length) return connection
  const known = groupModels(familySettings(connection.models,protocol), protocol)
  const incoming = groupModels(discovered,protocol)
  const saved = new Map(known.map(g => [g.id,g]))
  const fresh = new Map(incoming.map(g => [g.id,g]))
  const level: ConnectionLevel = connection.tierCount === 1 ? 'single' : 'mid'
  const familyIds = new Set([...saved.keys(), ...fresh.keys()])
  const defaultReasoning = connection.defaultReasoning && {...connection.defaultReasoning}
  const keepMissing = (m: ConnectionModel, family: string) =>
    m.source === 'manual' || m.enabled || m.dispatchable === true || connection.defaultReasoning?.[family] === m.id
  const merged = [...familyIds].flatMap<ConnectionModel>(id => {
    const group = saved.get(id), update = fresh.get(id)
    if (!update) {
      return group!.options.filter(m => keepMissing(m,id)).map(m => ({...m,unlisted:true}))
    }
    const dispatchLevel = group?.options[0].level ?? level
    const label = group?.label ?? update.label
    const matched = new Set<ConnectionModel>()
    const omitted = protocol !== 'gemini-cli' && protocol !== 'antigravity-cli' && !update.hasEfforts && !update.options[0].noReasoningEfforts
    const options = update.options.map<ConnectionModel>(m => {
      const reasoning = modelReasoning(m,protocol)
      let previous = group?.options.find(o => (o.withdrawnId ?? o.id) === m.id && modelReasoning(o,protocol)?.effort === reasoning?.effort)
      if (!previous && protocol === 'gemini-cli' && reasoning?.effortInId) {
        // Old Gemini settings could save a strength but had no callable CLI tier ID yet.
        previous = group?.options.find(o => generatedSelector(o,protocol) && o.reasoning?.effort === reasoning.effort)
      }
      const selector = generatedSelector(m,protocol)
      if (!previous && selector) {
        const sameSelector = (o: DiscoveredModel) => generatedSelector(o,protocol) === selector
        const prior = group?.options.filter(sameSelector)
        if (prior?.length === 1 && update.options.filter(sameSelector).length === 1) previous = prior[0]
      }
      if (previous) matched.add(previous)
      const optionId = reasoning?.effortInId || previous?.withdrawnId ? m.id : previous?.id ?? m.id
      if (previous && defaultReasoning?.[id] === previous.id) defaultReasoning[id] = optionId
      return { ...m, ...(previous?.note && {note:previous.note}), source:previous?.source === 'manual' ? 'manual' : 'catalog',
        ...(omitted && previous?.noReasoningEfforts && {noReasoningEfforts:true}),
         ...(!group ? {dispatchable:false} : group.options[0].dispatchable !== undefined ? {dispatchable:group.options[0].dispatchable} : {}),
        id:optionId, ...(reasoning && {reasoning}),
        enabled:previous?.enabled ?? false, level:dispatchLevel, label:reasoning ? label + ' · ' + reasoning.effort : label }
    })
    for (const old of group?.options ?? []) {
      if (matched.has(old)) continue
      if (omitted && modelReasoning(old,protocol)) options.push(old)
      else if (update.options[0].noReasoningEfforts || keepMissing(old,id)) options.push({...old,unlisted:true})
    }
    return options
  })
  const literalIds = new Set(merged.filter(m => !generatedSelector(m,protocol)).map(m => m.id))
  const reserved = new Set(merged.map(m => m.id))
  const liveIds = new Set(merged.filter(m => !m.unlisted && !generatedSelector(m,protocol)).map(m => m.id))
  const models = merged.map(m => {
    // A provider can reuse a CLI wire ID for a standalone model. Keep the withdrawn choice
    // under a private, non-dispatchable key until the provider publishes its original identity.
    const shadowed = m.unlisted && liveIds.has(m.id) && !generatedSelector(m,protocol)
    if (!shadowed && (!literalIds.has(m.id) || !generatedSelector(m,protocol))) return m
    let id = m.id + '@'
    while (reserved.has(id)) id += '@'
    reserved.add(id)
    const family = modelReasoning(m,protocol)?.model ?? m.withdrawnId ?? m.id
    if (defaultReasoning?.[family] === m.id) defaultReasoning[family] = id
    return {...m,id,...(shadowed && {withdrawnId:m.withdrawnId ?? m.id})}
  })
  return normalizeReasoningDefaults({...connection,models, ...(defaultReasoning && {defaultReasoning})})
}

export function mergeModelCatalog(connection: ModelConnection, discovered: DiscoveredModel[]): ConnectionModel[] {
  return refreshModelCatalog(connection,discovered).models
}
