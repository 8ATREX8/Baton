import { useCallback, useEffect, useRef, useState } from 'react'
import type { BatonApi, ModelConnection, Settings, Strategy } from '../../../shared/types'
import type { Models } from '../ui'

type ConfigApi = Pick<BatonApi, 'getSettings' | 'saveSettings' | 'listStrategies' | 'listConnections' | 'listModels'>
interface Config { settings: Settings | null; models: Models | null; connections: ModelConnection[]; strategies: Strategy[] }

export function useConfiguration(api: ConfigApi = window.baton) {
  const [config, setConfig] = useState<Config>({ settings:null, models:null, connections:[], strategies:[] })
  const [savingSettings,setSavingSettings] = useState(false)
  const versions = useRef({ settings:0, models:0, connections:0, strategies:0 })
  const live = useRef(false)
  const read = useCallback(async <K extends keyof Config>(key: K, request: Promise<NonNullable<Config[K]>>) => {
    const round = ++versions.current[key]
    const value = await request
    if (live.current && round === versions.current[key]) setConfig(c => ({ ...c, [key]:value }))
    return value
  }, [])
  useEffect(() => {
    live.current = true
    void read('models', api.listModels())
    void read('connections', api.listConnections())
    void read('strategies', api.listStrategies())
    void read('settings', api.getSettings())
    return () => { live.current = false }
  }, [api, read])

  async function saveSettings(next: Settings) {
    setSavingSettings(true)
    try {
      const saved = await read('settings', api.saveSettings(next))
      if (live.current && (saved.preferredProvider !== config.settings?.preferredProvider || saved.providerOnly !== config.settings?.providerOnly)) {
        await read('strategies', api.listStrategies())
      }
    } finally { setSavingSettings(false) }
  }
  async function refreshStrategies() {
    await Promise.all([read('strategies', api.listStrategies()), read('settings', api.getSettings())])
  }
  function strategiesChanged(strategies: Strategy[]) {
    versions.current.strategies++
    setConfig(c => ({ ...c, strategies }))
    void read('settings', api.getSettings())
  }
  async function connectionsChanged(connections: ModelConnection[], models?: Models) {
    versions.current.connections++
    if (models) {
      versions.current.models++
      setConfig(c => ({...c,connections,models}))
      return
    }
    setConfig(c => ({ ...c, connections }))
    await Promise.all([read('models', api.listModels()), refreshStrategies()])
  }
  return { ...config, savingSettings, saveSettings, strategiesChanged, connectionsChanged }
}
