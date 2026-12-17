import { english } from './messages'

export type Locale = 'zh-CN' | 'en'
export type MessageKey = keyof typeof english

// One locale per renderer process. Main and preload keep the original Chinese contracts.
let active: Locale = 'zh-CN'
export function currentLocale() { return active }
// Preserve the system's date/number conventions in the original UI.
export function formatLocale() { return active === 'en' ? 'en' : undefined }
export function setDisplayLocale(locale: Locale) { active = locale }

export function translate(locale: Locale, key: MessageKey, ...values: unknown[]): string {
  const text = locale === 'en' ? english[key] : key
  return values.length ? text.replace(/\{(\d+)\}/g, (_, index) => String(values[Number(index)])) : text
}

export function msg(key: MessageKey, ...values: unknown[]) {
  return translate(active, key, ...values)
}

// Only for built-in labels returned over IPC. Never pass user content through this lookup.
export function displayLabel(label: string): string {
  return Object.hasOwn(english, label) ? msg(label as MessageKey) : label
}
