// Conversation titles come from the first message. People often start that message with the project's path
// ("C:\workspace\sample app你去读取…"), which then fills the whole title in the sidebar and header.

const MAX = 40
// One path segment: no separator, no whitespace, and no CJK or full-width text, which is where the request begins.
const SEG = String.raw`[^\\/\s"'“”‘’（）\u3000-\u9fff\uff00-\uffef]+`
const LEADING_PATH = new RegExp(String.raw`^["“]?(?:[A-Za-z]:[\\/]|\\\\|~?/)(?:${SEG}(?: ${SEG})*[\\/]?)*["”]?`)
const LEADING_GAP = /^[\s，,。.:：;；、\-—]+/

/** The request without a path the message happens to open with; empty when the line is only a path. */
export function stripLeadingPath(line: string): string {
  const path = LEADING_PATH.exec(line.trim())?.[0]
  if (!path) return line.trim()
  return line.trim().slice(path.length).replace(LEADING_GAP, '').trim()
}

/**
 * The first line that says something, without a leading path, cut to 40 characters.
 * A message that is nothing but a path (or an English request typed straight after one) keeps its first line as is.
 */
export function makeTitle(prompt: string): string {
  const lines = prompt.split(/\r?\n/).map(l => l.trim()).filter(Boolean)
  const first = lines[0] ?? prompt.trim()
  // A first line that is only a path is a preface: the request is on the next line.
  const t = stripLeadingPath(first) || (lines[1] && stripLeadingPath(lines[1])) || first
  return t.length > MAX ? t.slice(0, MAX) + '…' : t
}

/** The title older Baton versions generated, to tell an untouched title from one the person renamed. */
export function legacyTitle(prompt: string): string {
  const t = (prompt.split(/\r?\n/).find(l => l.trim()) ?? prompt).trim()
  return t.length > MAX ? t.slice(0, MAX) + '…' : t
}
