import { msg } from './locale'
import type { PromptTemplate } from './types'

export const permissionCommands = { get plan() { return msg('切换到计划模式') }, get auto() { return msg('切换到自动模式') }, get ask() { return msg('切换到手动确认') } } as const

export function validTemplates(value: unknown): PromptTemplate[] {
  if (!Array.isArray(value)) return []
  const result: PromptTemplate[] = []
  const triggers = new Set([...Object.keys(permissionCommands), 'clear'])
  const ids = new Set<string>()
  for (const item of value) {
    if (!item || typeof item.id !== 'string' || !item.id.trim() || ids.has(item.id) ||
        typeof item.trigger !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(item.trigger) || triggers.has(item.trigger) ||
        typeof item.title !== 'string' || !item.title.trim() || typeof item.content !== 'string' || !item.content.trim()) continue
    const { id, trigger, title, content } = item
    ids.add(id)
    triggers.add(trigger)
    result.push({ id, trigger, title, content })
  }
  return result
}
