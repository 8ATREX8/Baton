import { createContext, useContext, useState, type ReactNode } from 'react'
import { currentLocale, setDisplayLocale, type Locale } from '../../shared/locale'

const storageKey = 'baton.locale'

function apply(locale: Locale) {
  setDisplayLocale(locale)
  document.documentElement.lang = locale
}

export function restoreLocale() {
  let locale: Locale = 'zh-CN'
  try {
    if (localStorage.getItem(storageKey) === 'en') locale = 'en'
  } catch { /* Storage may be disabled. */ }
  apply(locale)
}

const LocaleContext = createContext<{ locale: Locale; select: (locale: Locale) => void }>({
  locale: 'zh-CN', select: apply
})

export const useLocale = () => useContext(LocaleContext)

export function LocaleProvider({ children }: { children: ReactNode }) {
  const [locale, setLocale] = useState(currentLocale)
  function select(next: Locale) {
    apply(next)
    setLocale(next)
    try { localStorage.setItem(storageKey, next) } catch { /* Keep the session preference. */ }
  }
  return <LocaleContext.Provider value={{ locale, select }}>{children}</LocaleContext.Provider>
}
