# 贡献指南（Contributing to Baton）


---

## 核心工程原则

Baton 是一款坚持**轻量、可控、可审查**的桌面多模型 AI 编程编排器，所有改动都应守住以下底线：

1. **轻量克制**：避免引入重型 UI 框架或非必要运行时依赖（当前渲染层仅使用 React 19 + 原生 CSS 语义变量，按需保留 KaTeX / Mermaid 富渲染能力）。
2. **守护安全与隔离边界**：
   - 不削弱 Git Worktree 物理隔离、内存三方预演合并与合并前全量检查；
   - 不绕过命令沙盒默认断网与主进程 SSRF 校验；
   - API Key 仅通过 Electron `safeStorage` 加密存储，凭据绝不进入模型上下文、日志或仓库提交。
3. **语义主题合规**：所有界面样式必须使用 `src/renderer/src/styles.css` 中的语义 token（严禁硬编码颜色值），同时兼容 `静谧灰蓝` / `经典靛紫` / `暖纸` 三套配色与浅色/深色模式，并确保 `themeContrast.test.ts` 通过。
4. **向后兼容**：改动共享配置、连接格式或历史记录结构时，保持已有用户数据可平滑读取与编辑，不破坏既有 CLI / API 连接行为。

---

## 本地开发环境

### 环境前提

- **系统**：Windows（当前主目标平台；PowerShell 5.1+）
- **工具**：[Git](https://git-scm.com/) 与 [Node.js](https://nodejs.org/)（建议使用仓库当前兼容的 LTS / 24.x 版本）

### 安装与启动

```powershell
# 安装依赖
npm.cmd ci

# 启动开发模式（Electron + Vite 热更新）
npm.cmd run dev
```

如需与日常数据完全隔离，可通过 `BATON_DATA_DIR` 指定独立临时数据目录：

```powershell
$env:BATON_DATA_DIR = "C:\temp\sample-profile"
npm.cmd run dev
```

退出调试后可执行 `Remove-Item Env:BATON_DATA_DIR` 恢复默认目录。

---

## 分支、测试与提交流程

### 1. 创建功能分支

请从最新主开发分支 `main` 拉取新分支：

```powershell
git fetch origin
git checkout main
git merge --ff-only origin/main
git checkout -b feat/your-topic
```

### 2. 测试分层与验收命令

在 Windows PowerShell 中逐条运行与改动范围匹配的检查：

```powershell
npm.cmd run typecheck          # TypeScript 静态类型检查
npm.cmd run check:oss          # 开源卫生与文档链接检查
npm.cmd run test:unit          # 纯单元测试（使用隔离临时目录，不启动外部进程）
npm.cmd run test:ui            # 渲染层 DOM 交互与主题对比度测试
npm.cmd run test:integration   # 启动真实 Git / Node / 子进程的集成测试
npm.cmd test                   # 全量测试套件
npx.cmd electron-vite build    # 生产构建（main / preload / renderer）
```

**测试归类规则**：
- 纯逻辑与 DOM 测试放在 `*.test.ts(x)` / `*.dom.test.tsx`，不得依赖外网或真实模型账号；
- 会实际启动 `git`、`node`、`cmd.exe` 等子进程的用例放在 `*.integration.test.ts(x)`；
- 修复 bug 或新增功能时，请同步补充回归测试覆盖正常路径与边界条件。

### 3. 提交 PR

- 每个 PR 尽量聚焦单一主题，变更说明中列出修改目的、关键文件以及**实际跑过的验收命令与结果**；
- 未覆盖的检查（例如未在真实 Electron 桌面窗口中目检视觉布局）请明确标注为「待验证」，不要省略或默认宣称已验证；

---

## 隐私与安全须知

向 [Baton](https://github.com/8ATREX8/Baton) 的 `main` 分支提交前，运行 `npm.cmd run check:oss` 扫描所有已跟踪文件。漏洞请按 [安全政策](SECURITY.md) 私下报告。

- **切勿提交敏感或个人数据**：不要将 API Key、登录凭据、`%APPDATA%\baton\` 下的本地数据库、个人聊天记录、原始运行日志或备份文件提交到仓库或粘贴在公开 Issue 中。
- 报告问题时请尽量提供**脱敏后的最小复现步骤**、系统版本、Node/Git 版本及脱敏报错信息。

---

## 开源许可

本仓库采用 [MIT License](LICENSE)。向本仓库提交的代码与文档贡献将按同一开源协议发布。
