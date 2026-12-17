export const claudeLoginRequired = 'Claude 需要重新登录'

export function isClaudeLoginError(message: string): boolean {
  if (/invalid (?:x-)?api[-_ ]key/i.test(message)) return false
  return message === claudeLoginRequired ||
    /\b(?:OAuth (?:session|token) (?:has )?expired|authentication[_ -](?:failed|error)|not logged in|please (?:run|use) [`'"]?\/login)\b/i.test(message)
}
