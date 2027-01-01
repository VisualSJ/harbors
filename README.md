<div align="center">

<img src="./frontend/public/favicon.svg" alt="Harbors Logo" width="72" height="72" />

# Harbors

**Local-first multi-host, multi-agent workspace and persistent terminal**

Run **Claude Code**, **Codex**, **Antigravity**, and **ACP** agents across isolated Git worktrees and multiple machines — backed by a persistent headless daemon, desktop & mobile parity, and an optional personal Kanban board.

[![CI](https://github.com/itharbors/harbors/actions/workflows/ci.yml/badge.svg)](https://github.com/itharbors/harbors/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](./LICENSE)
![Node.js >= 22.5.0](https://img.shields.io/badge/Node.js-%3E%3D22.5.0-339933?logo=node.js&logoColor=white)
![pnpm 11](https://img.shields.io/badge/pnpm-11-F69220?logo=pnpm&logoColor=white)
![TypeScript 5.8](https://img.shields.io/badge/TypeScript-5.8-3178C6?logo=typescript&logoColor=white)

[Quick Start](#quick-start) · [Why Harbors](#why-harbors) · [How It Works](#how-it-works) · [CLI Cheat Sheet](#cli-cheat-sheet) · [Architecture](#architecture) · [简体中文](./README.zh-CN.md)

</div>

---

## Why Harbors

Working across multiple repositories and AI coding agents usually means juggling a dozen terminal tabs: manually creating Git worktrees, re-pasting personal instructions, babysitting permission prompts, and losing visibility whenever you close your laptop or step away.

Harbors brings your agents, terminals, and machines into a single **local-first workbench**:

| What you get | Traditional multi-terminal setup | Harbors |
| :--- | :--- | :--- |
| **Native agent experience** | Rigid wrapper workflows or scattered raw terminals | Ordinary project chats use repository instructions. Switch each agent's native permission modes (`Plan` / `Request Review` / `Accept Edits` / `Auto` / `Turbo`) from the composer bar, with `/` & `$` skill completion, `@` file references, and CLI shortcuts. |
| **Persistent sessions & terminals** | Closing a window or disconnecting interrupts your view | Headless background daemon (`node:sqlite` + `@xterm/headless`) keeps agent sessions and POSIX PTY terminals alive across browser reloads and daemon restarts. |
| **Bots and project sessions** | Copy-pasting preferences and rules into every new chat | **Persistent Bots** maintain transparent `SOUL.md` / `MEMORY.md` files and can start project child sessions or contact another Bot on request. |
| **Multi-host and mobile access** | Separate machines are hard to manage from a phone | Pair your own devices. Desktop and mobile support equivalent actions through the same access path. The [official isolated workspace](./docs/security/permission-matrix.md) limits host management. |
| **Optional Tasks plugin** | Tracking personal work across chats | Track tasks yourself or assign a Bot. Start explicitly or set a schedule. Resolving a dependency alone does not request a new run. |

---

## Quick Start

### Prerequisites

| Tool | Requirement |
| :--- | :--- |
| **Node.js** | `>= 22.5.0` (uses built-in `node:sqlite`; tested on Node 22 and 24) |
| **pnpm** | `11.x` (`corepack enable && corepack prepare pnpm@11 --activate`) |
| **Git** | Required for project & Git worktree management |
| **Python 3** *(recommended)* | Allocates zero-native-build POSIX PTYs on macOS / Linux (falls back to pipes if absent) |
| **Agent CLIs** *(optional)* | Any installed coding agent CLI (`claude`, `codex`, `agy`, or ACP-compatible agents) |

### Install & Launch

```bash
# 1. Clone and enter the repository
git clone https://github.com/itharbors/harbors.git
cd harbors

# 2. Install dependencies and build backend, CLI, and frontend
pnpm install
pnpm build

# 3. Launch the background daemon and local web workbench (http://127.0.0.1:4310)
pnpm start
```

> **Optional — add `harbor` to your `PATH`:**
> ```bash
> pnpm --filter @harbor/cli link --global
> harbor start
> ```
> The browser opened by `harbor start` authenticates automatically. Another browser on the same computer can request access at `http://127.0.0.1:4310/`. On a phone, use the [pairing link or QR code](./docs/guides/usage/lan-access.md) from the host’s connection settings and verify the host and pairing code.

### First 30 Seconds

1. **Add a project or create an isolated Git worktree**: add a local repo from the sidebar, or run:
   ```bash
   harbor ws create my-feature --repo /path/to/repo
   ```
2. Install the Agent plugin on the target host from **Agents → +** before starting a chat. Hosts ship without plugins. Before upgrading, install the plugins used by existing Bots and sessions.

   From the project menu, choose **New Chat** to start the engine on your first message. The same menu lets you resume a supported local CLI session or open a persistent terminal.
3. **Or drive everything from the CLI**:
   ```bash
   harbor session start --project my-feature --kind codex --prompt "Inspect build scripts and run tests" --wait
   ```

---

## How It Works

The [product guide](./docs/design/README.md) covers Tasks, Bots, Projects, Agents, and Settings. See the [feature map](./docs/design/information-architecture.md) for how they work together.

```mermaid
flowchart LR
  U["User"] --> P["Project"]
  P --> C["Project chat"]
  P --> T["Persistent terminal"]
  U --> B["Bot chat"]
  U --> K["Tasks"]
  K -.->|"Explicit start or scheduled run"| B
  B -->|"Same host"| W["Project child session"]
  W -->|"Report result"| B
  B -.->|"On explicit request"| R["Another Bot"]
```

- **Project context**. Ordinary project chats use repository instructions without Bot memory. Side questions include the selected text and recent conversation context. Bot and Task can be enabled independently. A Bot session can open child sessions in local projects. Disabling a plugin preserves its data. Active dispatches or unresolved reports can block shutdown. Re-enable Bot to refresh its catalog and resume report reconciliation.
- **Daemon lifecycle control**:
  - `harbor daemon status` — inspect running daemon & socket health
  - `harbor daemon restart` — hot-restart daemon while preserving active sessions and terminals
  - `harbor daemon stop` — gracefully shut down managed sessions and workbench

---

## CLI Cheat Sheet

All commands support `--json`, `--home <path>`, `-h` / `--help`, and `-v` / `--version`.

| Area | Common Commands |
| :--- | :--- |
| **Agent Sessions** | `harbor session start --project <id> --prompt "..." --wait` · `harbor session send --id <id> --prompt "..." --wait` · `harbor session list` · `harbor agent approve <sessionId> <requestId>` |
| **Project child sessions** | `harbor session child start --workspace <id> --prompt "..."` · `harbor session child wait --dispatch <id>` · `harbor session child read --dispatch <id>` |
| **Projects & Worktrees** | `harbor ws list` · `harbor ws create <name> [--repo <path>] [--base <ref>]` · `harbor ws rm <id> [--destroy]` |
| **Headless Terminals** | `harbor term new --ws <workspaceId>` · `harbor term ls` · `harbor term send <sessionId> "<cmd>" --enter` · `harbor term kill <sessionId>` |
| **Task Kanban** | `harbor task create --title "..." [--bot <botId>]` · `harbor task list` · `harbor task start <id>` · `harbor task complete <id>` · `harbor task import <IssueURL>` |
| **Daemon** | `harbor start` · `harbor daemon start` · `harbor daemon status` · `harbor daemon restart` · `harbor daemon stop [--preserve]` |

---

## Architecture

Harbors enforces a strict **five-level (eight-package) unidirectional DAG** across workspace packages using TypeScript Project References (`tsc -b`) and `dependency-cruiser`:

```text
harbors/
├── contracts/       L0   @harbor/contracts      Zero-dependency schemas, events, ports, identity contracts & wire codecs (Zod)
├── pty/             L1-A @harbor/pty            Headless POSIX PTY engine, VT snapshot (@xterm/headless) & flow control
├── agent-adapters/  L1-B @harbor/agent-adapters Adapters for Claude Code, Codex, Antigravity, ACP & .harbor-agent plugins
├── hub/             L1-C @harbor/hub            E2EE gateway with deployment-specific web hosting
├── core/            L2   @harbor/core           Domain services: SQLite storage, workspace, session, worker, bot & isolated task
├── server/          L3   @harbor/server         Composition root & daemon: E2EE v2, authorization, audit logs, optional LAN TLS & RPC
├── cli/             L4-A @harbor/cli            `harbor` CLI client (connects to server over Unix domain socket)
├── frontend/        L4-B @harbor/frontend       React 19 + Vite 6 + xterm.js workbench (standalone trusted origin or local WB)
├── tests/                Unit, E2E, security (SEC-01..SEC-12), and real-CLI integration suites (Vitest)
└── docs/                 Architecture specs, wire protocols, threat model, UI design tokens, ADRs & guides (Chinese)
```

### Security Architecture Highlights

- **Access paths**. LAN and official relay access are off by default. A self-hosted Hub may serve the UI. The official gateway forwards encrypted traffic. A trusted bootstrap page authenticates the browser and verifies the isolated workspace supplied by the target host. See [deployment modes](./docs/architecture/system-overview.md).
- **Application-Layer E2EE v2 & Optional LAN TLS**: Remote browsers and paired hosts authenticate via Ed25519 identity keys, `#pair` zero-knowledge invites, bidirectional 6-digit SAS verification, and X25519 + HKDF-SHA256 + AES-256-GCM transcript-bound encryption. Embedded LAN Hub supports optional fail-closed local TLS (`0o600`, no symlinks, no silent HTTP fallback).
- **Device trust**. Pair only devices you control. A paired full workspace can run commands and manage the host. Managed agents have separate restrictions. Task ledger sharing is opt-in. See [access limits](./docs/security/permission-matrix.md).
- **Release & Plugin Integrity**: Production builds inject SHA-384 Subresource Integrity (SRI) into `frontend/dist/index.html`, accompanied by Ed25519-signed `release-manifest.json` verification, SHA-256 integrity checks against `agents-index.json` for unsigned online `.harbor-agent` packages, and strict `0o700`/`0o600` symlink-free filesystem & caller-identity boundaries for Agent adapters.

### Development & Quality Gates

```bash
pnpm check                 # Run the local quality gate
pnpm test:product          # Run Playwright journeys separately against the built workbench
pnpm build                 # Build backend, CLI, and frontend bundle (with build-time SRI)
pnpm check:docs            # Check documentation links, indexes, and record status
pnpm check:arch            # Verify five-level (eight-package) unidirectional module & plugin boundaries
pnpm check:compat          # Verify package version alignment, compat chain & V1 fixtures
pnpm check:frontend-async  # Verify frontend async closure & session navigation invariants
pnpm test:zero-egress      # Run static bundle scan + 3-layer zero-egress verification (SEC-01)
pnpm test:security         # Run complete security suite gate with 0-skip enforcement (SEC-12)
pnpm test                  # Run unit and E2E tests
pnpm test:main             # Enforce main-flow coverage and <60s runtime budget
```

See the [repository rules](./AGENTS.md), [browser test setup](./docs/guides/contributing/testing-strategy.md#三层自动化测试), and [documentation index](./docs/README.md).

## License

Licensed under the [Apache License, Version 2.0](./LICENSE). See [NOTICE](./NOTICE) for attribution details.
