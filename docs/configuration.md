# 配置、多引擎与安全说明

本文集中整理 `ng-agents`（`ng-desk`）的环境变量、多 CLI Runner 与按层级模型配置规则、本机安全边界以及开发验证命令。

## 环境变量

### 服务与数据存储

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `NG_DESK_HOST` | `127.0.0.1` | HTTP 服务监听地址（绑定非回环地址前请先阅读下方「安全边界」） |
| `NG_DESK_PORT` | `8790` | HTTP 服务端口（设为 `0` 时由系统分配随机空闲端口） |
| `NG_DESK_ALLOWED_HOSTS` | 未设置 | 逗号分隔的额外允许 `Host` 名称；仅限定接受的 Host 头，不识别来访者身份 |
| `NG_DESK_DATA_DIR` | `./data`（`apps/gtd-desk/data`） | 本机持久化数据目录。首次启动自动创建 SQLite v1 数据库，模型与默认引擎配置也会保存在此目录 |
| `NG_DESK_TZ` | 系统默认时区 | 工作台、周回顾与定时提醒使用的时区（如 `Asia/Shanghai`、`Asia/Taipei`） |
| `NG_DESK_WEB_PORT` | `5173` | 仅在使用 `pnpm dev` 启动前端 Vite 开发服务时生效 |

### CLI Runner 与模型探测

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `NG_AGENT_RUNNERS` | 自动探测全部已安装 CLI | 逗号分隔的启用引擎列表（可选 `claude`、`codex`、`agy`、`opencode`、`traex`），按顺序排列，首个为初始全局默认（例：`NG_AGENT_RUNNERS=traex,codex`） |
| `NG_AGENT_BACKEND` | `auto` | 未设置 `NG_AGENT_RUNNERS` 时生效，用于限定单个引擎（`auto \| claude \| codex \| agy \| opencode \| traex`） |
| `NG_CLAUDE_BIN` / `NG_CODEX_BIN` / `NG_AGY_BIN` | `claude` / `codex` / `agy` | 自定义各 CLI 引擎的可执行文件路径 |
| `NG_OPENCODE_BIN` | `opencode` | OpenCode（v2.4.2 起）的可执行文件。未指定时先查 `PATH`，再查 `$HOME/.opencode/bin/opencode` |
| `NG_TRAEX_BIN` | `traex` | TraeX 的可执行文件路径；使用 `traecli` 命令的环境可以指定为 `traecli` |
| `NG_<CLI>_MODEL_STRONG` / `NG_<CLI>_MODEL_FAST` | 自动跟随 CLI 推荐 | 为单个 CLI 指定初始主力或轻量模型（例如 `NG_CLAUDE_MODEL_FAST=haiku`）；通过网页或控制面修改后会持久化到数据目录并优先生效 |
| `NG_CLI_DEBUG` | 未设置 | 设为 `1` 时在服务端日志输出 CLI 进程的启动参数、工作目录与退出信息 |

### 外部主代理 MCP 客户端（`ng-desk-mcp`）

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `NG_DESK_URL` | `http://127.0.0.1:8790` | `ng-desk-mcp` 连接的工作台地址 |
| `NG_MCP_TIMEOUT_MS` | `120000` | 单次 MCP 工具调用的超时时间（毫秒） |
| `NG_WORKBENCH_CELL_ID` | 由工作台自动注入 | 工作台启动后台 CLI 进程时自动传入；`ng-desk-mcp` 检测到该变量时自动隐藏全部控制面工具，避免后台节点误用外部主代理权限 |

## 多 Runner 与按层级模型配置

启动时按 `claude → codex → agy → opencode → traex` 探测，启用已安装且兼容的 Runner。未保存全局默认时使用顺序中的第一个。

打开网页右上角 **「Runner 与模型默认配置」** 面板（或通过外部助手的 `get_models` / `configure_models` 工具），可以进行两层配置，修改会持久化保存到 `NG_DESK_DATA_DIR`（`default-runner.json`、`models.json`、`role-models.json`）：

<p align="center">
  <img src="assets/models-config.png" alt="Runner 与模型默认配置面板" width="100%" />
</p>

1. **全局默认（兜底配置）**
   - 指定全局默认 Runner，以及该 Runner 下的 **主力（`strong`）** 与 **轻量（`fast`）** 模型与推理强度。
   - 保持「自动」时，主力档跟随 CLI 推荐模型，轻量档优先选用列表中的轻快模型或较低推理强度。
2. **按层级默认**
   - 可为六个角色层级分别指定默认的 `runner`、`model` 与 `effort`，未单独配置的层级自动跟随全局默认：
     - **总助理（`desk`）**：对话分拣、全局仲裁（默认主力档）
     - **项目协调（`project`）**：规划阶段、派工验收（默认主力档）
     - **执行分身（`worker`）**：写代码、跑测试、调研（默认主力档）
     - **领域中枢（`hub`）**：专题消息路由（默认主力档）
     - **外部盯梢（`checker`）**：检查 MR / CI / 外部条件（默认轻量档）
     - **信源巡检（`sensor`）**：定时观察与过滤（默认轻量档）
3. **派生节点时的临时覆盖**
   - `start_project`、`propose_project`、`dispatch`、`spawn_cell` 等工具说明中会自动列出各层级当前默认值，以及所有已启用 Runner 的可用模型和推理强度。
   - 派生新节点时可选填 `runner`、`model`、`effort`：全不填则跟随对应层级默认；也可单独传 `runner`、`effort` 或组合指定，方便在多阶段任务中按阶段切换执行配置。
   - 修改配置不会打断正在运行的回合；已存在且未固定参数的节点将在下次唤醒时按新配置运行。

### 使用 TraeX 跑后台分身

```sh
NG_AGENT_RUNNERS=traex pnpm start
```

在「Runner 与模型默认配置」中选择 **TraeX**，再选择模型和该模型支持的推理强度。全局主力、轻量档及六个角色层级沿用同一套设置，选择会保存到工作台数据目录。模型列表通过 `traex debug models` 从本机 TraeX 的配置和登录状态读取；刷新时重新查询，不在项目里维护固定列表。

可通过 `NG_TRAEX_MODEL_STRONG`、`NG_TRAEX_MODEL_FAST` 指定初始模型，模型 ID 使用 TraeX 返回的原值。若二进制不在 `PATH` 中，设置 `NG_TRAEX_BIN=/absolute/path/to/traex`。已保存的工作台设置优先于这些初始值。

后台以 `traex exec --json` 运行，选定模型通过 `-m` 传入，推理强度通过 `model_reasoning_effort` 传入。复用本机 TraeX 的配置和登录，不修改用户配置；一般唤醒恢复原会话，原会话丢失时用工作台历史重建，插话会中断当前回合并在原会话处理补充指示。只读分身使用 `read-only` 沙箱，写入分身沿用工作台的宿主写入权限。

后台进程会临时关闭外部助手的 `ng-desk` MCP 服务，使用自己的内核工具；日常 TraeX 会话仍可通过该服务操作工作台。

### 使用 OpenCode 跑后台分身

```sh
NG_AGENT_RUNNERS=opencode \
  NG_OPENCODE_MODEL_STRONG=opencode/deepseek-v4.1-flash-free \
  NG_OPENCODE_MODEL_FAST=opencode/deepseek-v4.1-flash-free \
  pnpm start
```

OpenCode 的模型 ID 为 `provider/model`。在工作台中分别选择模型和该模型实际提供的推理强度；启动时合成 `--model provider/model#variant`（例如 `opencode/deepseek-v4.1-flash-free#high`）。模型目录来自短命的本机私有进程，不发推理请求。工作台等待 OpenCode 完成认证整合才读取目录；多 provider 时显示渠道名。若模型 API 不可用，则列出 CLI 返回的模型 ID，不填猜测的强度。主力优先可用的高能力模型，轻量优先 Flash、Mini、Haiku 等轻模型。

每回合通过 stdin 交付输入，OpenCode 在私有进程中运行。保留 `HOME`、XDG 登录与会话数据、provider 环境变量；只从全局 `opencode.json(c)` 带入 provider 相关配置。不会加载项目的 OpenCode 配置，也不会从项目或用户全局配置加载 MCP 和插件。项目的 `AGENTS.md` 不再自动注入，分身按工作目录的适用范围显式读取。回合结束删除临时配置，不写回用户配置。

只读分身可读工作区和其他宿主路径，并调用其获准的 `ng_*` 内核工具；OpenCode 的代理权限和工具策略同时拒绝写、编辑和 shell。写入和编辑共用 OpenCode 的 `edit` 权限；获准的 `shell` 直接在宿主机运行，不是 OS 沙箱。这里支持的是**后台 Runner**，不是 OpenCode 的外部 `ng-desk` 安装套件。

一般唤醒沿用原会话；原会话不存在时用工作台历史重建。插话会停掉正在运行的 OpenCode 回合，再在同一会话中处理补充指示。

## 权限模型与安全边界

- **双入口权限对等**：网页主人端与外部主代理（MCP / `/api/agent/*`）在控制面上的操作权限完全相同，分别记录为 `owner` 与 `agent:local`（仅用于审计与区分来源）。
- **无鉴权与监听地址约束**：工作台没有账号或令牌鉴权。服务默认仅监听 `127.0.0.1`，并通过 `Host` 白名单与跨站写检查（拦截跨站 `Origin`、`Sec-Fetch-Site: cross-site` 及非 `application/json` 写入）防止浏览器中打开的其他网页操控工作台。
- **绑定非回环地址的风险**：使用 `NG_DESK_HOST` 绑定非回环地址后，网络上任何能访问该端口的人都可以完全控制工作台以及在本机运行的分身。`NG_DESK_ALLOWED_HOSTS` 只限定接受的 `Host` 名称，不能识别来访者身份。
- **本机进程与后台节点边界**：后台节点（`cell:*`）的身份与权限规则约束它经内核发出的工具调用（例如不能自行批准决策卡）；但在宿主进程层面，本机任何进程（包括分身在 shell 里执行的命令）都能访问回环控制面，这一层没有凭据阻隔。

更多宿主机目录安全、工作树防冲突与权限衰减原则，请参阅 [宿主与权限边界](01-principles/03-safety-and-boundaries.md)。

## 开发与验证

在仓库根目录执行以下常用命令：

```sh
# 开发模式（同时启动服务端与 Vite 前端热重载）
pnpm dev

# 构建前端静态资源
pnpm build

# 启动生产服务
pnpm start

# 完整提交前验证（类型检查 + 全量测试 + 构建）
pnpm typecheck && pnpm test && pnpm build
```

实机验证（会调用真实模型）：

```sh
NG_LIVE_CLI=opencode NG_OPENCODE_MODEL_FAST=opencode/deepseek-v4.1-flash-free pnpm test --project @ng/loop cli-live
NG_LIVE_OPENCODE_DESK=1 pnpm test --project @ng/gtd-desk opencode-live
NG_LIVE_CLI=traex pnpm test --project @ng/loop cli-live
```

第二条使用安装器路径、临时 XDG 目录及临时 HTTP 端口；可另设 `NG_LIVE_OPENCODE_DESK_CODEX_BIN` 指向 Codex 来实测跨 Runner 切换。

如需将日常使用的 Antigravity 或 Codex 接入本机工作台，请继续阅读 [外部助手接入指南](../apps/gtd-desk/main-agent/ng-desk/README.md)。
