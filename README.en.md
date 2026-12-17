<div align="center">

[Simplified Chinese](./README.md) · English

# Baton

**Bring Claude, Codex, Gemini and API models together as a development team while keeping your main working tree clean.**

[![CI](https://github.com/8ATREX8/Baton/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/8ATREX8/Baton/actions/workflows/ci.yml)
![Electron](https://img.shields.io/badge/Electron-45-47848F)
![React](https://img.shields.io/badge/React-19-61DAFB)
![TypeScript](https://img.shields.io/badge/TypeScript-7-3178C6)
![SQLite WAL](https://img.shields.io/badge/SQLite-WAL-003B57)
[![MIT](https://img.shields.io/badge/License-MIT-2EA44F)](LICENSE)
![Windows](https://img.shields.io/badge/Windows-x64-0078D4)

[Quick start](#quick-start) · [Modes](#three-modes-in-one-conversation) · [Features](#key-features) · [Connections](#protocols-and-presets) · [Shortcuts](#keyboard-shortcuts) · [Development](#development-and-testing) · [Contribute](#contributing-and-license)

</div>

## What does Baton solve?

- **Want to try a change without disturbing work in progress?** Baton prepares changes in separate Git worktrees. Review the diff and three-way merge preview, then choose which subtasks to merge into your project branch.
- **Prefer different models for different jobs?** Mix signed-in CLIs, cloud APIs and local models in one project. Have Codex implement a feature and Claude review it.
- **Tired of assigning every task by hand?** Pick a roster with the One-Click Team Builder. The SOUL captain breaks down the request, assigns work and arranges reviews.
- **Concerned about network access and credentials?** The command sandbox runs offline by default. Baton encrypts stored API keys with Electron `safeStorage`. The host queries remote repository metadata and gives the model a summary.

```mermaid
flowchart LR
  A[Conversation] --> B[Discuss options]
  B -->|Act on conclusion| C[Dispatch tasks]
  A --> C
  A --> D[Chat with one model]
  D -->|Edits requested| E[Isolated worktrees]
  C --> E
  E --> F[Review diff and merge preview]
  F -->|Confirm merge| G[Project branch]
```

## Three modes in one conversation

Switch modes below the composer between turns. For example, compare caching strategies, dispatch the agreed plan, then ask about a particular implementation detail in chat.

| Mode | Best for | How it works |
|---|---|---|
| Dispatch | Multi-file changes and parallel tasks | The captain schedules work by dependency, assigns backups and coordinates retries and cross-reviews. Accepted changes form an integration candidate for project checks before merging. |
| Chat | Questions and incremental edits | Choose one model. Plan mode uses a read-only snapshot. Writable turns accumulate changes in a dedicated worktree for review together. |
| Consensus | Comparing designs and resolving disagreements | Two or three models answer independently and a lead synthesizes their views. Grant access to a shared read-only snapshot, ask one participant a follow-up or rerun just the synthesis. |

## Key features

Switch the desktop interface instantly between Simplified Chinese and English. Search settings in either language. [See Appearance settings](#appearance-settings)

### 1. The SOUL captain and One-Click Team Builder

In model settings, describe each model's strengths and decide whether it can take automatic assignments. Open the One-Click Team Builder from Dispatch or the SOUL playbook in Settings. Choose a captain and add constraints such as “Use a different provider to review database changes.”

Leave constraints blank to use Summon's defaults. The captain favors a small team of subscription and local models, with an independent reviewer from another provider when possible. Your constraints take priority over the playbook and defaults, subject to availability and billing restrictions. Models labeled `api` or `unknown` require manual selection. Calling the captain may itself incur charges.

An optional web lookup sends model family names to the search service to help fill gaps in capability notes. Review the proposed roles, reasoning levels and sources. Baton saves the configuration only when you apply it.

### 2. Five workbench views and parallel questions with `/btw`

The right panel shows the views relevant to the current turn, plus access to repository context and the memory brief.

| View | What you can do |
|---|---|
| Changes / Conclusion | Compare diffs across tabs, preview `.html` live in a sandbox, edit candidate files in place or revert one file. Check project status in the Git panel. In Consensus, compare positions side by side with the conclusion. |
| Progress | Track subtasks or see which participants have answered. |
| Files | Browse conversation and project files. Preview images, text and tables in a centered viewer, or read and download PDFs with the native viewer. |
| Records | Inspect execution logs and check output to locate a failed step. |
| Side questions | Ask `/btw Why change this interface?` while the main task runs. Read-only exchanges stay with the conversation. Select text to quote it or ask about it. |

### 3. Conversation memory, queued drafts and native `/goal`

- **Keep decisions in scope.** All three modes share an editable memory brief with pinned constraints and decisions. The default history window holds up to 20 turns within a fixed 48,000-character budget. The latest three turns take priority and may still be shortened. Resumed native CLI chats receive updates to the brief.
- **Plan follow-ups.** While a task runs, queue messages for automatic delivery or keep drafts for manual sending. Drag to reorder. Type `@` to search files and past conversations in separate groups. On supported models, set reasoning effort for the next message independently.
- **Define when to stop.** In Chat or a write-enabled Dispatch, try `/goal Fix sign-in, add a regression test and stop when checks pass`. For Dispatch, configure and enable the project's full check command first. Use `/goal pause`, `/goal resume` or `/goal cancel` to manage progress. Goals never grant extra permissions or merge automatically.
- **Reuse project conventions.** The `/` menu expands built-in skills and `SKILL.md` files from other tools. For project rules, Baton looks for `.baton/rules.md` first, then `BATON.md`. See the [Skills guide](docs/skills.md).

### 4. Web access, repository context and spending limits

- **Permissions and search.** Chat offers Plan, Ask, Accept Edits and Auto. Baton saves the web setting separately. Enabling search leaves the command sandbox offline. Host search defaults to DuckDuckGo Lite and also supports Tavily, Brave and SearXNG. For web snapshots, the main process checks resolved addresses and redirects, blocking private destinations to reduce SSRF risk.
- **Repository context.** To find out whether a branch is behind, ask the host to inspect local Git state and optionally include remote information. Preview the read-only summary before attaching it to a message.
- **MCP servers.** Add or disable servers in Settings. Environment checks return only presence flags and warn about missing variables. Baton launches Claude Code with `--strict-mcp-config` to restrict which MCP configurations it loads.
- **Quota and budgets.** Check remaining Codex, Claude and Antigravity plan allowances using local sign-ins. Set daily USD or token limits per connection. Baton pauses further calls when a limit is reached or required usage data is missing. Requests already in flight can still exceed the cap. Compare ARC-AGI-2 and Octathlon results when choosing models.
- **Updates.** Baton silently checks GitHub for stable releases at startup, caches successful checks for six hours and offers a release link. Set `BATON_DISABLE_UPDATE_CHECK=1` to disable checks.

## Protocols and presets

Seven protocols define how Baton calls models. Eight API presets fill in connection details. Supply credentials and select models as required by the service.

| Protocol | Connection | Presets |
|---|---|---|
| `codex-cli` | Codex CLI | — |
| `claude-cli` | Claude Code | — |
| `antigravity-cli` | Antigravity CLI (`agy`) | — |
| `gemini-cli` | Gemini CLI for accounts that retain access | — |
| `openai-api` | OpenAI Chat Completions | DeepSeek, xAI Grok, OpenAI API, OpenRouter, Kimi / Moonshot, Qwen, local Ollama |
| `anthropic-api` | Anthropic Messages | Anthropic API |
| `jsonl-cli` | Custom JSONL command-line tools | — |

See the [model connection guide](docs/model_connections.md) for setup and the JSONL contract, and the [Skills guide](docs/skills.md) for commands and imports. Both guides are in Chinese.

## Quick start

Install [Git](https://git-scm.com/) on Windows x64 and have a signed-in CLI or an API endpoint ready. An API-only setup needs no model CLI.

### Windows portable build

The portable build is unsigned. No `.exe` installer has been released. If [Releases](https://github.com/8ATREX8/Baton/releases) has no package yet, build from source below. Once available, download the ZIP and `SHA256SUMS.txt`. Compare `Get-FileHash .\Baton-*.zip -Algorithm SHA256` with the manifest. If it matches, extract the entire archive to a writable folder and run `Baton.exe`.

### Build from `main`

Install [Node.js 24](https://nodejs.org/) and run these commands in PowerShell.

```powershell
git clone --branch main https://github.com/8ATREX8/Baton.git
Set-Location Baton
npm.cmd ci
npx.cmd electron-vite build
npm.cmd start
```

On first launch, add a connection in Settings, fetch the model list and enable a model. Press `Ctrl+O` to create a project or open a Git repository with at least one commit. Switch to Chat, choose Plan and ask “Where is the entry point for this project?”

### Appearance settings

Open **Settings → Appearance** and select **Simplified Chinese** or **English**. The change takes effect immediately, without a restart. Search for “language” or its Chinese equivalent in either interface to find this setting. Some backend errors retain their original wording.

## Keyboard shortcuts

| Keys | Action |
|---|---|
| `Ctrl+N` / `Ctrl+K` | Start a conversation / search commands and conversations |
| `Ctrl+O` / `Ctrl+B` / `Ctrl+,` | Switch projects / toggle the sidebar / open Settings |
| `Alt+1` through `Alt+4` | Toggle Changes or Conclusion, Progress, Files and Records, respectively |
| `Ctrl+Shift+F` / `Ctrl+S` | Toggle full-screen workbench / save in the file editor |
| `Shift+Tab` | Cycle local permissions in the composer without changing web access |
| `Enter` / `Shift+Enter` | Send / insert a line break |
| `Esc` | Dismiss an overlay or exit the full-screen workbench. In an empty follow-up box, stop the current reply and cancel queued messages |

## Development and testing

Baton 0.1.0 uses Electron 45.3.4, React 19, TypeScript 7 and Vitest 5. Run individual PowerShell commands as needed. Build production assets before packaging.

```powershell
npm.cmd run dev               # Development with hot reload
npm.cmd run check:oss         # Repository hygiene and documentation links
npm.cmd run typecheck         # Type checking
npm.cmd run test:unit         # Unit tests with isolated temporary directories
npm.cmd run test:ui           # Renderer DOM interactions
npm.cmd run test:integration  # Git and subprocess integration
npm.cmd test                  # Full test suite
npx.cmd electron-vite build   # Production build
npm.cmd run package:win       # Windows x64 ZIP in release/
```

| Directory | Contents |
|---|---|
| `src/shared/` | Shared types, protocol capabilities and permission rules |
| `src/main/core/` | Git isolation and merging, web snapshots, CLI and API drivers under `agents/` |
| `src/main/jobs/` | Dispatch, chat, consensus, side questions and memory |
| `src/main/storage/` | SQLite WAL storage and recovery |
| `src/preload/` · `src/renderer/src/` | IPC bridge and React interface |
| `scripts/` · `docs/` | Build and test scripts, user guides |

On Windows, `%APPDATA%\baton\` stores the job database, connection settings, global skills and isolated worktrees. Set `BATON_DATA_DIR` before launch to use a separate directory. Keep this directory out of bug reports.

## Roadmap

- Explore a signed Windows installer and adapt the launcher and sandbox for macOS and Linux.
- Expand community skill templates and visualize how assignments are made and why checks fail.

## Contributing and license

Read the [contribution guide](CONTRIBUTING.md) before opening an issue or pull request. Report vulnerabilities privately under the [security policy](SECURITY.md). Baton uses the [MIT license](LICENSE). See [third-party notices](THIRD_PARTY_NOTICES.md) for bundled components.
