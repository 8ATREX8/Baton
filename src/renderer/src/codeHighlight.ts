/** Lexical colours only. A token always covers an exact substring of the source. */
type Ink = 'keyword' | 'string' | 'number' | 'comment' | 'name' | 'added' | 'removed'
export type HighlightPart = string | { ink: Ink; text: string }
type Rule = [Ink, RegExp]
function lexer(...rules: Rule[]) {
  const regex = new RegExp(rules.map(([, pattern]) => '(' + pattern.source + ')').join('|'), 'gm')
  return { regex, rules }
}
const strings: Rule = ['string', /"(?:\\.|[^"\\\n])*"?|'(?:\\.|[^'\\\n])*'?/]
const numbers: Rule = ['number', /\b(?:0x[\da-fA-F]+|\d+(?:\.\d+)?)\b/]
const comments: Rule = ['comment', /\/\/[^\n]*|\/\*[\s\S]*?\*\/|\/\*[\s\S]*/]
const hash: Rule = ['comment', /#[^\n]*/]
const tags: Rule = ['name', /<\/?[\w:.-]+/]
const js = lexer(comments, strings, ['string', /`(?:\\.|[^`\\])*`?/], tags, ['keyword',
  /\b(?:as|async|await|break|case|catch|class|const|constructor|continue|default|delete|do|else|enum|export|extends|false|finally|for|from|function|if|implements|import|in|instanceof|interface|let|new|null|of|private|readonly|return|static|string|switch|throw|true|try|type|typeof|undefined|var|void|while|yield)\b/], numbers)
const shell = lexer(strings, hash, ['name', /\$(?:\{[^}\n]+\}|[\w:]+)|\b[A-Z][a-z]+-[A-Za-z]+/],
  ['keyword', /\b(?:if|then|else|elif|fi|for|in|do|done|case|esac|while|function|return|export|echo|set|foreach|param|switch|try|catch|throw|exit)\b/], numbers)
const markup = lexer(['comment', /<!--[\s\S]*?-->|<!--[\s\S]*/], strings, tags, ['name', /(?<![\w:-])[\w:-]+(?=[ \t]*=)/])
const lexers: Record<string, ReturnType<typeof lexer>> = {
  js, jsx: js, javascript: js, mjs: js, cjs: js, ts: js, tsx: js, typescript: js, mts: js, cts: js,
  json: lexer(['name', /"(?:\\.|[^"\\\n])*"(?=\s*:)/], strings, ['keyword', /\b(?:true|false|null)\b/], numbers),
  bash: shell, sh: shell, shell, zsh: shell, powershell: shell, ps1: shell, pwsh: shell,
  python: lexer(hash, strings, ['keyword', /\b(?:and|as|assert|async|await|break|class|continue|def|del|elif|else|except|False|finally|for|from|if|import|in|is|lambda|match|None|not|or|pass|raise|return|True|try|while|with|yield)\b/], numbers),
  css: lexer(['comment', /\/\*[\s\S]*?\*\/|\/\*[\s\S]*/], strings, ['number', /#[\da-fA-F]{3,8}\b/], ['name', /(?<![\w-])[\w-]+(?=[ \t]*:)|[.#][\w-]+/], numbers),
  html: markup, htm: markup, xml: markup, svg: markup,
  diff: lexer(['keyword', /^@@[^\n]*/], ['added', /^\+[^\n]*/], ['removed', /^-[^\n]*/]),
  sql: lexer(['comment', /--[^\n]*|\/\*[\s\S]*?\*\/|\/\*[\s\S]*/], strings, ['keyword', /\b(?:select|from|where|join|left|right|on|as|and|or|order|group|by|limit|insert|update|delete|create|table|into|values|null|not|set|distinct|having|with)\b/], numbers),
  yaml: lexer(hash, strings, ['name', /^[ \t]*[\w.-]+(?=[ \t]*:)/], ['keyword', /\b(?:true|false|null)\b/], numbers),
  markdown: lexer(['keyword', /^ {0,3}#{1,6}(?= )|^[ \t]*[-*+](?= )/], ['string', /`+[^`\n]*`+|\*\*[^*\n]+\*\*/], ['name', /\[[^\]\n]*\]\([^\n)]*\)/])
}
lexers.py = lexers.python
lexers.md = lexers.markdown
lexers.patch = lexers.diff
lexers.scss = lexers.css
lexers.less = lexers.css
lexers.yml = lexers.yaml
lexers.sql.regex = new RegExp(lexers.sql.regex.source, 'gim')

/** Maps a file path to a lexer key by its final extension, or empty string if none. */
export function langForPath(path: string): string {
  const base = path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1)
  const dot = base.lastIndexOf('.')
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : ''
}

export function highlight(code: string, lang: string): HighlightPart[] {
  const grammar = Object.hasOwn(lexers, lang.toLowerCase()) ? lexers[lang.toLowerCase()] : undefined
  if (!grammar || code.length > 120_000) return [code]
  const parts: HighlightPart[] = []
  let end = 0
  for (const match of code.matchAll(grammar.regex)) {
    if (parts.length >= 6000) break
    if (match.index > end) parts.push(code.slice(end, match.index))
    const index = match.slice(1).findIndex(group => group !== undefined)
    parts.push({ ink: grammar.rules[index][0], text: match[0] })
    end = match.index + match[0].length
  }
  if (end < code.length) parts.push(code.slice(end))
  return parts
}

/** Splits highlighted tokens into per-line arrays while keeping multi-line token colours intact. */
export function highlightLines(code: string, lang: string): HighlightPart[][] {
  const out: HighlightPart[][] = [[]]
  for (const part of highlight(code, lang)) {
    const raw = typeof part === 'string' ? part : part.text
    const pieces = raw.split(/\r?\n/)
    for (let i = 0; i < pieces.length; i++) {
      if (i > 0) out.push([])
      if (pieces[i]) out[out.length - 1].push(typeof part === 'string' ? pieces[i] : { ink: part.ink, text: pieces[i] })
    }
  }
  return out
}
