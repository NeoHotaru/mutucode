<div align="center">
  <img src="web/public/app-icon.png" width="96" height="96" alt="MutuCode Logo" />
  <h1>MutuCode</h1>
  <p><strong>可视化 DAG 多智能体编程与多模型辩论工作台</strong></p>
  <p>
    在一张画布上编排本机多款 AI 编程 CLI 与 API —— 支持多模型辩论互评、<code>1 + N + 1</code> 并行扇出与收敛交付。
  </p>
  <p>
    <a href="README.md">English</a> ·
    <a href="#快速开始">快速开始</a> ·
    <a href="#支持平台17-家">支持平台</a> ·
    <a href="#项目结构">项目结构</a>
  </p>
  <p>
    <img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License" />
    <img src="https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg" alt="Node >= 20" />
    <img src="https://img.shields.io/badge/TypeScript-5.7-3178C6.svg" alt="TypeScript" />
    <img src="https://img.shields.io/badge/React-19-61DAFB.svg" alt="React 19" />
  </p>
  <br />
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/canvas-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/canvas-light.png" />
    <img src="docs/screenshots/canvas-light.png" alt="MutuCode 1+3+1 多智能体 DAG 画布" width="100%" />
  </picture>
  <p><em>1 + 3 + 1 多智能体 DAG 拓扑画布 —— 架构群聊自动扇出到 3 个独立 Worktree 专项节点，最后汇聚审查交付（随 GitHub 深浅主题自动切换）</em></p>
</div>

---

## 为什么做 MutuCode？

单模型写代码很容易出现思路盲区或上下文偏移。**MutuCode**（*Mutual + Code*）把你本机已有的 AI 编程工具（Claude Code、Codex、Antigravity、Cursor、OpenCode、DeepSeek 等）统一放进一张**可视化 DAG 画布**里：让不同模型面对面辩论互评、按拓扑拆解并行子任务、最后汇总交付，全流程直接在你本地 Git 仓库中运行。

### 核心特性

- **可视化 DAG 复杂拓扑编排（`1 + N` / `1 + N + 1` / `N + 1 + N`）**
  - 自由连线构建有向无环图，支持一键拓扑整理布局、并发槽位限流（`maxConcurrentNodes`）、`<delegate to="...">` 自动任务分发与 `@节点名` 补全。
  - 支持 **手动把关放行**（单节点放行 / 顶部「全部放行」）与 **全自动流转** 双模式切换。
  - 下游发现缺陷时可通过 `<rework to="...">` 精准退回对应上游返工，不重跑已完成的兄弟分支。
- **多模型群聊（辩论 / 接力）**
  - 拖拽合并多个模型组成群聊节点，支持 **1–6 轮辩论**（可选 `[CONSENSUS]` 共识提前收敛）或顺序 **接力** 协作。
  - **长按拖动调整发言顺序**（带悬浮跟手与 FLIP 弹性动画，保留各模型会话 ID，正在进行的辩论不受干扰、下一轮新对话自动生效）。
  - **断点续跑**：群聊中途某个模型报错或被中止后，可一键从断点模型和当前轮次无缝续跑，不重跑已完成模型。
- **中途插话 & 待发队列（Queue / Steer）**
  - 运行中随时打字干预：`Enter` **加入队列**（等当前发言结束自动插入发送），`Alt+Enter` 或点击 **立即插话**（立刻安全中断当前发言、保留已输出内容并转向）。
- **独立 Git Worktree 隔离 & 内置审查面板**
  - 单节点一键开启独立 Git Worktree，多路并行改代码互不覆盖。
  - 右侧集成 **Git Diff 与单文件还原**、**工作区文件浏览**、**交付汇总**、**工具调用时间线** 与 **内置预览浏览器**。
- **诊断与一键冒烟测试**
  - 设置 → 平台页面内置脱敏通信诊断报告复制与一键冒烟测试，排查 CLI 配置一目了然。
- **极简现代界面 & 可切换应用图标**
  - 浅色 / 深色 / 跟随系统、6 套精选配色主题、设置内置 **多款应用图标实时切换**（侧栏 Logo + 浏览器 Favicon 同步更新），支持中 / 英 / 日三语。

<div align="center">
  <img src="docs/screenshots/council-debate.png" alt="MutuCode 多模型群聊辩论界面" width="100%" />
  <p><em>多模型群聊辩论现场 —— Claude Sonnet 5.5、GPT-6.1-Sol、Gemini 4 Neon 与 DeepSeek 同屏互评收敛，支持中途排队/插话与长按拖动排序</em></p>
</div>

---

## 支持平台（17 家）

自动检测本机已安装的 CLI 与 API 配置，无需额外中转服务：

| 支持级别 | 平台列表 | 接入协议 |
| :--- | :--- | :--- |
| **核心实测通过（6）** | **Claude Code**、**OpenAI Codex**、**Antigravity (`agy`)**、**Cursor Agent**、**OpenCode**、**DeepSeek** | `stream-json`、`jsonl`、原生 **ACP (JSON-RPC 2.0)**、OpenAI 兼容 SSE |
| **扩展适配（11）** | **Gemini CLI**、**GitHub Copilot**、**Cline**、**Kimi Code**、**Qwen Code**、**Kilo Code**、**Factory Droid**、**Auggie**、**Goose**、**Devin**、**Warp Oz** | 原生 ACP、`stream-json`、CLI 适配器 |

---

## 快速开始

### 环境要求

- **Node.js 20+** 与 **pnpm 9+**
- 本机安装至少一款支持的 AI 编程 CLI（如 `claude`、`codex`、`agy`、`cursor-agent`、`opencode`），或在 **设置 → 平台** 中填入 DeepSeek API Key。

### 开发模式运行

```bash
git clone https://github.com/NeoHotaru/mutucode.git
cd mutucode
pnpm install
pnpm dev
```

浏览器打开 **http://127.0.0.1:4173** 即可使用。

### 生产构建（单端口运行）

```bash
pnpm build
pnpm start
```

编译前端并由后端单端口统一托管于 **http://127.0.0.1:4174**。

### 类型检查与单测

```bash
pnpm typecheck
pnpm test
```

---

## 项目结构

```text
mutucode/
├── shared/          # 前后端共享 TypeScript 类型（画布、DAG 节点、设置、WebSocket 事件）
├── server/
│   └── src/
│       ├── index.ts       # Express + WebSocket 服务（严格本机回环校验与防跨站保护）
│       ├── api.ts         # REST 接口（画布、DAG 调度、排队/插话、Git、设置）
│       ├── dagEngine.ts   # DAG 拓扑调度器、群聊辩论/断点续跑引擎、返工与排队机制
│       ├── drivers/       # 17 家平台驱动（stream-json/jsonl、ACP JSON-RPC 2.0、DeepSeek SSE）
│       ├── worktree.ts    # 单节点 Git Worktree 自动创建与回收
│       └── workspace.ts   # 工作区文件浏览、Git Diff/还原、本机开发端口探测
├── web/
│   └── src/
│       ├── components/    # React Flow 画布、对话线程视图、模型选择器、设置与右侧审查栏
│       ├── lib/           # 应用图标画廊与动态 Favicon 同步
│       └── i18n.ts        # 中 / 英 / 日国际化词条
└── tests/                 # Vitest 单元测试（覆盖 DAG 引擎、API/WS、ACP、SSE 及 17 家驱动）
```

---

## 安全与本地优先

- **仅监听本地回环 `127.0.0.1`**。浏览器通过界面自身的来源访问 REST 和 WebSocket。预览页在隔离来源中运行，模型输出里的外链图片需要点击打开。
- **本地存储**。画布、设置和平台配置保存在 `~/.nodemesh/`。运行节点时，提示词和工具结果会发送给选定的平台。
- **执行权限**。DeepSeek 的工作区模式提供文件工具，Shell 命令需要完全权限。已安装的 CLI 由各自的沙箱和配置控制。运行节点前，请确认工作区可信并核对所选 CLI 的权限。Git Worktree 用于分开各节点的工作副本。
- **节点交接**。交接到完全权限、更高权限或其他工作区时，需要用户直接运行目标节点。跨越这些边界的返工需要用户发起。连线的节点可将提示词和工具输出发送给其各自配置的平台。
- **平台进程**。子进程只接收运行所需和所选平台允许的环境变量。ACP 工作区模式只会自动放行支持的文件操作，并核查目标路径。CLI 直接执行的操作由各自的沙箱和系统权限约束。
- **API 凭据**。远程 DeepSeek 兼容端点需要 HTTPS。切换端点时请为新端点填写密钥。没有保存密钥时，环境变量 `DEEPSEEK_API_KEY` 仅用于 DeepSeek 官方端点。Windows 使用当前用户的 DPAPI 保护保存的密钥，并在首次读取时迁移旧密钥。其他平台使用权限受限的本地文件。
- **诊断日志**。自动遮蔽常见的令牌格式和凭据字段。分享诊断报告前请检查其中的内容。

---

## 开源协议

[MIT](LICENSE) © 2026 [NeoHotaru](https://github.com/NeoHotaru)
