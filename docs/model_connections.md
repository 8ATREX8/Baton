# 模型连接使用指南

在「设置 → 连接管理」里，一条连接代表一个可启动的 CLI 或一个 API 服务。同一条连接可以启用多个模型。Baton 用「连接＋模型 ID」派发工作，交叉审查则按「厂商标识」判断模型是否来自不同厂商。

连接列表里的「CLI 与 API 连接教程」可以切换查看各协议。编辑或新增连接时，页面也有对应协议的教程，切换「协议」后内容同步更新。

主界面左下角每条连接占一行。有多个有效额度窗口时，行内显示其中最低的剩余比例。点击连接名称查看各窗口的剩余、已用和重置时间。Codex CLI、Claude Code 和 Antigravity CLI 支持通过本机登录刷新套餐额度。Antigravity 的明细还会区分 Google 返回的各个额度池。

## 在 Windows 上连接本地 CLI

| 在 PowerShell 中操作 | Codex CLI | Claude Code CLI |
| --- | --- | --- |
| 检查是否已安装 | `codex --version` | `claude --version` |
| 首次安装的一种方式 | 已安装 Node.js 和 npm 时运行 `npm install -g @openai/codex` | 使用 WinGet 运行 `winget install Anthropic.ClaudeCode` |
| 登录、核对账号 | `codex login`，再运行 `codex login status` | `claude auth login`，再运行 `claude auth status` |
| 找到 PATH 中的启动程序 | `where.exe codex` | `where.exe claude` |

安装或调整 PATH 后重新启动 PowerShell 和 Baton。在「连接管理」编辑对应的内置连接，将启动程序设为「本机默认（PATH）」。若使用自定义安装位置，选「指定程序及参数」，填写 CLI 的 `.exe` 完整路径。Baton 使用对应 CLI 的登录账号。Claude 登录过期时，点 Baton 左下角「需要登录」可重新认证。[Codex CLI 安装](https://developers.openai.com/codex/cli/) · [Codex 登录](https://developers.openai.com/codex/auth/) · [Claude Code 安装](https://code.claude.com/docs/en/setup) · [Claude Code 登录](https://code.claude.com/docs/en/authentication)

其他厂商的程序若实现了 Baton 的 JSONL 协议，可直接选择「第三方 JSONL CLI」。若需适配器，可将 `node.exe` 的路径填入「CLI 程序」，把适配脚本的绝对路径作为第一个启动参数。参数每行一个，原样填写含空格的路径。消息格式和可选用量事件见本指南的「第三方 JSONL CLI 的最小协议」。

如果 Codex 的运行详情出现 `registered Core launch requires an installed app`，重新打开新版 Baton 后，使用原来的 Codex CLI 连接按下文验证写入。若仍失败，请在独立 PowerShell 中运行 `codex sandbox --help`。支持 `--include-managed-config` 和 `--permission-profile` 的版本，可在测试项目运行以下命令。看到 `BATON_OK` 表明该 CLI 在当前工作区能启动本地命令，这项检查不调用模型。[Windows 沙箱说明](https://developers.openai.com/codex/windows)

```powershell
codex sandbox --include-managed-config --permission-profile :workspace -- cmd.exe /d /c echo BATON_OK
```

## 用 Google 账号连接 Antigravity CLI

1. 安装 Google 的 Antigravity CLI，在 PowerShell 中运行 `agy`，用个人 Google 账号完成浏览器登录。Baton 使用本机 Antigravity 登录。可先在终端运行 `agy models` 查看账号可用的模型。[Google 安装和登录说明](https://antigravity.google/docs/install/?tab=cli)
2. 打开「设置 → 连接管理 → 连接 Antigravity CLI」。连接名预填为 Antigravity，厂商标识预填为 `google`。点「自动获取模型」读取 `agy models` 的实时目录。保存连接后，在「模型设置」展开模型的推理档，勾选要使用的选项并选择默认档。如需自动接单，再打开「参与自动派单」。若此账号也提供其他厂商的模型，可按对应厂商另建连接。
3. 在「新对话 → 手动指定」点模型名称使用当前默认档，也可以展开推理强度为这次调用另选一档。发送「你好」验证。Baton 使用目录中该档的完整模型 ID，发送会使用该账号的额度。[Google 模型选择说明](https://antigravity.google/docs/cli/headless/#select-a-model-effort-or-agent)

### 原 Gemini CLI 连接

自 2026 年 6 月 18 日起，Google 已停止为 Gemini Code Assist 个人免费账号及 Google AI Pro、Ultra 订阅提供原 Gemini CLI 推理服务。个人账号请使用 Antigravity CLI。已有「Gemini」连接也可在「编辑 → 连接信息」中改选 Antigravity CLI 协议，重新获取模型后勾选新目录里的条目。Standard 和 Enterprise 组织许可适用 Google 另行公布的时间表。[Google 官方停用及迁移说明](https://developers.google.com/gemini-code-assist/docs/deprecations/code-assist-individuals)

若 CLI 提示需要信任目录，请核实当前项目和它专用的 Baton 工作目录。Windows 上，后者位于 `%APPDATA%\baton\worktrees\<项目名>-<路径哈希>`。在 Gemini CLI 中分别打开这两个目录，选择只信任当前文件夹。后续作业和重试会复用这个项目的信任范围。[Gemini CLI 目录信任说明](https://geminicli.com/docs/cli/trusted-folders/)

## 连接云端或本机 API

在「新增连接」中选择「API」，填写连接名称、实际厂商标识、协议和基础地址。基础地址应截至服务提供的版本前缀。Baton 会在其后拼接模型目录和推理接口。

| 协议 | 基础地址示例 | 自动获取模型 | 发送任务 |
| --- | --- | --- | --- |
| OpenAI 兼容 API | `https://api.openai.com/v1` | `GET /models` | `POST /chat/completions`，选择支持 Chat Completions 与工具调用的文本模型 |
| Anthropic 兼容 API | `https://api.anthropic.com/v1` | `GET /models` | `POST /messages`，选择支持 Messages 与工具调用的文本模型 |

远程服务使用 HTTPS，密钥填在「API Key」中。OpenAI 兼容请求使用 Bearer 认证，Anthropic 兼容请求使用 `x-api-key` 和 `anthropic-version` 请求头。本机免认证服务可以留空密钥，例如使用 OpenAI 兼容协议并填写 `http://127.0.0.1:8000/v1`。使用其他厂商的网关时，以该厂商提供的版本前缀和模型 ID 为准。[OpenAI 模型目录](https://developers.openai.com/api/reference/resources/models/methods/list) · [OpenAI Chat Completions](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create) · [Anthropic 模型目录](https://platform.claude.com/docs/en/api/models/list) · [Anthropic Messages](https://platform.claude.com/docs/en/api/messages/create)

遇到 401 或 403 时核对密钥、当前账号和模型权限。遇到 404 时核对协议及基础地址是否已含完整推理接口或重复版本路径。服务若能推理但未开放模型目录，可手动录入准确的模型 ID 再验证。编辑已有密钥连接并改动协议或地址时，重新输入密钥，或勾选「清除已保存的密钥」。

## 验证模型能否回复或修改文件

「自动获取模型」只查询目录。发送消息会使用所选模型的额度。

1. 在「连接管理」拉取目录并保存连接，再去「模型设置」启用一个模型。
2. 在「新对话 → 手动指定」选择这条连接的模型，发送“你好”，收到回复后可在同一对话继续追问。支持只读访问的连接也可以解释已提交的项目文件。
3. 要验证指定模型的写入能力，请在一次性测试项目的「聊天」中选中该模型，使用允许编辑的权限，发送“新建 baton-check.txt，在第一行写入 hello”。在工作台的「改动」核对内容。要测试队长分工，按下文配置「派单手册（SOUL）」后在「派单」发送同类请求，在「进度」查看实际执行者。

## 添加一种模型

1. 点击「新增连接」，填写便于辨认的连接名称，例如“本地代码模型”。厂商标识填写模型的实际厂商。同一厂商通过不同入口接入时，使用相同标识，例如均填 `anthropic`。一个 API 网关代理多家模型时，可按实际厂商建立多条连接，每条只勾选对应厂商的模型。
2. 选择「本地 CLI」或「API」，再选择与程序或服务兼容的协议。使用 API 时填写含版本前缀的基础地址，例如 `https://models.example.com/v1`。本地服务可用 `http://127.0.0.1:8000/v1`。Baton 会自行附上目录或推理接口路径。
3. 在「连接管理」点「自动获取模型」，然后保存连接。打开「模型设置」，输入模型 ID 或显示名称进行搜索，可以用空格组合关键词，例如 `astra max`。切换搜索词时，已勾选的模型都会保留。服务目录也可能包含嵌入、图像等专用模型，作业应选能处理文本与工具调用的模型。
4. 展开基础模型旁的「推理档」，勾选使用的档位，在其中一档点「默认」。基础选项也可单独勾选。若连接支持手动补充，可填写基础模型 ID，在「手动补充推理强度」中登记额外的档。
5. 只有希望 Baton 自动选用的模型才打开「参与自动派单」，然后点击「保存模型」。API 单价覆盖也在这里调整。
6. 回到新对话的「手动指定」，点模型名称使用生效默认档，或展开推理强度选择另一个已启用档。也可以从「查看模型成本与得分」选点并点「本次使用」。同一个配置有多个连接时，按连接名称选择。

再次点击「自动获取模型」会更新目录。新模型、新推理档都等你勾选。普通连接中，如果服务商本次省略强度信息，原来的勾选、默认档和可用状态都会保留。如果完整目录明确撤下一档，Baton 会暂时从其余已勾选档中选用默认档；原档恢复后，继续使用你保存的首选。有些旧版手动模型没有记录来源，整个模型从目录中缺席时仍可派单。你可以点「保留为手动模型」或「确认已下线」决定如何处理。Antigravity 按 `agy models` 当次返回的完整调用 ID 列表更新。

设置中的成本图展示已选模型的公开推理档。手动指派时，小图显示本次选定的推理档，大图可打开「显示这些模型的其他推理强度」。没有实测记录的档也可从模型菜单选择。Claude Code 的滚动别名使用本机 CLI 报告的版本匹配榜单。

## 启用与自动派单是两件事

- **启用**：这款模型可供聊天、讨论和明确手选。每个模型家族可启用具体推理档并指定默认档。
- **参与自动派单**：整个模型家族的开关。打开后，只有已启用且可调用的具体档位可进入自动规划、执行、验收和重试候选池。新拉取或新手添的模型默认不入派单池；旧配置没有开关记录的模型保留原资格。

关闭派单不会中断已经发出的调用，但会阻止后续自动调用该模型。派单池为空时，聊天和聊天 `/goal` 仍可使用已启用的模型。

旧的连接或供应商限制仍然生效。若指定连接没有候选，请先恢复连接与模型，或在「派单手册（SOUL）」解除限制并新建对话。旧对话保留原授权。

旧作业继续使用创建时的规则和授权记录。新派单按手册和在岗名册分工。模型的推理强度与旧版派单档位是两个独立选项。

### 证据派单旁跑（开发验收，不是默认路由）

证据路由用固定版本的能力阈值先筛候选，再比较细项分数、同类任务首过记录以及同口径的费用和耗时。用户已选定的连接、供应商和自定义阶梯不重新排序；榜单只给已参加派单、能确定供应商、模型家族、协议与具体推理档的正式记录提供证据。高推理档的分数不会转授给低档，成组的重试也不会把同一家族的不同推理档当作两个候补。

无榜且无足量同类首过记录的候选标为未验证。它可以参加只读规划或符合证据策略的低风险单次试跑，但不能自动担任困难任务或关键验收。证据下限由任务类别和策略决定，不把旧目录缺档后上取的静态档位当成新分数门槛；旧策略的明确席位、连接、供应商和推理档限制仍有效。费用只对口径完全相同的候选池参与排序；混合口径时回归证据、可用性与耗时规则。新候选的证据版本固定；旧任务、主界面的派单和权限设置均不受旁跑影响。

规划席位按该阶段的只读能力判断，不受整单是否可写影响。低风险单人子任务评审在没有合格细项候选时，可用同供应商、模型、协议和推理档、达到原门槛的正式总分兜底，单独标为 `public-total-fallback`；有细项但不达标的模型不以总分覆盖。总分兜底不参与细项费用排序，不用于困难任务、质量优先、跨厂商或双人评审，也不改变最终验收。

* 只读历史旁跑：在 Node.js 24 下运行 `npm.cmd run replay:dispatch -- --database <baton.sqlite> --oct-cache <octathlon-v1.json>`。无模型请求，不修改数据库，不读取对话提示或事件正文。缺少原始模型授权的任务不回填当前目录。默认仅使用历史下单时本机已获得的缓存；若拿到该缓存 SHA 对应、可核对的官方 Git 提交时间，可另加 `--oct-revision-time <ISO 时间>`。`--with-rows` 输出模型与决策明细，默认只输出汇总。
* 汇总按席位区分总分兜底及主要暂停原因：无可用席位、无当时榜单、无匹配证据、缺对应细项或低于门槛。旁跑只能比较历史首选与候选，不知道换人后是否会通过，也没有可比较的反事实时间、Token 或费用。当前证据不足以改变默认时，保持旧路由。
* 合成成对试跑：使用 `scripts/perf/evidence-pairs.ts`，传入资料目录、合法榜单缓存和两个明确启用的订阅 CLI 模型（脚本 `--model` 参数为“连接=精确推理档 ID”）。默认仅预检，加入 `--live` 才会消耗现有订阅额度。两臂共享同一项目种子、宿主检查、权限和交叉评审模式，执行顺序按对轮换。B 臂在隔离 JobManager 中根据实际计划逐任务路由，不为夹具预填固定名单；没有合格证据的席位失败关闭，不退回旧路由补齐。遇限额立即停批并保存已完成结果。验证不修改原项目、配置或默认策略，不合并或推送模型的试跑产物。

## 按模型看能力与费效

在「设置 → 能力与费效」查看综合分、四个大类和十个细类，范围筛选可切换到共同覆盖或显示缺失记录。评测方给出的整套人民币费用除以实际计费题数得到每题均摊。切换成绩维度只改变纵轴。明细展示评测 agent、推理档、费用依据，以及暂定成绩和零分原因。解读模型使用同一版证据。

公开成绩和评测费用供用户查阅，队长根据项目需求、手册与名册分工。用户在此处切换的成绩维度不会改变模型人选。公开人民币评测费用与本地作业的实际美元开支分别统计。

数据来自 [Octathlon 官方网站](https://octathlon.wendystars.com/)。Baton 缓存校验通过的整批快照，每 24 小时自动更新，也可手动刷新。离线时使用上一份有效快照，没有快照也能按手册派单。

## 让新连接接手自动作业

1. 打开「设置 → 模型设置」，启用所需推理档，勾选「参与自动派单」。在「特长备注」用一句话说明模型擅长的事，保存模型。
2. 在「设置 → 派单手册（SOUL）」核对名册，选择队长或保留自动选择，按需编辑手册并保存。要限定供应商，勾选「仅使用指定供应商」。备注与手册只用于指导分工，不能赋予新权限。
3. 选择测试项目，在「当前项目」配置适用于该项目的检查命令。新建「派单」对话，发送任务。队长安排执行者、候补和验收员，Baton 在开工前核对整份计划的人员、工具、权限、费用边界与可用性。去「进度」查看指派依据和实际执行者。
4. 在「验收方式」确认评审要求。默认交叉审查优先选其他供应商，只有一家时用不同模型。开单时仅一个模型可用，则依靠宿主检查和逐项核对。缺少分项证据时，先看候选差异和复测步骤，确认无误再放行。明确选择单一 AI 验收或双审时，分别需要一名或两名独立验收员，缺票不能用人工确认替代。
5. 已开始的验收若遇到连接暂不可用，会保留已完成的票和候选。只有符合原席位授权、费用和独立性要求的候补才能接手。订阅席位不能自动改用按量付费 API。

连接换了目标地址或凭据，请重新核对队长和人选。要更换供应商，请新建连接。停用、移除模型或删除连接会影响后续调用，历史作业仍保留当时的记录。

## 支持的协议

| 界面选项 | 模型发现 | 执行方式 |
| --- | --- | --- |
| Codex CLI | 启动本机 `codex app-server`，通过 `model/list` 读取可见模型和支持的推理强度 | `codex exec`，使用 CLI 登录态 |
| Claude Code CLI | 通过双向 `stream-json` 的初始化回复读取可选模型，可能包含 CLI 别名 | `claude -p`，使用 CLI 登录态 |
| 第三方 JSONL CLI | 向配置的程序发送 `models` 请求 | 每次启动一个进程，以 JSONL 交换请求和事件 |
| OpenAI 兼容 API | `GET /models`，支持分页 | `POST /chat/completions`，使用 Bearer Key |
| Anthropic 兼容 API | `GET /models`，支持分页 | `POST /messages`，使用 `x-api-key` 和版本请求头 |

Codex 和 Claude 可以使用「本机默认（PATH）」或「指定程序及参数」。第三方 CLI 需填写可执行文件和启动参数，每个参数单独一行，含空格的路径直接填写。Windows 上可选择原生 `.exe`，也可将 `node.exe` 设为程序、将 JavaScript 适配脚本的绝对路径设为第一个参数。Baton 将参数直接传入进程。

## 第三方 JSONL CLI 的最小协议

程序从标准输入读一行 UTF-8 JSON。每条输出记录也独占一行，通过标准输出返回。模型目录查询会在临时目录启动，运行请求则在当前作业的工作树启动。下面每组先列 Baton 输入，再列程序输出。

**模型目录**

```json
{"type":"models"}
```

```json
{"type":"models","models":[{"id":"acme-small","label":"Acme Small"},{"id":"acme-pro","label":"Acme Pro","reasoningEfforts":["quick","deep"]}]}
```

**执行任务**

```json
{"type":"run","model":"acme-small","prompt":"修正文档中的项目名","mode":"workspace-write"}
```

```jsonl
{"type":"text","text":"已更新 README.md 中的项目名。"}
{"type":"usage","inputTokens":130,"outputTokens":20,"costUsd":0.001}
{"type":"result"}
```

**只读结构化任务**。规划、审查和讨论会带上结果所需的 JSON Schema。此处用一个布尔字段示意，实际适配器应按当次传入的 `schema` 生成结构化值。

```json
{"type":"run","model":"acme-pro","reasoningEffort":"deep","prompt":"核对项目名","mode":"read-only","schema":{"type":"object","properties":{"ok":{"type":"boolean"}},"required":["ok"],"additionalProperties":false}}
```

```json
{"type":"result","value":{"ok":true}}
```

成功时发出 `result` 并以退出码 0 结束。失败时可发出 `{"type":"error","message":"模型不可用"}` 并返回非零退出码。用量事件可选，分次上报时各条填写本段增量。缺少服务报价时省略 `costUsd`。

**套餐额度（可选）**

第三方 CLI 在运行时拿到供应商的套餐快照后，可在标准输出发送一行。Baton 会在发起调用的连接下更新侧栏。同一厂商的多个连接各自显示。

```json
{"type":"quota","windows":[{"name":"每日","utilization":0.25,"windowDurationMins":1440,"resetsAt":1795132800000}]}
```

`utilization` 是已用比例，范围为 0 到 1。示例表示已用 25%，剩余 75%。窗口时长 `windowDurationMins` 和 Unix 毫秒重置时间 `resetsAt` 均可省略。每次上报当前快照的全部窗口。空数组表示当前额度未知。无额度接口的 CLI 可以继续按原协议工作。

适配器可逐模型声明 `reasoningEfforts`。选择具体强度时，请求携带原始模型 ID 和独立的 `reasoningEffort`；选择连接默认时省略强度字段。已有协议的普通模型 ID（包括带 `@` 的 ID）按原值发送。兼容 Chat Completions 的 API 可在模型目录中提供 `supported_reasoning_efforts`，调用时使用 `reasoning_effort`。兼容 Anthropic 的 API 可声明 `capabilities.effort` 中支持的各级，调用时使用 `output_config.effort`。

第三方程序是用户选择在本机运行的软件。适配器负责兑现 `read-only`，只读取当前工作树。`workspace-write` 下也应将改动限制在当前工作树内。接入已有厂商 CLI 时，可以由一个小适配程序翻译模型枚举命令、执行权限和返回事件。

## API 权限、密钥和费用

Baton 向 API 模型提供工作树文件工具。规划、审查、讨论可列目录和读文本。执行任务还可创建或覆盖文本文件。文件路径限工作树内的相对路径，读写上限为每文件 256 KiB。模型工具不执行 shell 命令。Baton 配置的项目验收命令仍由应用单独运行。服务端需要支持相应协议的工具调用。结构化任务优先使用服务端 JSON Schema。遇到明确的不支持响应时，Baton 会改为请求 JSON 文本，并在本地校验返回值。

将密钥填入「API Key」专栏。保存时由 Electron 使用操作系统凭据加密，系统加密不可用时会提示保存失败。重新打开配置时只显示已保存状态，密钥框留空可保留原值，也可明确清除。修改带密钥连接的 API 地址或协议时，需要重新输入密钥或清除旧密钥。CLI 登录由对应程序管理。

「统计」中的厂商和模型费用小计只包含有美元报价的调用，全部缺价时显示「未报告」。同一 `anthropic` 厂商的多个连接共用已报告费用的每日预算。其他厂商可在统计页分别查看用量。
