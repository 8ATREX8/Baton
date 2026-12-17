import type { ModelOption, WebSearchKeyProvider } from '../../shared/types'
import type { OctathlonSnapshot } from '../../shared/octathlon'

export interface WorkerOptions {
  dataDir: string
  sourceProject?: string
}

export interface HostServices {
  unlock(ciphertext: string): string
  webSearchKey(provider: WebSearchKeyProvider): string | undefined
  scoreInputs(): Promise<{catalog: Record<string, ModelOption[]>; snapshot: OctathlonSnapshot}>
}
