<div align="center">

简体中文 · [English](./README.en.md)

# Baton

**让 Claude、Codex、Gemini 与各类 API 模型像一支开发小队那样协作，但不把你的主仓库改乱。**

[![CI](https://github.com/8ATREX8/Baton/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/8ATREX8/Baton/actions/workflows/ci.yml)
![Electron](https://img.shields.io/badge/Electron-45-47848F)
![React](https://img.shields.io/badge/React-19-61DAFB)
![TypeScript](https://img.shields.io/badge/TypeScript-7-3178C6)
![SQLite WAL](https://img.shields.io/badge/SQLite-WAL-003B57)
[![MIT](https://img.shields.io/badge/License-MIT-2EA44F)](LICENSE)
![Windows](https://img.shields.io/badge/Windows-x64-0078D4)

[快速开始](#快速开始) · [工作模式](#同一对话中的三种工作模式) · [核心能力](#核心能力) · [模型连接](#协议与一键预设) · [快捷键](#常用快捷键) · [开发与验收](#开发与验收) · [贡献](#贡献与许可)

</div>

## 一眼看懂：Baton 解决什么问题

- **想试改代码，又怕影响手头的工作？** Baton 在独立 Git 工作树里生成候选改动。先看差异和三方合并预演，再决定把哪些子任务合回项目分支。
- **不同模型各有所长？** 同一项目可以混用已登录的 CLI、云端 API 和本地模型，例如让 Codex 实现功能，再请 Claude 审查。
- **不想每次都手动分工？** 用「一键配队」选好班底，让 SOUL 队长拆解需求、指派执行者并安排复核。
- **担心命令联网或泄露凭据？** 命令沙盒默认断网。Baton 用 Electron `safeStorage` 加密保存 API 密钥，由宿主代查远端仓库信息，模型只接收摘要。

```mermaid
flowchart LR
  A[同一对话] --> B[讨论方案]
  B -->|按结论执行| C[队长派单]
  A --> C
  A --> D[单模型聊天]
  D -->|需要修改| E[独立工作树]
  C --> E
  E --> F[审查差异与合并预演]
  F -->|确认合并| G[项目分支]
```

## 同一对话中的三种工作模式

等当前回合结束，在输入框底栏切换模式。比如先讨论缓存方案，再按结论派单，最后用聊天追问某段实现。

| 模式 | 适合做什么 | 执行方式 |
|---|---|---|
| 派单 Dispatch | 跨文件开发、并行任务 | 队长按依赖分工，安排候补、返工和交叉审查。通过的改动汇入集成候选，合并前可运行项目检查。 |
| 聊天 Chat | 问答、逐步修改 | 直接指定一个模型。「计划」只读分析，可写回合在专用工作树累积修改，最后一起审查。 |
| 讨论 Consensus | 比较设计、排查分歧 | 2–3 个模型独立作答，主导模型汇总。可授权读取同一项目快照、点名追问或只重做汇总。讨论本身不改代码。 |

## 核心能力

桌面界面支持简体中文和英文即时切换，设置项也可以用中英文检索。[查看外观设置](#外观设置)

### 1. SOUL 队长点将与一键配队

在「模型设置」里标明模型特长和是否参与自动派单。在派单首页或「设置 → 派单手册（SOUL）」打开「一键配队」，选择队长，按需填写约束，例如「让另一家厂商的模型复核数据库改动」。

留空时，队长按 Summon 默认原则精简分工，优先使用订阅和本地模型，条件允许时留出跨厂商复核席位。附加约束优先于手册和默认原则，但仍受可用模型和计费限制。`api` 和 `unknown` 计费模型默认不勾选，需手动选入。调用队长本身可能产生费用。

可选的联网预检会把缺少备注的模型系列名发给搜索服务，帮助队长补充能力备注。核对预览中的分工、推理档和参考资料，确认应用后才会更新配置。

### 2. 右侧五大工作台与 `/btw` 并发侧问

右侧面板按回合类型显示适用页面，另有「仓库现场」和「记忆简报」两个上下文入口。

| 页面 | 可以做什么 |
|---|---|
| 改动 / 结论 | 用多文件标签对照 Diff，在沙盒里实时预览 `.html`，就地编辑候选分支或还原单个文件。主仓 Git 面板可查看项目状态。讨论时并排比较各方立场与结论。 |
| 进度 | 查看子任务进展，或确认哪些讨论参与者已经答复。 |
| 文件 | 浏览对话文件和项目文件，居中预览图片、文本和表格，用原生 PDF 查看器阅读和下载文档。 |
| 记录 | 回看执行过程和检查输出，定位失败步骤。 |
| 侧问 | 主任务运行时输入 `/btw 为什么要改这个接口？` 发起只读提问。侧问按对话保存，也可划词快速引用或提问。 |

### 3. 连续上下文、排队草稿与原生 `/goal`

- **延续上下文。** 三种模式共享可校正的记忆简报，记录置顶约束和已定决策。默认历史窗口最多 20 轮，共用 48,000 字符的固定预算，优先保留最近三轮，过长时会截取。续接原生 CLI 聊天会话时也会同步简报变化。
- **安排后续消息。** 任务运行时可将消息排队自动发送，也可留在手动草稿箱，拖拽调整顺序。输入 `@` 分区查找文件和历史对话。在支持的模型上，可单独调整下一条消息的推理强度。
- **给出完成条件。** 在聊天或可执行的派单中输入 `/goal 修复登录失败，补回归测试，检查通过后停下`。派单须先在当前项目启用全量检查命令。用 `/goal pause`、`/goal resume`、`/goal cancel` 控制进度。目标不会扩大权限或自动合并。
- **复用工程规范。** 从 `/` 菜单展开内置或其他工具的 `SKILL.md`。项目规则优先读取 `.baton/rules.md`，其次是 `BATON.md`。参见 [Skills 指南](docs/skills.md#来源覆盖与安全范围)。

### 4. 受控联网、仓库现场与花销护栏

- **权限与搜索。** 聊天权限菜单提供「计划」「手动确认」「接受编辑」「自动」四档，联网开关独立保存。开启搜索不会给命令沙盒联网。宿主搜索默认使用 DuckDuckGo Lite，也可配置 Tavily、Brave 或 SearXNG。主进程抓取网页快照时检查地址解析结果和重定向，拦截内网地址以降低 SSRF 风险。
- **仓库现场。** 需要判断分支是否落后时，让宿主代查本地 Git 状态，按需包含远端信息。发送前可预览随消息附带的只读摘要。
- **MCP 服务。** 在设置中添加或停用服务。环境变量检查只返回是否存在的布尔值，缺失时显示预警。Baton 启动 Claude Code 时传入 `--strict-mcp-config`，限制其加载的 MCP 配置。
- **额度与预算。** 用本机登录读取 Codex、Claude 和 Antigravity 的套餐余量。每条连接可设每日美元或 Token 上限。达到上限或缺少受限指标的用量时，后续调用暂停。已发出的并行请求仍可能超限。选模型时可参考 ARC-AGI-2 和 Octathlon 成绩。
- **更新。** 启动时后台查询 GitHub 正式版，成功结果缓存 6 小时，仅提供发布页链接。设置 `BATON_DISABLE_UPDATE_CHECK=1` 可关闭查询。

## 协议与一键预设

七种协议决定 Baton 如何调用模型。八个 API 预设可预填连接参数，仍需按服务要求配置凭据和模型。

| 协议 | 连接方式 | 一键预设 |
|---|---|---|
| `codex-cli` | Codex CLI | — |
| `claude-cli` | Claude Code | — |
| `antigravity-cli` | Antigravity CLI (`agy`) | — |
| `gemini-cli` | Gemini CLI（适用于仍有访问权限的账号） | — |
| `openai-api` | OpenAI Chat Completions | DeepSeek、xAI Grok、OpenAI API、OpenRouter、Kimi / Moonshot、通义千问、本机 Ollama |
| `anthropic-api` | Anthropic Messages | Anthropic API |
| `jsonl-cli` | 第三方 JSONL 命令行程序 | — |

参见[模型连接指南](docs/model_connections.md#支持的协议)、[第三方 JSONL CLI 最小协议](docs/model_connections.md#第三方-jsonl-cli-的最小协议)和 [Skills 用法](docs/skills.md#目标模式goal)。

## 快速开始

在 Windows x64 上安装 [Git](https://git-scm.com/)，准备一个已登录的 CLI 或可用的 API 服务。只用 API 时无需安装模型 CLI。

### Windows 便携包

当前便携包未签名，尚未发布 `.exe` 安装器。[Releases](https://github.com/8ATREX8/Baton/releases) 暂无发布包时，请按下节从源码构建。发布后下载 ZIP 和 `SHA256SUMS.txt`，运行 `Get-FileHash .\Baton-*.zip -Algorithm SHA256` 与清单比对。校验一致后完整解压到可写目录，运行 `Baton.exe`。

### 从 `main` 构建

安装 [Node.js 24](https://nodejs.org/)，在 PowerShell 中运行以下命令。

```powershell
git clone --branch main https://github.com/8ATREX8/Baton.git
Set-Location Baton
npm.cmd ci
npx.cmd electron-vite build
npm.cmd start
```

首次启动后，在设置中添加连接、获取并启用模型。按 `Ctrl+O` 新建项目或打开已有 Git 仓库，确保至少有一次提交。切到聊天，选择「计划」，试着问「项目的入口在哪里？」。

### 外观设置

打开「设置 → 外观」，点击「简体中文」或「English」即可切换，无需重启。无论当前界面使用哪种语言，在设置里搜索“语言”或“language”都能找到这一项。部分后台错误信息会保留原文。

## 常用快捷键

| 快捷键 | 操作 |
|---|---|
| `Ctrl+N` / `Ctrl+K` | 新建对话 / 搜索命令与历史对话 |
| `Ctrl+O` / `Ctrl+B` / `Ctrl+,` | 切换项目 / 切换侧栏 / 打开设置 |
| `Alt+1` 至 `Alt+4` | 切换改动或结论、进度、文件、记录 |
| `Ctrl+Shift+F` / `Ctrl+S` | 切换工作台全屏 / 在编辑器中保存文件 |
| `Shift+Tab` | 在输入框轮换本地权限，保持联网设置 |
| `Enter` / `Shift+Enter` | 发送 / 换行 |
| `Esc` | 关闭浮层或退出工作台全屏。在空的续聊输入框中可停止当前回复并取消排队消息 |

## 开发与验收

Baton 0.1.0 使用 Electron 45.3.4、React 19、TypeScript 7 和 Vitest 5。以下 PowerShell 命令按需单独运行。打包前先完成生产构建。

```powershell
npm.cmd run dev               # 热更新开发
npm.cmd run check:oss         # 仓库卫生与文档链接
npm.cmd run typecheck         # 类型检查
npm.cmd run test:unit         # 隔离临时目录的单元测试
npm.cmd run test:ui           # 渲染层 DOM 交互
npm.cmd run test:integration  # Git 与子进程集成
npm.cmd test                  # 全量测试
npx.cmd electron-vite build   # 生产构建
npm.cmd run package:win       # 在 release/ 生成 Windows x64 ZIP
```

| 目录 | 内容 |
|---|---|
| `src/shared/` | 共享类型、协议能力与权限规则 |
| `src/main/core/` | Git 隔离与合并、网页快照、`agents/` 下的 CLI 和 API 驱动 |
| `src/main/jobs/` | 派单、聊天、讨论、侧问与记忆 |
| `src/main/storage/` | SQLite WAL 存储与恢复 |
| `src/preload/` · `src/renderer/src/` | IPC 桥接与 React 界面 |
| `scripts/` · `docs/` | 构建与测试脚本、使用指南 |

Windows 默认数据目录为 `%APPDATA%\baton\`，保存作业数据库、连接配置、全局 Skills 和隔离工作树。启动前设置 `BATON_DATA_DIR` 可指定独立目录。提交问题报告时请勿附上整个数据目录。

## 后续演进方向

- 探索签名的 Windows 安装包，以及 macOS 和 Linux 的启动器与沙盒适配。
- 扩充社区 Skills 模板，让用户能直观看到派单选择和检查失败的原因。

## 贡献与许可

提交 Issue 或 Pull Request 前请阅读[贡献指南](CONTRIBUTING.md)。安全漏洞请按[安全报告流程](SECURITY.md)私下报告。Baton 采用 [MIT 许可](LICENSE)，随附组件的版权与许可见[第三方声明](THIRD_PARTY_NOTICES.md)。
