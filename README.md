<div align="center">

<img src="apps/gtd-desk/main-agent/ng-desk/assets/logo.svg" width="60" height="60" alt="ng-agents logo" />

# ng-agents

**运行在本机的多 Agent 工程工作台**

把本机已有的 Claude Code、Codex、Antigravity、OpenCode 和 Cursor 组织成持续运转的后台团队：<br />
多个研发与调研项目并行推进，只在需要拍板或审阅文稿时提醒你。

[![Node.js >= 24](https://img.shields.io/badge/Node.js-%3E%3D24-339933?logo=node.js&logoColor=white)](package.json)
[![pnpm 12](https://img.shields.io/badge/pnpm-12.21-F69220?logo=pnpm&logoColor=white)](package.json)
[![CLI Runners](https://img.shields.io/badge/CLI%20Runners-Claude%20Code%20%7C%20Codex%20%7C%20Antigravity%20%7C%20OpenCode%20%7C%20Cursor-2563EB)](docs/configuration.md)
[![Local-First SQLite](https://img.shields.io/badge/Storage-Local%20SQLite-0F766E)](docs/configuration.md)

[界面预览](#界面预览) · [核心能力](#核心能力) · [快速开始](#快速开始) · [外部助手接入](apps/gtd-desk/main-agent/ng-desk/README.md) · [配置与安全](docs/configuration.md)

</div>

---

平时用命令行编码助手时，你往往需要一直守着单个终端窗口盯进度；一旦切去处理别的任务，上下文就容易中断。

**ng-agents**（工作台应用 **ng-desk**）运行在你自己的电脑上，复用本机已登录的 CLI 引擎：

- **后台持续推进**：复杂需求拆成独立项目，在指定代码目录里交由后台分身编写代码、跑测试、整理调研报告。
- **聚焦人工决策**：纯信息归档、随手记与定时提醒自动消化；只有需要拍板、审阅报告或亲自操作时才进入「待我处理」。
- **双入口随时协作**：既可以在浏览器工作台里全局掌控，也可以在你日常使用的 **Claude Code / Codex / Antigravity / Cursor** 里随口交办、查进度、审草稿，说完就走。

<p align="center">
  <img src="docs/assets/inbox-decisions.png" alt="ng-agents 待我处理视图：汇总后台追问、待拍板卡片、版本化报告预览与底部随手记输入框" width="100%" />
</p>
<p align="center">
  <sub><strong>待我处理</strong>：后台整理好依据、选项与带版本号的报告草稿，需要你决策时再集中处理；底部随时丢入随手记。</sub>
</p>

## 界面预览

工作台围绕日常研发协作拆成三个主视图，并配有随手记 / 定时信源抽屉和模型配置面板：

### 1. 项目全局与 15 分钟周回顾

一眼看清所有进行中项目当前由谁负责（**我来处理** / **Agent 处理中** / **等待外部**）、对应仓库目录、实时进度与交付报告，支持随时暂停、停靠至「以后再说」或一键续跑；右侧自动生成周回顾，汇总本周完结事项，并从日常改稿和巡检记录里提炼可沉淀的检查清单或零 Token 脚本建议。

<p align="center">
  <img src="docs/assets/radar-projects.png" alt="ng-agents 项目全局与 15 分钟周回顾视图" width="100%" />
</p>

### 2. 分身实况与随时插话

左侧三栏拓扑图清晰呈现总助理、项目协调、执行分身、外部盯梢与信源巡检之间的协作关系、工作目录与所用模型；右侧完整展示工具调用记录、报告产出和对话历史。分身完成一轮后会停在原位待命，你可以随时直接发话唤醒续跑，或对运行中的分身补充指示，对话会自动同步给所属项目。

<p align="center">
  <img src="docs/assets/agents-live.png" alt="ng-agents 分身实况视图：三栏拓扑关系图与可随时唤醒对话的工作时间线" width="100%" />
</p>

### 3. 多引擎按角色混用 & 定时信源巡检

右上角可直接切换全局默认引擎，并为六个角色层级分别指定不同的 Runner、模型与推理强度（例如项目协调使用 Claude Opus、执行分身使用 Codex、外部盯梢使用 Gemini Flash）；侧边抽屉统一管理定时巡检与观察信源，支持零 Token 本地脚本检查和「只记观察笔记，不弹卡」模式。

<details open>
<summary>展开查看：Runner 与模型默认配置面板 / 信源抽屉截图</summary>

<p align="center">
  <img src="docs/assets/models-config.png" alt="Runner 与模型默认配置面板：支持全局默认与按六个角色层级分别配置引擎、模型与推理强度" width="100%" />
</p>
<p align="center">
  <sub><strong>Runner 与模型默认配置</strong>：自动探测已启用的 CLI 引擎，可按角色自由组合不同模型与推理强度。</sub>
</p>

<p align="center">
  <img src="docs/assets/sources-drawer.png" alt="随手记与信源抽屉：管理零 Token 脚本检查、模型初筛与观察模式信源" width="100%" />
</p>
<p align="center">
  <sub><strong>信源抽屉</strong>：平时安静巡检，仅在命中条件时投递信箱，不污染进行中的项目列表。</sub>
</p>

</details>

## 核心能力

- **多项目并行与可停靠研究**：同时推进多个仓库的研发、排障或文档任务；尚不急着动手的想法可以先完成前期调研并停靠到「以后再说」，保留全部报告与上下文，随时重新启动。
- **带版本保护的人机协作**：立项方案与报告文稿均带版本号，支持在网页里展开专注编辑；若后台在你编辑期间产出新版，系统会保留你的草稿并提示对照合并，确认决策时核对所见版本，避免盲目覆盖。
- **随时介入的透明工作流**：每个后台分身的操作步骤、命令输出、所在目录与产物都可随时翻查；既可顺着原会话发消息唤醒继续做，也可随时暂停或叫停（代码文件与 Git 分支保留原样）。
- **多 CLI 引擎按角色协同**：启动时自动探测本机已安装的 `claude`、`codex`、`agy`、`opencode`、Cursor CLI（`agent` 或 `cursor-agent`，Runner 名为 `cursor`），支持按总助理、项目协调、执行分身、领域中枢、外部盯梢、信源巡检六个层级定制默认模型，也能在多阶段任务中按阶段切换配置。
- **网页与外部主代理双入口**：除浏览器界面外，工作台通过 `ng-desk-mcp` 与内置技能无缝接入日常使用的 **Antigravity**、**Codex**、**Cursor** 或 **Claude Code**，网页端与外部助手操作权限完全对等。
- **随手记、定时信源与习惯沉淀**：底部输入框支持随时丢入想法、链接或粘贴图片（纯收藏与个人提醒直接办好，到期自动进入待办）；定时信源支持模型初筛与零 Token 本地脚本，配合周回顾沉淀长期偏好与检查清单。

## 快速开始

### 环境要求

- **Node.js** `>= 24`
- **pnpm**（仓库指定 `12.21.0`，可通过 `corepack enable` 启用）
- 至少安装并登录一个本地 CLI 引擎：[`claude`](https://docs.anthropic.com/en/docs/claude-code)（Claude Code）、[`codex`](https://github.com/openai/codex)（Codex）、`agy`（Antigravity）、[`opencode`](https://opencode.ai/docs/cli/)（OpenCode，v2.4.2 起）或 [`agent`](https://cursor.com/docs/cli/overview)（Cursor CLI，旧命令名 `cursor-agent`）

### 3 步启动

1. **安装依赖并构建前端**

   ```sh
   pnpm install
   pnpm build
   ```

2. **启动本地工作台**

   ```sh
   pnpm start
   ```

   启动时会自动探测本机已安装的 CLI 引擎并初始化本地 SQLite 数据库（开发模式可运行 `pnpm dev`）。

3. **开始使用**

   - 打开浏览器访问 **`http://127.0.0.1:8790`**，在底部输入第一条任务或直接与总助理对话。
   - 若希望在日常使用的 Antigravity / Codex / Cursor / Claude Code 中直接交办后台项目与查看待办，请参考 **[外部助手接入指南](apps/gtd-desk/main-agent/ng-desk/README.md)**。

> [!NOTE]
> 工作台默认仅监听本机回环地址 `127.0.0.1:8790` 且不包含账号鉴权。如需自定义数据目录、启用指定 Runner、修改绑定地址或了解完整安全边界，请先阅读 [配置与安全说明](docs/configuration.md)。

## 文档导航

| 文档 | 内容说明 |
| --- | --- |
| [配置与安全说明](docs/configuration.md) | 环境变量全表、多 Runner 与按层级模型配置细则、安全边界与开发验证命令 |
| [外部助手接入](apps/gtd-desk/main-agent/ng-desk/README.md) | 安装 `ng-desk-mcp` 与 Antigravity / Codex / Cursor 插件，在日常编码助手中直接操作工作台 |
| [产品原则](docs/01-principles/01-product-principles.md) | 交互体验、视图分工与人机协作约定 |
| [宿主与安全边界](docs/01-principles/03-safety-and-boundaries.md) | 真实宿主机工作树保护、权限衰减与控制面边界 |
| [完整文档索引](docs/README.md) | 系统运行机制、9 组核心工作流场景、设计记录与缺陷台账 |
| [开发约定](AGENTS.md) | 仓库目录分工、代码规范与提交前验证流程 |
