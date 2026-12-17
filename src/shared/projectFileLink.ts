export interface ProjectFileLink { path: string; startLine?: number; endLine?: number }

/** Accept literal repository paths only. The workbench separately enforces its filesystem boundary. */
export function projectFileLink(target: string): ProjectFileLink | undefined {
  if (!target || target !== target.trim() || /[\\:%?*"<>\x00-\x1f\x7f|]/.test(target)) return
  const [path, anchor, extra] = target.replace(/^\.\//,'').split('#')
  if (extra !== undefined || path.split('/').some(part => !part || /[. ]$/.test(part) ||
    /^\.git$/i.test(part) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) return
  if (anchor === undefined) return {path}
  const lines = /^L([1-9]\d*)(?:-L([1-9]\d*))?$/.exec(anchor)
  if (!lines) return
  const startLine = Number(lines[1]), endLine = Number(lines[2] ?? lines[1])
  if (!Number.isSafeInteger(endLine) || endLine < startLine) return
  return {path, startLine, endLine}
}
