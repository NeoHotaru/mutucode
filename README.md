<div align="center">
  <img src="web/public/app-icon.png" width="96" height="96" alt="MutuCode Logo" />
  <h1>MutuCode</h1>
  <p><strong>Visual DAG Multi-Agent Coding &amp; Debate Workbench</strong></p>
  <p>
    Orchestrate multiple local AI coding CLIs &amp; APIs in one visual graph — debate, cross-review, fan-out <code>1 + N + 1</code> workflows, and converge on production-ready code.
  </p>
  <p>
    <a href="README_ZH.md">中文文档</a> ·
    <a href="#quick-start">Quick Start</a> ·
    <a href="#supported-providers">17 Providers</a> ·
    <a href="#architecture">Architecture</a>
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
    <img src="docs/screenshots/canvas-light.png" alt="MutuCode 1+3+1 Multi-Agent DAG Canvas" width="100%" />
  </picture>
  <p><em>1 + 3 + 1 Multi-Agent DAG Canvas — Architecture Council fanning out to isolated specialist worktrees and converging into Final Review</em></p>
</div>

---

## Why MutuCode?

Single-agent coding sessions suffer from blind spots and context drift. **MutuCode** (*Mutual + Code*) lets you wire your existing local coding agents (Claude Code, Codex, Antigravity, Cursor, OpenCode, DeepSeek, and more) onto a **visual DAG canvas** so they can challenge each other's designs, split parallel workstreams, and synthesize verified deliverables — all running locally against your own Git repository.

### Key Capabilities

- **Visual DAG Orchestration (`1 + N`, `1 + N + 1`, `N + 1 + N`)**
  - Wire arbitrary directed acyclic graphs with automatic topological layout, concurrency throttling (`maxConcurrentNodes`), `<delegate to="...">` task fan-out, and `@Title` downstream autocomplete.
  - Supports **Manual Approval Gates** (review & approve each layer or click **Approve All**) and **Auto Cascade** end-to-end execution.
  - Downstream agents can bounce blockers back upstream via `<rework to="...">` without re-running already-finished sibling branches.
- **Multi-Model Council (Debate & Relay)**
  - Merge multiple models into a single council node for **1–6 round Debate** (with optional `[CONSENSUS]` early convergence) or sequential **Relay** handoffs.
  - **Drag-to-reorder speaking order** with smooth FLIP spring animation (preserves CLI session IDs; active debates finish undisturbed and new order takes effect on the next conversation).
  - **Checkpoint & Resume**: if any model times out or fails mid-debate, resume directly from the exact interrupted speaker and round without re-running completed models.
- **Mid-Run Queue & Immediate Steer**
  - Keep typing while an agent or council is running: press `Enter` to **Queue** (delivers automatically right after the current turn or speaker finishes), or press `Alt+Enter` / click **Steer Now** to interrupt cleanly, preserve partial output, and steer immediately.
- **Per-Node Git Worktree Isolation & Built-in Inspector**
  - Toggle isolated Git worktrees per node so parallel coding agents never clobber each other's files.
  - Built-in right inspector with live **Git Diff & Revert**, **Workspace File Viewer**, **Deliverables Summary**, **Activity Timeline**, and **Embedded Preview Browser**.
- **Diagnostics & 1-Click Smoke Testing**
  - Secret-scrubbed wire diagnostics and 1-click smoke tests per provider right inside **Settings → Providers**.
- **Minimalist Workbench + Customizable Appearance**
  - Light / Dark / System themes, 6 curated palettes, customizable **App Icon Gallery** (live sidebar + browser tab favicon sync), and `EN / 中文 / 日本語` localization.

<div align="center">
  <img src="docs/screenshots/council-debate.png" alt="MutuCode Multi-Model Council Debate" width="100%" />
  <p><em>Multi-Model Council Debate — Claude Sonnet 5.5, GPT-6.1-Sol, Gemini 4 Neon &amp; DeepSeek cross-reviewing in one thread with mid-run queue/steer and drag-to-reorder speaking order</em></p>
</div>

---

## Supported Providers

MutuCode auto-detects installed CLIs and configured API keys on your machine — no vendor lock-in or extra proxy required.

| Tier | Providers | Protocols |
| :--- | :--- | :--- |
| **Live-Verified Core (6)** | **Claude Code**, **OpenAI Codex**, **Antigravity (`agy`)**, **Cursor Agent**, **OpenCode**, **DeepSeek** | `stream-json`, `jsonl`, **ACP (JSON-RPC 2.0)**, OpenAI-compatible SSE |
| **Experimental / Extended (11)** | **Gemini CLI**, **GitHub Copilot**, **Cline**, **Kimi Code**, **Qwen Code**, **Kilo Code**, **Factory Droid**, **Auggie**, **Goose**, **Devin**, **Warp Oz** | Native ACP, `stream-json`, CLI print adapters |

---

## Quick Start

### Prerequisites

- **Node.js 20+** and **pnpm 9+**
- At least one supported coding CLI installed locally (e.g. `claude`, `codex`, `agy`, `cursor-agent`, `opencode`) **or** a DeepSeek API key configured in **Settings → Providers**.

### Development Mode

```bash
git clone https://github.com/NeoHotaru/mutucode.git
cd mutucode
pnpm install
pnpm dev
```

Open **http://127.0.0.1:4173** in your browser.

### Production Build (Single Port)

```bash
pnpm build
pnpm start
```

Serves both the API/WebSocket server and the compiled frontend at **http://127.0.0.1:4174**.

### Run Tests & Typecheck

```bash
pnpm typecheck
pnpm test
```

---

## Architecture

```text
mutucode/
├── shared/          # Shared TypeScript domain models (Canvas, DAG nodes, Settings, WS events)
├── server/
│   └── src/
│       ├── index.ts       # Express + WebSocket server (strict loopback CORS & Origin allowlist)
│       ├── api.ts         # REST routes for canvases, DAG execution, queue/steer, git, settings
│       ├── dagEngine.ts   # Topological DAG scheduler, council debate/checkpoint engine, rework/queue
│       ├── drivers/       # 17 provider adapters (CLI stream-json/jsonl, ACP JSON-RPC 2.0, DeepSeek SSE)
│       ├── worktree.ts    # Managed per-node Git worktree lifecycle
│       └── workspace.ts   # Safe workspace file browser, git diff/revert, local preview port scanner
├── web/
│   └── src/
│       ├── components/    # React Flow DAG Canvas, NodeThreadView, ModelPicker, Settings, RightInspector
│       ├── lib/           # Brand icons gallery, live favicon sync, utilities
│       └── i18n.ts        # English / Chinese / Japanese translations
└── tests/                 # Vitest suite covering DAG engine, API/WS, ACP, SSE, and all 17 drivers
```

---

## Security & Local-First Design

- **Loopback-only binding (`127.0.0.1`).** The browser uses the UI's own origin for REST and WebSockets. Embedded previews run with an opaque origin. Remote images in model output open on click.
- **Local storage.** MutuCode saves canvases, settings, and provider configuration in `~/.nodemesh/`. Prompts and tool results go to the selected provider when a node runs.
- **Execution permissions.** DeepSeek Workspace mode has file tools. Shell commands require Full mode. Installed CLIs enforce their own sandbox and permission settings. Use trusted workspaces and check the selected CLI's permissions before running a node. Git worktrees separate working copies.
- **Agent handoffs.** Run the target node directly to approve handoffs into Full mode, a higher permission level, or a different workspace. Rework proposals that cross those boundaries wait for a user to request rework. Linked nodes can share prompt and tool output with their configured providers.
- **Provider processes.** Child processes receive runtime variables and a short allowlist for the selected provider. ACP Workspace automatically approves supported file operations with verified workspace locations. An agent's own CLI and operating-system sandbox govern operations it runs directly.
- **API credentials.** Remote DeepSeek-compatible endpoints require HTTPS. Enter a key for a new endpoint. `DEEPSEEK_API_KEY` is used with the official DeepSeek endpoint when a stored key is absent. Windows uses current-user DPAPI for saved keys and migrates legacy keys on first access. Other platforms use a local permission-restricted file.
- **Diagnostics.** Automatic redaction covers common token formats and credential fields. Review diagnostic output before sharing it.

---

## License

[MIT](LICENSE) © 2026 [NeoHotaru](https://github.com/NeoHotaru)
