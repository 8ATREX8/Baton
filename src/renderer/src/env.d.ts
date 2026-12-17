/// <reference types="vite/client" />
import type { BatonApi } from '../../shared/types'

declare global {
  interface Window {
    baton: BatonApi
  }
}
