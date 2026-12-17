import { msg } from './locale'
/** Display names for provider identifiers. Connections keep the lowercase identifier; people see the brand. */
const KNOWN: Record<string, string> = {
  openai: 'OpenAI', anthropic: 'Anthropic', google: 'Google', gemini: 'Google', deepseek: 'DeepSeek', mistral: 'Mistral',
  xai: 'xAI', meta: 'Meta', moonshot: 'Moonshot', kimi: 'Moonshot', get qwen() { return msg('通义千问') }, get alibaba() { return msg('阿里云') }, get zhipu() { return msg('智谱') },
  minimax: 'MiniMax', get baidu() { return msg('百度') }, get bytedance() { return msg('字节跳动') }, get doubao() { return msg('豆包') }, openrouter: 'OpenRouter', get local() { return msg('本机') }
}

type Catalog = Record<string, { provider?: string; connectionName?: string }[]>

/** A known brand, else the name of a connection that uses this provider, else the identifier itself. */
export function providerName(provider: string, options?: Catalog): string {
  if (Object.hasOwn(KNOWN, provider)) return KNOWN[provider]
  for (const rows of Object.values(options ?? {})) {
    const named = rows.find(row => row.provider === provider && row.connectionName)
    if (named) return named.connectionName!
  }
  return provider
}
