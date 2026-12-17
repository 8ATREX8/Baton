import { safeName } from './agents/apiWorkspace'

/** Both scheduling and context hints use canonical project-relative names. */
export function readProjectPaths(raw: unknown, field: 'writePaths' | 'contextPaths'): string[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) throw new Error(field + ' 必须是项目相对路径数组')
  const paths = new Set<string>()
  for (const path of raw) {
    if (typeof path !== 'string' || !path.trim() || /^[\\/]/.test(path)) {
      throw new Error(field + ' 必须填写项目相对路径')
    }
    const parts = path.split(/[\\/]/).filter(part => part && part !== '.')
    if (parts.some(part => !safeName(part))) throw new Error(field + ' 包含无效的项目相对路径：' + path)
    paths.add(parts.join('/') || '.')
  }
  return [...paths]
}

export function readWritePaths(raw: unknown) {
  return readProjectPaths(raw, 'writePaths')
}

/** Inputs are already canonical project-relative paths with platform-appropriate case. */
export function projectPathsOverlap(a: string, b: string): boolean {
  return a === '.' || b === '.' || a === b || a.startsWith(b + '/') || b.startsWith(a + '/')
}
