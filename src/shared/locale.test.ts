import { expect, it } from 'vitest'
import { english } from './messages'
import { formatLocale, setDisplayLocale, translate, type MessageKey } from './locale'

it('has an English message for every Chinese key with the same parameters', () => {
  const keys = Object.keys(english) as MessageKey[]
  const fields = (s: string) => s.match(/\{\d+\}/g)?.sort() ?? []
  for (const key of keys) {
    const zh = translate('zh-CN', key)
    const en = translate('en', key)
    expect(zh).toBe(key)
    expect(zh.trim()).not.toBe('')
    expect(en.trim(), zh).not.toBe('')
    expect(en, zh).not.toMatch(/\p{Script=Han}/u)
    expect(fields(en), zh).toEqual(fields(zh))
  }
  expect(translate('en', '{0}通过后才会写入 {1}，失败或超时时目标分支保持原状。', 'Checks', '$&{0}'))
    .toContain('Write to $&{0} only after Checks pass')
})

it('keeps system formatting by default and uses English when selected', () => {
  expect(formatLocale()).toBeUndefined()
  try {
    setDisplayLocale('en')
    expect(formatLocale()).toBe('en')
  } finally {
    setDisplayLocale('zh-CN')
  }
})
