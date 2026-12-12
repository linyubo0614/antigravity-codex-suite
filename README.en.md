<div align="center">

# Antigravity Codex Suite

### Talk Naturally to Gemini. Delegate Heavy Engineering to Local Codex. Get Diff-Grounded Explanations Back.

[简体中文](./README.md) | **English**

[![License: MIT](https://img.shields.io/badge/License-MIT-2ea44f.svg)](./LICENSE)
[![Zero Dependencies](https://img.shields.io/badge/Dependencies-Zero%20%28Stdlib%20Only%29-0969da.svg)](#architecture)
[![Antigravity](https://img.shields.io/badge/Google%20Antigravity-MCP%20%2B%20Native%20Sidecar-f97316.svg)](#components-optional--decoupled)
[![Codex CLI](https://img.shields.io/badge/OpenAI%20Codex-0.154%2B%20Verified-10a37f.svg)](#prerequisites)

[Why 1+1 > 2](#why-this-suite-11--2-synergy) · [Screenshots](#screenshots) · [Install via Agent](#option-1-let-antigravity-install-it-for-you-recommended) · [CLI Install](#option-2-manual-cli-installation) · [Daily Prompts](#daily-workflow-cheat-sheet) · [FAQ](#faq--troubleshooting)

</div>

## 1.3 · Review code in plain language

Say **“Dual review my changes”** in Gemini in the target project. Then try **“Fix findings 1 and 3”** or **“Review again”**. No tool names or UI setup required.

| Ask Gemini | Behavior |
| --- | --- |
| Quick review | Gemini inspects the code without starting a Codex job |
| Ask Codex to review | Codex reviews the tracked diff in read-only mode |
| Dual review | Gemini and Codex review independently, then Gemini merges and numbers findings by severity with attribution |
| Strict review | Both also check callers, edge cases, error paths, concurrency and test coverage |
| Fix finding 1 / Fix all findings | Verify the latest report and diff fingerprint before changing selected or all confirmed items |
| Review again | Repeat the last mode and list resolved, outstanding and new findings |
| Undo the last fix | Run rollback preflight first and wait for separate confirmation |

### Optional review buttons (off by default)

1. In the **Codex History** panel, check **Review buttons** at the top. The preference is local. Enabling it only reveals the toolbar.
2. **Dual review** sends a request to the active Gemini conversation. Read the numbered report there. Its workspace determines the target, regardless of the selected history card.
3. **Fix findings** accepts numbers such as `1, 3` and asks for confirmation before sending an edit request. **Review again** starts a fresh dual review.
4. Uncheck to hide the toolbar. Natural language still works. If no conversation is attached, copy the prompt into Gemini. If delivery is uncertain, check the conversation before retrying.

Requires a Git repository with a commit. The default scope is staged and unstaged changes to tracked files against HEAD, excluding untracked files. Reviews consume model quota. Keep follow-ups in the same conversation. Missing reports, ambiguous IDs or changed fingerprints require verification before edits. Buttons require the History panel. Natural language also works with the orchestrator installed without the panel.

### Other features

- **Share report** — From a delivery card, preview, edit and copy or save Markdown. Defaults include only status, file counts by type, test outcome and issue counts. The separate PR description includes paths and commands.
- **Codex draft & quota reminder** — Save one plain-text draft in local browser storage. Saving replaces the previous draft. With the panel visible, a live reading of at least 15% (5h) and 10% (weekly) prompts you to copy the task back into Gemini. No automatic dispatch. Changing origins or clearing site data can lose drafts.
- **Language** — Switch between English and 中文 in either panel. Save edits before reloading. Original task text, terminal output and model responses stay unchanged.

### Installation and version checks

Run from the repository root. Preflight previews changes without writing plugins. For a reproducible build, check out a trusted full commit SHA in a separate clone and use the version guard.

```sh
python scripts/install.py --preflight --all
python scripts/install.py --all --require-version 1.3.0
python scripts/install.py --versions
python scripts/doctor.py --summary
```

Replace `--all` in both commands with `--only tri-quota-monitor` or `--only codex-orchestrator` for one component. Version checks identify missing files, not content changes. The diagnostic summary omits paths and logs.

---

> **TL;DR**: A **zero-dependency, zero-credential-snooping** suite of two fully decoupled native plugins for **Google Antigravity**. Pair **Gemini's human-first communication** with **OpenAI Codex's disciplined engineering rigor**, backed by two native Sidecar UIs: a **Codex Conversation Replay** viewer and a **3-Model Side-by-Side Quota Monitor**.

---

## Why This Suite? (1+1 > 2 Synergy)

Using a single coding agent for everything forces uncomfortable trade-offs:

| Pain Point | Single Agent / Copy-Pasting Between Windows | With Antigravity Codex Suite |
| :--- | :--- | :--- |
| **Turning Ideas into Specs** | Dumping vague prompts into Codex causes drift or terse back-and-forth | **Gemini understands humans**: clarifies edge cases and compiles crisp, structured task briefs that set Codex up for success |
| **Deep Engineering Quality** | Broad generalist models can slip on multi-file refactors or subtle test regressions | **Codex (GPT) brings engineering rigor**: disciplined refactors, deep debugging, and relentless test verification |
| **Visibility & Explanations** | Scrolling raw terminal logs or reading parroted JSON blurbs | **Signal-only progress + diff-grounded explanations**: quiet while thinking, updates only on real milestones, explains actual `git diff` in plain language |
| **Quota Balance** | Delegating everything burns Codex limits fast while leaving Gemini idle | **Command-first + proactive `ask_question`**: Gemini handles everyday work by default; say *"hand this to GPT"* to delegate, or let Gemini ask on complex tasks |
| **Model & Reasoning Effort Control** | Stuck with a single default model unless you manually edit CLI config files | **Dual-channel model selector**: pick any available GPT model & reasoning effort from the `Codex 对话` topbar dropdowns or directly in chat — dynamically reads `models_cache.json` without touching `config.toml` |
| **Multi-Worker Codex Swarm** | Single-threaded delegation is slow and parallel agents clobber each other's files | **Codex Swarm team mode**: one Gemini coordinates multiple Codex workers in isolated Git worktrees with a live shared peer message board (`swarm_board.py`) and cumulative merge conflict preflight |
| **Safe Diff Review & Rollback** | Worried AI edits might break things and hard to inspect/undo | **Visual Diff Workbench + Strict Safe Rollback**: color-coded diffs & L1 checks inside each card, pre-rollback patch backup + conflict guard against overwriting your manual edits, inline rework, and 1-click PR summaries |
| **Quotas, Auto-Downgrade & ROI** | Checking 3 quota pools separately and hitting sudden 5h limits mid-task | **3-Model Quota + Smart Downgrade + ROI Analytics**: live weekly/5h cards, low-quota effort auto-downgrade & rate-limit handoff, plus an optional local ROI efficiency tab (auto-hidden when orchestrator isn't used) |

> [!TIP]
> **Best of Both Worlds**: Gemini turns rough natural language into high-precision engineering briefs, Codex executes with strict engineering discipline until tests truly pass, and Gemini verifies the real diff and explains every change back to you clearly — combining **Gemini's communicability** with **GPT's rigor**.

---

## Screenshots

<table>
  <tr>
    <td width="50%">
      <strong>1. Signal-Only Live Incremental Progress in Chat</strong><br/>
      <img src="./docs/images/live-progress.png" alt="Live Incremental Progress" />
    </td>
    <td width="50%">
      <strong>2. Topbar GPT Model &amp; Effort Selector + Structured Task Brief</strong><br/>
      <img src="./docs/images/task-brief.jpg" alt="Topbar Model Selector and Gemini Structured Task Brief" />
    </td>
  </tr>
  <tr>
    <td width="50%">
      <strong>3. Native Codex Conversation Replay (Safe Markdown + Collapsible JSON)</strong><br/>
      <img src="./docs/images/codex-history.jpg" alt="Codex Conversation Replay" />
    </td>
    <td width="50%">
      <strong>4. Native 3-Model Side-by-Side Quota Monitor</strong><br/>
      <img src="./docs/images/tri-quota-monitor.jpg" alt="Tri-Model Quota Monitor" />
    </td>
  </tr>
</table>

---

## Components (Optional & Decoupled)

Both plugins are **100% independent** — install everything with one command, or pick only what you need:

| Plugin | What It Provides | Mount Points | External Deps |
| :--- | :--- | :--- | :---: |
| **`codex-orchestrator`** | Async stdio MCP bridge (15 tools: single-job orchestration, model controls, `codex_rollback`, `codex_swarm_*` multi-worker worktrees & peer board, quota-aware downgrade & rate-limit handoff) + **Codex Conversation & Swarm Workbench** Sidecar (Markdown replay, red/green Diff, strict safe rollback, inline rework, PR summary, Swarm swimlanes & live peer board) | Global MCP + Global Rules + Sidebar & Aux Pane Sidecar | 0 (Pure Python & Node stdlib) |
| **`tri-quota-monitor`** | Side-by-side weekly & 5-hour quota cards for **Gemini**, **Claude & GPT (Antigravity)**, and **Codex / GPT (ChatGPT subscription)** + optional **ROI Efficiency Dashboard** tab (auto-hidden when no orchestrator jobs exist) | Sidebar & Aux Pane Native Sidecar (**0 MCP tool bloat**) | 0 (Pure Node stdlib) |

---

## Quick Start

### Prerequisites

- **Google Antigravity** (with `agy` CLI available for `tri-quota-monitor`)
- **Python 3.10+** (verified on Python 3.12)
- **Node.js 18+** (for the native Sidecar UIs)
- **OpenAI Codex CLI** (`@openai/codex` `0.154+`, verified on `0.174.0`, already signed in via `codex login`)

---

### Option 1: Let Antigravity Install It for You (Recommended)

Skip manual setup — **paste one of the prompts below directly into Antigravity** and let the agent check your environment, clone the repo, run the cross-platform installer, and verify everything cleanly:

#### A. Install Everything (Orchestrator + Conversation Replay + 3-Model Quota Monitor)

```text
Please install all plugins from https://github.com/linyubo0614/antigravity-codex-suite (codex-orchestrator + tri-quota-monitor):
1. Check that python, node, git, codex, and agy are available on this machine (do not read or print ~/.codex/auth.json or any credentials).
2. Clone the repository to a clean local folder (or git pull if already cloned).
3. Run `python scripts/install.py --all --dry-run` first to preview changes, then run `python scripts/install.py --all` to install globally into ~/.gemini/config/plugins/.
4. Verify there are no duplicate backup folders under ~/.gemini/config/plugins/ claiming the same plugin name, and summarize the installed paths and restart instructions.
```

#### B. Install Only One Plugin (Optional)

<details>
<summary><strong>Install ONLY <code>codex-orchestrator</code> (Async MCP Bridge + Conversation Replay)</strong></summary>

```text
Please install only the codex-orchestrator plugin from https://github.com/linyubo0614/antigravity-codex-suite (do not install tri-quota-monitor):
1. Verify python, node, git, and codex are available (never read any credentials).
2. Clone the repo and run `python scripts/install.py --only codex-orchestrator` (add `--without-history-ui` if I don't want the Conversation Replay Sidecar).
3. Report the detected python/codex paths and tell me how to restart and enable it in Antigravity.
```

</details>

<details>
<summary><strong>Install ONLY <code>tri-quota-monitor</code> (3-Model Quota Monitor Sidecar)</strong></summary>

```text
Please install only the tri-quota-monitor Sidecar plugin from https://github.com/linyubo0614/antigravity-codex-suite (do not install codex-orchestrator):
1. Verify python, node, git, agy, and codex are available (never read any credentials).
2. Clone the repo and run `python scripts/install.py --only tri-quota-monitor`.
3. Report the installation result and remind me to restart Antigravity to view it in the sidebar or right Aux Pane.
```

</details>

---

### Option 2: One-Line Install (No Manual Clone Required)

**Windows PowerShell:**
```powershell
irm https://raw.githubusercontent.com/linyubo0614/antigravity-codex-suite/main/scripts/install.ps1 | iex
```

**macOS / Linux Bash:**
```bash
curl -fsSL https://raw.githubusercontent.com/linyubo0614/antigravity-codex-suite/main/scripts/install.sh | bash
```

> One-line installers preflight selected dependencies and verify installed files. Run `python scripts/doctor.py` for full diagnostics. Add `--fix` to relocate conflicting backups.

### Option 3: Manual Clone & Selective CLI Installation

```bash
git clone https://github.com/linyubo0614/antigravity-codex-suite.git
cd antigravity-codex-suite
```

```bash
# Install everything (auto-detects local python & codex, adapts node.exe on Windows / node on macOS & Linux)
python scripts/install.py --all

# Or install selectively:
python scripts/install.py --only codex-orchestrator                       # Orchestrator + Conversation Replay UI
python scripts/install.py --only codex-orchestrator --without-history-ui  # Orchestrator MCP only (no Sidecar UI)
python scripts/install.py --only tri-quota-monitor                        # 3-Model Quota Monitor Sidecar only
```

<details>
<summary><strong>More Options: Dry-Run / Custom Executables / Safe Uninstall</strong></summary>

```bash
# Preview planned changes without touching disk
python scripts/install.py --all --dry-run

# Manually override python or codex paths if not on PATH
python scripts/install.py --all --python-exe "/path/to/python" --codex-exe "/path/to/codex"

# Safe manifest-scoped uninstall (only deletes files created by this installer; preserves user files)
python scripts/install.py --uninstall tri-quota-monitor
python scripts/install.py --uninstall all
```

</details>

### Enable & Zero-Prompt Setup in Antigravity

1. **Restart Antigravity** after installation so newly installed global Sidecars and MCP servers load.
2. Open **Extensions / Plugins** and confirm **`codex-orchestrator`** and/or **`tri-quota-monitor`** are enabled.
3. Set the composer approval mode to **Auto**, and click **"Yes, and always allow"** once on the first `codex_start` / `codex_wait` call for seamless delegation across any workspace or blank chat.

---

## Daily Workflow Cheat Sheet

| What You Say | What Happens |
| :--- | :--- |
| Normal coding, quick fixes, Q&A | **Gemini handles it directly** — fast response, keeps your Gemini quota productive |
| *"Hand this refactor to **GPT / Codex** and make sure tests pass"* | Gemini clarifies edge cases → compiles a structured brief → dispatches via `codex_start` → streams signal-only progress → inspects real `git diff` → explains in plain language |
| *"This core module is **complex and critical**, help me redesign it"* | Gemini detects a large task and **proactively calls `ask_question`** so you pick **Codex Swarm Parallel Team** / **Single Codex** / **Gemini Direct** (small tasks never auto-start Swarm) |
| *"Use **Swarm / a Codex team** to implement this feature"* | Whenever you mention Swarm/team, Gemini **actively uses `codex_swarm_create`** (e.g. builder + tester/reviewer) across isolated Git worktrees & live peer board |
| *"Ask **GPT** to audit this repo for bugs"* | Automatically dispatches with `sandbox="read-only"` (works even in blank / non-Git chats) |
| *"List available **GPT models**"* / *"Default to **`gpt-6.2-astra` with `high`** reasoning"* | Calls `codex_list_models` / `codex_set_defaults` and syncs with the Sidecar topbar dropdowns via `~/.codex/orchestrator_prefs.json` (never mutates `config.toml`) |
| *"Use **`gpt-6.2-sol` at `ultra`** for this investigation"* | Resolves by **per-task override > shared prefs/UI dropdown > Codex `config.toml`** and displays the model badge on the replay card |
| *"Safely **rollback** that last Codex task"* or click **Safe Rollback** in UI | Runs strict conflict preflight, backs up current working diff to a patch, and refuses to overwrite any manual edits you made afterward |
| Need a temporary hard lock preventing Gemini from editing business code | Set `ENFORCE_ORCHESTRATOR_STRICT=1` or create `.codex/strict_mode.lock` in the repo root |

---

## Architecture

```mermaid
flowchart LR
    U[User] <--> G["Gemini (Antigravity)<br/>Command-First Orchestrator & Translator"]
    G <-->|Async Stdio MCP<br/>codex_start / codex_wait / codex_list_models / codex_set_defaults| B["codex_async_mcp.py<br/>(Pure Python Stdlib)"]
    B -->|UTF-8 stdin + JSONL stream<br/>--output-schema| C["codex exec / resume<br/>(Local OpenAI Codex CLI)"]
    C <--> R[Git Workspace]
    B <-->|Shared model prefs| P["~/.codex/orchestrator_prefs.json"]
    B -->|events.jsonl / report.json| J["~/.codex/orchestrator_jobs/"]
    J -.->|Safe Markdown replay| H["Sidecar: Codex Conversation Replay"]
    P <-->|Topbar dropdown sync| H
    Q["Sidecar: Tri-Model Quota Monitor"] -.->|agy usage --json| A["Antigravity CLI"]
    Q -.->|codex app-server v2 RPC<br/>account/rateLimits/read| C2["Local Codex App Server"]
```

### Privacy & Engineering Guarantees

- **Zero Credential Snooping**: Neither plugin nor the installer ever reads `~/.codex/auth.json` or any local secret. Quotas come exclusively from official interfaces (`agy usage --json` and `codex app-server` v2 `account/rateLimits/read`).
- **Anti-Cheating L1/L2 Verification**: Codex returns a strict `report_schema.json` listing commands actually executed, while the bridge captures real `git diff` (covering unstaged, staged, and committed changes against the job's starting `HEAD`) so Gemini verifies the work independently.
- **Cross-Platform & Windows-Hardened**: Sends UTF-8 prompts over `stdin` directly to `codex` (preventing Windows CP936 garbling and non-TTY stdin hangs), cleans up full process trees on Windows (`taskkill /T /F` + Win32 fallback) and POSIX (`os.killpg`), and adapts `sidecar.json` commands (`node.exe` vs `node`) automatically.

---

## FAQ & Troubleshooting

<details>
<summary><strong>1. The Sidecar panel doesn't appear in the sidebar after restarting Antigravity?</strong></summary>

1. Make sure you installed **globally** into `~/.gemini/config/plugins/` (Antigravity only loads Sidecar UIs from global plugins, not workspace `.agents/plugins/`).
2. Ensure no duplicate backup folders (e.g. `codex-orchestrator.bak`) remain inside `~/.gemini/config/plugins/` — two folders declaring the same plugin `name` collide and one is dropped silently.
3. Confirm the plugin is not marked `"enabled": false` in `~/.gemini/config/config.json`.

</details>

<details>
<summary><strong>2. Why don't local Codex tasks appear in the ChatGPT web UI?</strong></summary>

Local `codex` CLI sessions stay on your machine and are not synced to `chatgpt.com` chat history. That is exactly why this suite includes the native **Codex Conversation Replay** Sidecar right inside Antigravity.

</details>

<details>
<summary><strong>3. Why am I prompted for approval every time Codex runs?</strong></summary>

Switch the Antigravity composer mode from *Ask* to **Auto**, and choose **"Yes, and always allow"** the first time `codex_start` and `codex_wait` run.

</details>

<details>
<summary><strong>4. Why doesn't this use <code>codex mcp-server</code> or <code>--full-auto</code>?</strong></summary>

OpenAI removed `codex mcp-server` and `--full-auto` starting in Codex CLI `0.154.0`. This suite natively targets `0.154+` (tested on `0.174.0`) using `codex exec` with `-s workspace-write` and `-c approval_policy="never"`.

</details>

---

## Development & Tests

```bash
# 1. Unified installer & doctor tests (12 tests)
python -m unittest discover -s scripts/tests -v

# 2. Async MCP bridge, safe rollback & Swarm tests (18 tests)
python -m unittest discover -s .agents/plugins/codex-orchestrator/tests -v

# 3. Optional write-guard hook tests (13 tests)
python -m unittest discover -s .agents/tests -v

# 4. Codex Conversation & Swarm Sidecar tests (22 tests)
node codex-history-ui/sidecars/codex_history/tests/test_codex_history.mjs

# 5. Tri-Model Quota & ROI Analytics Sidecar tests (11 tests)
node plugins/tri-quota-monitor/sidecars/tri_quota/tests/test_tri_quota.mjs

# 6. Run 7-point environment diagnostics (add --fix to relocate conflicting backups)
python scripts/doctor.py
```

---

## License & Support

Released under the [MIT License](./LICENSE). If this dual-AI workflow saves you context-switching and makes Codex a joy to work with, consider dropping a **Star ⭐** or opening an Issue / PR!
