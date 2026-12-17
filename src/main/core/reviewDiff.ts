import type { DiffFile } from '../../shared/types'

export type ReviewDiff = {
  kind: 'none' | 'line-endings-only' | 'content'
  evidence: string
}

/** Parse Git's --raw --numstat -z -p output. All three sections use the same file order. */
export function parseGitDiff(output: string): DiffFile[] {
  // With -z Git can emit just the section separator when the diff ignores every change.
  if (!output || output === '\0') return []
  const boundary = output.indexOf('\0\0diff --git ')
  if (boundary < 0) throw new Error('无法解析 Git 差异记录')
  const records = output.slice(0, boundary).split('\0')
  const patches = output.slice(boundary + 2).split(/^(?=diff --git )/m)
  const files: DiffFile[] = []
  let i = 0
  let patchIndex = 0
  while (records[i]?.startsWith(':')) {
    const code = records[i++].split(' ').at(-1)![0]
    if (code === 'R') i++ // The next name is the rename destination.
    const path = records[i++]
    const status = code === 'A' || code === 'D' || code === 'R' ? code : 'M'
    let patch = patches[patchIndex++]
    if (code === 'T') patch += patches[patchIndex++] // Type changes have deletion and creation patches.
    files.push({ path, status, additions: 0, deletions: 0, patch })
  }
  for (const file of files) {
    const [added, deleted] = records[i++].split('\t', 2)
    if (file.status === 'R') i += 2 // NUL-separated source and destination in numstat.
    if (added === '-') file.patch = '(binary)'
    else {
      file.additions = Number(added)
      file.deletions = Number(deleted)
    }
  }
  return files
}

// A no-newline marker belongs to the preceding hunk line. A context marker applies to both sides.
function finalNewlineChange(patch: string): string {
  const oldMissing = /^-[^\n]*\n\\ /m.test(patch)
  const newMissing = /^\+[^\n]*\n\\ /m.test(patch)
  if (oldMissing === newMissing) return ''
  return oldMissing ? '文件末尾新增换行' : '文件末尾移除换行'
}

/** Both diffs must describe the same trees. Git supplies the hunk alignment, stats and binary detection. */
export function reviewDiff(raw: DiffFile[], ignoringCr: DiffFile[]): ReviewDiff {
  if (!raw.length) return { kind: 'none', evidence: '无实际文件差异。' }
  const normalized = new Map(ignoringCr.map(file => [file.path, file]))
  const evidence: string[] = []
  for (const file of raw) {
    const patch = file.patch.includes('\r\n') ? normalized.get(file.path)?.patch : file.patch
    if (patch === '(binary)') {
      evidence.push(`${file.status} ${JSON.stringify(file.path)} (binary)`)
    } else if (patch) {
      // A CR before Git's no-newline marker is a byte in the last line, not part of a CRLF.
      evidence.push(patch.replace(/\r\n(?!\\ )/g, '\n'))
    }
    // --ignore-cr-at-eol can also hide an added or removed final LF in an otherwise identical line.
    if (patch !== file.patch) {
      const ending = finalNewlineChange(file.patch)
      if (ending && ending !== finalNewlineChange(patch ?? '')) {
        evidence.push(`${JSON.stringify(file.path)}：${ending}。`)
      }
    }
  }
  return evidence.length ? { kind: 'content', evidence: evidence.join('\n') } :
    { kind: 'line-endings-only', evidence: '仅有 CRLF/LF 行尾变化。' }
}
