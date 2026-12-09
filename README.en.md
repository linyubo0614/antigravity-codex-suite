<div align="center">

# Antigravity Codex Suite

**Let Gemini (Google Antigravity) orchestrate your local OpenAI Codex CLI — with live incremental progress, diff-grounded human explanations, conversation replay, and a native 3-model quota monitor.**

[简体中文](./README.md) | **English**

[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](./LICENSE)
[![Zero Dependencies](https://img.shields.io/badge/Dependencies-Zero%20(Stdlib%20Only)-blue.svg)](#architecture)
[![Antigravity Native](https://img.shields.io/badge/Google%20Antigravity-MCP%20%2B%20Native%20Sidecar-orange.svg)](#components-optional--decoupled)

</div>

---

## Why This Suite Exists

Working with multiple AI coding agents often means constant context switching:

- **Gemini (Antigravity)** excels at natural communication, large-context exploration, planning, and explaining changes clearly — while **OpenAI Codex (GPT)** excels at rigorous deep coding, refactoring, and multi-step engineering execution, yet tends to communicate tersely.
- Native `codex mcp-server` was removed in newer Codex CLI releases (`0.154+`), and naive synchronous MCP wrappers hit client timeouts (30–60s) or suffer from Windows PowerShell CP936 garbling and non-TTY stdin hangs.
- Tracking separate 5-hour and weekly subscription quotas across **Antigravity Gemini**, **Antigravity Claude/GPT**, and **local OpenAI Codex** normally forces you to jump between tools.

**Antigravity Codex Suite** solves all of this with **two completely decoupled, zero-dependency Antigravity plugins** that can be installed **individually** or **all-in-one**.

---

## Components (Optional & Decoupled)

| Plugin | What It Does | Can Install Standalone? |
| :--- | :--- | :---: |
| **`codex-orchestrator`** | Async stdio MCP bridge (`codex_start` / `codex_wait` / `codex_resume` / `codex_cancel`) + command-first routing rules + diff-grounded anti-parrot explanation SOP + optional **Codex Conversation Replay** Sidecar UI (`/global` & `/pane`) | Yes |
| **`tri-quota-monitor`** | Native Antigravity Sidecar UI showing **Gemini**, **Claude & GPT (Antigravity)**, and **Codex / GPT (ChatGPT subscription)** 5-hour & weekly remaining quotas side by side via official `agy usage --json` and `codex app-server` v2 RPC | Yes |

### Highlights

- **Best of Both Worlds (1+1 > 2 Synergy)**: Gemini excels at human-first communication — turning rough, ambiguous ideas into clear specifications, well-structured task briefs, and plain-language explanations that set Codex up for success. OpenAI Codex (GPT) brings disciplined, rigorous engineering — handling deep refactors, edge-case debugging, and relentless test verification. Combining **Gemini's communicability** with **GPT's engineering rigor** creates a self-reinforcing workflow: you talk naturally to Gemini and reliably receive high-quality engineering work.
- **Command-First & Quota-Balanced Routing**: Gemini handles everyday tasks by default. Say *"hand this to GPT/Codex"* to delegate immediately, or let Gemini proactively prompt you with `ask_question` when a task is complex or high-stakes.
- **Anti-Parrot Human Explanations**: Never copy-pastes raw Codex logs or terse JSON. Gemini inspects the real `git_diff_stat`, `git_diff_excerpt`, and `untracked_files`, verifies tests (L1/L2 anti-cheating checks), and explains *what changed, why it works, what was tested, and what to decide next* in plain language.
- **Live Incremental Progress Without Spam**: Polls `codex exec --json` incrementally in short windows (dramatically reducing MCP timeout risk on long jobs), reports concise updates only when substantive new progress arrives, stays silent during deep thinking, and warns after 90s of silence.
- **Zero Third-Party Dependencies & Zero Credential Snooping**: Pure Python 3 standard library + pure Node.js standard library. Never reads `~/.codex/auth.json` and never uses unofficial reverse proxies.

---

## Screenshots

### 1. Live Incremental Progress in Antigravity Chat
![Live Progress](./docs/images/live-progress.png)

### 2. Structured Task Brief Compiled by Gemini
![Gemini Structured Task Brief](./docs/images/task-brief.jpg)

### 3. Native `Codex 对话` Conversation Replay Sidecar
![Codex Conversation Replay](./docs/images/codex-history.jpg)

### 4. Native `三模型额度` 3-Model Side-by-Side Quota Monitor
![Tri-Model Quota Monitor](./docs/images/tri-quota-monitor.jpg)

---

## Prerequisites

- **Google Antigravity** (with `agy` CLI in `PATH` for `tri-quota-monitor`)
- **Python 3.10+** (tested on Python 3.12)
- **Node.js 18+** (for the native Sidecar UIs)
- **OpenAI Codex CLI** (`@openai/codex` `0.154+`, tested on `0.174.0`, already signed in via `codex login`)

---

## Installation

Clone the repository first:

```bash
git clone https://github.com/linyubo0614/antigravity-codex-suite.git
cd antigravity-codex-suite
```

### Option 1: One-Click Install Everything (Recommended)

Installs **both** global plugins (`codex-orchestrator` with Conversation Replay UI + `tri-quota-monitor`) into `~/.gemini/config/plugins/`, automatically detecting your local `python` and `codex` paths with zero manual editing:

```bash
python scripts/install.py --all
```

### Option 2: Install Plugins Individually (Optional Selection)

```bash
# Install ONLY the Codex Orchestrator + Conversation Replay Sidecar
python scripts/install.py --only codex-orchestrator

# Install ONLY the Codex Orchestrator MCP bridge (without the Conversation Replay Sidecar UI)
python scripts/install.py --only codex-orchestrator --without-history-ui

# Install ONLY the 3-Model Quota Monitor Sidecar
python scripts/install.py --only tri-quota-monitor
```

### Dry-Run, Custom Paths, & Uninstall

```bash
# Preview changes without modifying any files
python scripts/install.py --all --dry-run

# Manually specify python or codex executables if not on PATH
python scripts/install.py --all --python-exe "/path/to/python" --codex-exe "/path/to/codex"

# Uninstall one or both plugins cleanly
python scripts/install.py --uninstall tri-quota-monitor
python scripts/install.py --uninstall all
```

### Enable in Antigravity

1. Restart or reload **Google Antigravity** so newly installed global Sidecars and MCP servers are picked up.
2. Open **Extensions / Plugins** and confirm **`codex-orchestrator`** and/or **`tri-quota-monitor`** are enabled. If a Sidecar entry does not appear right away, verify there are no duplicate backup directories claiming the same plugin `name` under `~/.gemini/config/plugins/` and confirm the plugin is not disabled in `~/.gemini/config/config.json`.
3. For seamless zero-prompt delegation in new chats, set the composer approval mode to **Auto** and choose **"Yes, and always allow"** the first time `codex_start` / `codex_wait` runs.

---

## Architecture

```mermaid
flowchart LR
    U[User] <--> G["Gemini (Antigravity)<br/>Command-First Orchestrator & Translator"]
    G <-->|Async Stdio MCP<br/>codex_start / codex_wait / codex_resume| B["codex_async_mcp.py<br/>(Pure Python Stdlib)"]
    B -->|UTF-8 stdin + JSONL stream<br/>--output-schema| C["codex.exe exec / resume<br/>(OpenAI Codex CLI)"]
    C <--> R[Git Workspace]
    B -->|events.jsonl / report.json| J["~/.codex/orchestrator_jobs/"]
    J -.->|Read-only| H["Sidecar: Codex Conversation Replay"]
    Q["Sidecar: Tri-Model Quota Monitor"] -.->|agy usage --json| A["Antigravity CLI"]
    Q -.->|codex app-server v2 RPC<br/>account/rateLimits/read| C2["Local Codex App Server"]
```

---

## Repository Structure

```text
.
├── README.md                                 # Simplified Chinese documentation (default)
├── README.en.md                              # English documentation
├── LICENSE                                   # MIT License
├── GEMINI.md                                 # Workspace Gemini orchestrator rules template
├── AGENTS.md                                 # Codex execution & anti-cheating rules template
├── docs/images/                              # Showcase screenshots
├── codex-history-ui/                         # Source for the Codex Conversation Replay Sidecar
├── plugins/
│   └── tri-quota-monitor/                    # Standalone 3-Model Quota Monitor Sidecar plugin
├── .agents/
│   ├── hooks.json                            # Opt-in strict write guard hook (default allow)
│   ├── scripts/guard_orchestrator_writes.py  # Strict mode guard (ENFORCE_ORCHESTRATOR_STRICT=1)
│   └── plugins/codex-orchestrator/           # Workspace Codex Orchestrator plugin & MCP server
└── scripts/
    ├── install.py                            # Unified modular & all-in-one installer
    ├── install_codex_orchestrator.py         # Orchestrator-focused sync/install helper
    └── tests/                                # Installer unit tests
```

---

## Running Tests

```bash
# Unified & orchestrator installer tests
python -m unittest discover -s scripts/tests -v

# Async MCP bridge tests
python -m unittest discover -s .agents/plugins/codex-orchestrator/tests -v

# Write-guard hook tests
python -m unittest discover -s .agents/tests -v

# Sidecar UI unit tests (Node.js)
node codex-history-ui/sidecars/codex_history/tests/test_codex_history.mjs
node plugins/tri-quota-monitor/sidecars/tri_quota/tests/test_tri_quota.mjs
```

---

## License

[MIT](./LICENSE)
