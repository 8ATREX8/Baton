import { msg } from '../../shared/locale'
import { useState, type ReactNode } from 'react'
import type { ConnectionProtocol } from '../../shared/types'

export const protocolNames: Record<ConnectionProtocol, string> = {
  'codex-cli': 'Codex CLI', 'claude-cli': 'Claude Code CLI', 'antigravity-cli': 'Antigravity CLI', 'gemini-cli': 'Gemini CLI', get 'jsonl-cli'() { return msg('第三方 JSONL CLI') },
  get 'openai-api'() { return msg('OpenAI 兼容 API') }, get 'anthropic-api'() { return msg('Anthropic 兼容 API') }
}

function instructions(): Record<ConnectionProtocol, ReactNode> { return {
  'codex-cli': <>
    <li>{msg("在 PowerShell 运行")} <code>codex --version</code>{msg("。首次安装可用")} <code>npm install -g @openai/codex</code>{msg("，然后重新打开 PowerShell 和 Baton。")}</li>
    <li>{msg("运行")} <code>codex login</code> {msg("完成登录，用")} <code>codex login status</code> {msg("确认当前账号。Baton 会使用这份 CLI 登录状态。")}</li>
    <li>{msg("编辑「Codex」连接，启动程序选「本机默认（PATH）」。若找不到命令，用")} <code>where.exe codex</code> {msg("核对安装位置。指定程序时可填写 CLI 的 .exe 完整路径。")}</li>
  </>,
  'claude-cli': <>
    <li>{msg("在 PowerShell 运行")} <code>claude --version</code>{msg("。首次安装可用")} <code>winget install Anthropic.ClaudeCode</code>{msg("，然后重新打开 PowerShell 和 Baton。")}</li>
    <li>{msg("运行")} <code>claude auth login</code> {msg("完成登录，用")} <code>claude auth status</code> {msg("核对账号。以后 Baton 左下角显示「需要登录」时，可直接点击重新登录。")}</li>
    <li>{msg("编辑「Claude」连接，启动程序选「本机默认（PATH）」。若找不到命令，用")} <code>where.exe claude</code> {msg("核对安装位置。模型列表会显示这份 CLI 提供的名称或别名。")}</li>
  </>,
  'antigravity-cli': <>
    <li>{msg("在 PowerShell 中运行")} <code>agy</code>{msg("，使用 Google 账号完成 Antigravity 登录。终端运行")} <code>agy models</code> {msg("可以查看账号可用的模型及推理档。")}</li>
    <li>{msg("点「连接 Antigravity CLI」和「自动获取模型」。这条连接的厂商预填为 Google，请勾选 Google 的模型。使用其他厂商时，可按实际厂商另建连接。")}</li>
    <li>{msg("保存后在「新对话 → 聊天」先选 Antigravity 模型，有推理档时再选强度。发送「你好」验证实际回复。")}</li>
    <li>{msg("要验证读文件，可让模型概括当前项目已提交的 README。Baton 在后台运行 CLI，需要弹窗确认的命令会被拒绝。项目以外的日志可以粘贴到对话，或加入当前项目并提交。")}</li>
  </>,
  'gemini-cli': <>
    <li>{msg("自 2026 年 6 月 18 日起，Google 已停止为个人免费账号以及 Google AI Pro、Ultra 订阅提供原 Gemini CLI 推理服务。请在「模型连接」点「连接 Antigravity CLI」迁移。")}</li>
    <li>{msg("持 Gemini Code Assist Standard 或 Enterprise 组织许可的用户可继续使用原 Gemini CLI。用")} <code>gemini</code> {msg("完成组织账号登录，点「自动获取模型」读取原 CLI 的目录。")}</li>
    <li>{msg("遇到目录信任提示时，在 Gemini CLI 中分别信任当前项目和它在")} <code>%APPDATA%\baton\worktrees</code> {msg("下专用的「项目名-哈希」文件夹。之后同一项目的任务可复用这项设置。")}</li>
  </>,
  'jsonl-cli': <>
    <li>{msg("在「新增连接」选择「本地 CLI」和「第三方 JSONL CLI」。填入支持 Baton JSONL 协议的程序。JavaScript 适配器可将")} <code>node.exe</code> {msg("设为程序，脚本的绝对路径写在启动参数第一行。")}</li>
    <li>{msg("启动参数每行一个，含空格的路径直接填写。查询目录时，程序从标准输入收到")} <code>{'{"type":"models"}'}</code>{msg("，应在标准输出返回一行")} <code>{'{"type":"models","models":[{"id":"my-model"}]}'}</code>{msg("。")}</li>
    <li>{msg("运行时程序在任务工作树中收到")} <code>run</code> {msg("请求，需要遵守")} <code>read-only</code> {msg("或")} <code>workspace-write</code> {msg("模式，完成后发出")} <code>result</code>{msg("。原厂工具只支持交互对话时，需要先接一层协议适配器。")}</li>
    <li>{msg("要在侧栏显示套餐余量，适配器可在任务期间输出")} <code>{msg('{"type":"quota","windows":[{"name":"每日","utilization":0.25}]}')}</code>{msg("。这里表示已用 25%，剩余 75%。")}</li>
    <li>{msg("若适配器确认已进入额外付费额度，可输出")} <code>{'{"type":"quota","overage":true}'}</code>{msg("。启用自动避开后，该连接会暂停一小时。")}</li>
  </>,
  'openai-api': <>
    <li>{msg("选择「API」和「OpenAI 兼容 API」。OpenAI 官方基础地址填")} <code>https://api.openai.com/v1</code>{msg("。使用网关或本地服务时，填写该服务文档给出的基础地址和版本前缀。")}</li>
    <li>{msg("将服务签发的密钥填入「API Key」。Baton 会添加 Bearer 认证，通过")} <code>GET /models</code> {msg("获取模型，通过")} <code>POST /chat/completions</code> {msg("运行任务。请选支持 Chat Completions 和工具调用的文本模型。")}</li>
  </>,
  'anthropic-api': <>
    <li>{msg("选择「API」和「Anthropic 兼容 API」。Anthropic 官方基础地址填")} <code>https://api.anthropic.com/v1</code>{msg("。兼容服务使用供应商给出的基础地址和版本前缀。")}</li>
    <li>{msg("将服务签发的密钥填入「API Key」。Baton 会添加")} <code>x-api-key</code> {msg("和版本请求头，通过")} <code>GET /models</code> {msg("获取模型，通过")} <code>POST /messages</code> {msg("运行任务。请选支持 Messages 和工具调用的文本模型。")}</li>
  </>
}

}
export default function ConnectionGuide({ protocol }: { protocol?: ConnectionProtocol }) {
  const [choice, setChoice] = useState<ConnectionProtocol>('codex-cli')
  const current = protocol ?? choice
  return <details className="connection-guide">
    <summary>{protocol ? protocolNames[protocol] + msg(' 连接教程') : msg('CLI 与 API 连接教程')}</summary>
    <div className="connection-guide-body">
      {!protocol && <label>{msg("查看协议")}<select value={choice} onChange={e => setChoice(e.target.value as ConnectionProtocol)}>
        {(Object.keys(protocolNames) as ConnectionProtocol[]).map(id => <option key={id} value={id}>{protocolNames[id]}</option>)}
      </select></label>}
      <ol>{instructions()[current]}
        <li>{msg("填好接口信息后点「自动获取模型」，补齐连接名称和厂商标识后保存。到「模型设置」启用模型及推理档，目录缺少的模型可在那边手动添加；需要自动派单时单独打开开关。")}</li>
      </ol>
      {['codex-cli','claude-cli','antigravity-cli'].includes(current) && <p><strong>{msg("查看套餐额度")}</strong>{msg("点左下角的连接名称，查看各周期的剩余比例和重置时间。旁边的刷新按钮会通过本机 CLI 查询最新读数，查询不消耗模型 token。")}</p>}
      {current === 'codex-cli' && <p><strong>{msg("Windows 命令启动失败")}</strong>{msg("若出现")} <code>registered Core launch requires an installed app</code>{msg("，重开新版 Baton，用原连接做下面的写入验证。要单独检查执行器，在测试项目的 PowerShell 中运行")} <code>codex sandbox --include-managed-config --permission-profile :workspace -- cmd.exe /d /c echo BATON_OK</code>{msg("。看到")} <code>BATON_OK</code> {msg("就表示命令已在沙箱内运行。旧版本可用")} <code>codex sandbox --help</code> {msg("查看支持的参数。")}</p>}
      {current.endsWith('-api') && <p><strong>{msg("请求报错")}</strong>{msg("401/403 时核对密钥与模型权限。404 时核对基础地址，Baton 会自动追加接口路径。本机免认证服务可留空密钥，使用如")} <code>http://127.0.0.1:8000/v1</code> {msg("的地址。")}</p>}
      <p><strong>{msg("验证连接")}</strong>{msg("在「新对话 → 聊天」选择这条连接的模型并发送消息，可检查聊天回复。要验证文件写入，请在测试项目选择「自动派活」及这条连接的派单规则，发送“新建 baton-check.txt，写入 hello”。在「工作台 → 任务」核对实际执行模型，在「改动」查看结果。这些调用会使用模型额度。")}</p>
    </div>
  </details>
}
