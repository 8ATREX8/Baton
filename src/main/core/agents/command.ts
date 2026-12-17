import { existsSync, readFileSync } from 'node:fs'
import { delimiter, extname, isAbsolute, join, resolve } from 'node:path'
import type { ModelConnection } from '../../../shared/types'
import { ModelError } from './failure'
import { checkAntigravityLogin } from './antigravity'

import { protocolCapabilities, type DriverCapabilities, type NativeAgent } from '../../../shared/protocolCapabilities'
export type { NativeAgent } from '../../../shared/protocolCapabilities'
const packages = { claude: '@anthropic-ai/claude-code', codex: '@openai/codex', gemini: '@google/gemini-cli' }

// Windows worker threads receive a case-sensitive copy of the parent's environment.
function windowsEnv(name: 'PATH' | 'LOCALAPPDATA'): string | undefined {
  if (process.env[name] !== undefined) return process.env[name]
  const key = Object.keys(process.env).find(key => key.toUpperCase() === name)
  return key === undefined ? undefined : process.env[key]
}

/** Baton starts an independent CLI. The registered Core launch identity belongs to the desktop host. */
export function cliEnvironment(agent: NativeAgent | undefined): NodeJS.ProcessEnv | undefined {
  if (agent === 'antigravity') {
    checkAntigravityLogin()
    const excluded = new Set(['AGY_ADC_AUTH', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GEMINI_BASE_URL',
      'GOOGLE_GENAI_USE_VERTEXAI', 'GOOGLE_CLOUD_ACCESS_TOKEN', 'GOOGLE_APPLICATION_CREDENTIALS'])
    return Object.fromEntries(Object.entries(process.env).filter(([key]) => !excluded.has(key.toUpperCase())))
  }
  if (agent === 'gemini') {
    // Empty values also keep the CLI's dotenv loader from importing a project key or an external access token.
    const env = { ...process.env }
    const accountEnv: Record<string, string> = {
      GOOGLE_GENAI_USE_GCA:'true', GEMINI_API_KEY:'', GOOGLE_API_KEY:'', GOOGLE_GENAI_USE_VERTEXAI:'',
      GOOGLE_CLOUD_ACCESS_TOKEN:'', GOOGLE_APPLICATION_CREDENTIALS:'', GEMINI_CLI_AUTH_OVERRIDE:'',
      GOOGLE_GEMINI_BASE_URL:'', GEMINI_CLI_USE_COMPUTE_ADC:''
    }
    for (const key of Object.keys(env)) if (Object.hasOwn(accountEnv,key.toUpperCase())) delete env[key]
    return { ...env, ...accountEnv }
  }
  const marker = 'CODEX_WINDOWS_REGISTERED_CORE'
  if (agent !== 'codex' || process.platform !== 'win32' || process.env[marker] === undefined) return undefined
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== marker))
}

/** Always spawn an executable with argv. Never interpolate fields into a shell command. */
export function command(agent: NativeAgent | undefined, args: string[], connection?: Pick<ModelConnection, 'executable' | 'args'>,
  capabilities: DriverCapabilities | undefined = agent && protocolCapabilities[`${agent}-cli`]) {
  const reserved = capabilities?.reservedArgs
  if (reserved && connection?.args?.some(arg => arg === '--' || reserved.test(arg))) {
    throw new ModelError('protocol', agent === 'antigravity'
      ? 'Antigravity 连接的额外选项不能覆盖 Baton 的认证、工作区或任务协议。'
      : (agent ?? 'CLI') + ' 连接的额外选项不能覆盖 Baton 的权限、沙箱或工具协议。')
  }
  const argv = [...connection?.args ?? [], ...args]
  if (connection?.executable) {
    if (process.platform === 'win32' && /\.(cmd|bat|ps1)$/i.test(connection.executable))
      throw new ModelError('protocol', '请选择 CLI 的 .exe，或指定 node.exe 并把 CLI 入口脚本作为首个参数')
    return { file: connection.executable, args: argv }
  }
  if (!agent) throw new ModelError('protocol', '该连接需要指定 CLI 程序')
  const name = agent === 'antigravity' ? 'agy' : agent
  if (process.platform !== 'win32') return { file: name, args: argv }
  const dirs = (windowsEnv('PATH') ?? '').split(delimiter).map(dir => dir.replace(/^"|"$/g, '')).filter(isAbsolute)
  if (agent === 'antigravity') {
    const localAppData = windowsEnv('LOCALAPPDATA')
    if (localAppData) dirs.push(join(localAppData, 'agy', 'bin'))
    const exe = dirs.map(dir => join(dir, 'agy.exe')).find(path => existsSync(path))
    if (!exe) throw new ModelError('launch', '找不到 agy.exe，请在模型连接中选择已安装的 Antigravity CLI。')
    return { file: exe, args: argv }
  }
  for (const dir of dirs) {
    const exe = join(dir, agent + '.exe')
    if (existsSync(exe)) return { file: exe, args: argv }
    if (!existsSync(join(dir, agent + '.cmd')) && !existsSync(join(dir, agent + '.ps1'))) continue
    const pkg = join(dir, 'node_modules', packages[agent])
    let bin
    try { ({bin} = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8'))) }
    catch { throw new ModelError('launch', '无法读取本机 ' + agent + ' 的安装信息：' + pkg) }
    const entry = resolve(pkg, typeof bin === 'string' ? bin : bin[agent])
    if (extname(entry).toLowerCase() === '.exe') return { file: entry, args: argv }
    const node = [dir, ...dirs].map(path => join(path, 'node.exe')).find(path => existsSync(path))
    if (!node) throw new ModelError('launch', '找不到 node.exe')
    return { file: node, args: [entry, ...argv] }
  }
  throw new ModelError('launch', '找不到命令 ' + agent)
}
