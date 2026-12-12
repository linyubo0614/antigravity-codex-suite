<div align="center">

# Antigravity Codex Suite

### 只和 Gemini 聊天，让本地 Codex 实现具体困难任务，再由 Gemini 读懂 Diff 讲给你听

**简体中文** | [English](./README.en.md)

[![License: MIT](https://img.shields.io/badge/License-MIT-2ea44f.svg)](./LICENSE)
[![Zero Dependencies](https://img.shields.io/badge/Dependencies-Zero%20%28Stdlib%20Only%29-0969da.svg)](#系统架构)
[![Antigravity](https://img.shields.io/badge/Google%20Antigravity-MCP%20%2B%20Native%20Sidecar-f97316.svg)](#组件一览两个插件充分解耦按需可选)
[![Codex CLI](https://img.shields.io/badge/OpenAI%20Codex-0.154%2B%20Verified-10a37f.svg)](#前置要求)

[核心理念](#为什么需要这套组合11--2-的双模型互补) · [实机效果](#实机效果预览) · [Agent 一键安装](#方式一让-antigravity-agent-帮你一键安装推荐) · [命令行安装](#方式二手动命令行安装) · [日常口令](#日常使用口令速查) · [常见问题](#常见问题与排错)

</div>

## 1.3 · 一句话审查代码

在目标项目的 Gemini 对话里说 **「双模型审查一下」** 就能开始。审查完成后，接着说 **「只修第 1、3 项」** 或 **「再检查一遍」**。无需输入工具名，也无需打开面板按钮。

| 对 Gemini 说 | 插件如何处理 |
| --- | --- |
| 帮我审查一下 | Gemini 快速检查代码，不启动 Codex 任务 |
| 让 GPT 看看 | 让 Codex 只读审查当前改动 |
| 双模型审查 | Gemini 和 Codex 分别检查，按严重程度合并、编号并注明来源 |
| 严格审查一下 | 双模型额外追踪调用方、边界条件、异常处理、并发和测试缺口 |
| 修复第一个问题 / 全部修复 | 核对最近一次报告和代码指纹后，修改指定项或全部已确认项 |
| 再检查一遍 | 沿用上次模式，列出已解决、遗留及新增问题 |
| 撤销刚才的修改 | 先预检最近一次修复，另行确认后才回滚 |

### 可选的审查按钮（默认关闭）

1. 打开 **Codex 对话** 面板，勾选顶部的 **审查按钮**。开关保存在本地。勾选只显示工具栏，不会启动任务。
2. 点击 **双模型审查**，在当前 Gemini 会话查看编号报告。目标是该会话的工作区，选择历史任务不会切换项目。
3. 点击 **修复问题**，输入编号（如 `1, 3`），确认后才发送修改请求。点击 **重新审查** 会发起新一轮双模型审查。
4. 取消勾选可隐藏按钮，仍可使用自然语言。若面板未绑定会话，可复制指令到目标对话。若发送状态不明，先查看会话，避免重复派单。

审查针对已有提交的 Git 仓库，默认检查已跟踪文件相对 HEAD 的改动，含暂存和未暂存，不含未跟踪文件。实际审查消耗对应模型额度。请在同一会话跟进，报告缺失、编号不明确或代码已变化时先重新核对。仅安装 MCP 时可使用自然语言，按钮需要对话面板。

### 其他功能

- **验收报告**　在 Codex 对话的交付卡片点击「分享验收报告」，补充说明，复制或下载 Markdown。默认只含状态、文件类型与数量、测试结果和问题计数。原有「复制 PR 描述」会包含路径和命令。
- **任务草稿**　在额度面板展开「Codex 任务草稿与额度提醒」。本机浏览器存储仅保存一份明文草稿，手动保存会覆盖旧稿。面板可见且拿到实时数据时，5 小时余量 ≥15% 且周余量 ≥10% 会在面板内提醒。手动复制继续，不自动派单。切换来源、清除存储或更换宿主可能丢失草稿。
- **语言**　两个面板顶部均可切换 English / 中文。切换会刷新页面，请先保存编辑内容。原始任务、终端输出和模型回复保留原文。

### 安装与版本检查

在仓库根目录运行。预检只预览，确认后再执行安装。要固定构建，请在独立副本检出可信的完整提交 SHA，并使用版本保护参数。

```sh
python scripts/install.py --preflight --all
python scripts/install.py --all --require-version 1.3.0
python scripts/install.py --versions
python scripts/doctor.py --summary
```

单独安装可把前两条命令中的 `--all` 换成 `--only tri-quota-monitor` 或 `--only codex-orchestrator`。版本检查列出缺失文件，不校验内容。诊断摘要不含路径或日志。

---

> **一句话定位**：一套**零第三方依赖、零凭证读取**的 Google Antigravity 原生插件套件。把 **Gemini 的高可沟通性** 和 **OpenAI Codex（GPT）的严谨工程能力** 接成一条丝滑流水线，外加两块开箱即用的原生图形面板（**双 AI 对话回放** + **三模型并列额度监控**）。

---

## 为什么需要这套组合？（1+1 > 2 的双模型互补）

单独用一个模型写大项目，往往会遇到两种极端体验：

| 痛点场景 | 传统单模型 / 多窗口手搓 | 使用 Antigravity Codex Suite |
| :--- | :--- | :--- |
| **需求沟通与拆解** | 直接把模糊想法甩给 Codex，容易理解跑偏或沟通生硬 | **Gemini 听得懂人话**：陪你把想法聊透、澄清边界，编译成高密度结构化任务书再派单 |
| **重度编码与质量** | 单靠发散型模型改多文件核心代码，偶尔漏边界、改崩单测 | **Codex（GPT）工程极度严谨**：按任务书深度施工、、严禁删改测试作弊 |
| **过程黑盒与看懂改动** | 切窗口看满屏英文日志，或 AI 原样复读干瘪 JSON 总结 | **增量人话播报 + 读懂 Diff 讲解**：只在有新进展时播报 1–2 句，完工后读真实 `git diff` 用人话讲清原理与风险 |
| **额度均衡利用** | 全部交给 GPT 很快撞冷却；全部交给 Gemini 复杂活不放心 | **口令优先 + 复杂任务主动问询**：常规活 Gemini 直接干，喊一声“交给 GPT”秒派单，复杂/关键活自动弹窗问你拍板 |
| **GPT 模型与推理强度切换** | 派单只能写死默认模型，想换模型或调推理强度得手动改配置文件 | **双通道自由选模型**：在「Codex 对话」顶栏下拉框一键选模型与推理强度，或直接口令指定；动态读本地账号可用模型，**不改 `config.toml`** |
| **多 Worker 并行与同伴互通** | 单线程派单效率受限，多 AI 并行容易互相踩文件 | **Codex Swarm 团队协作**：1 个 Gemini 同时指挥多个 Codex 在独立 Git Worktree 并发施工，内置共享留言板实时互通契约，合并前自动累计冲突预检 |
| **安全验收与一键后悔药** | 怕 AI 改乱代码难回滚，看完改动还得切终端查 Diff | **可视化 Diff 工作台 + 严格安全回滚**：交付卡片内嵌红绿 Diff 与 L1 验收清单，回滚前自动留补丁备份并拦截覆盖用户手改代码，支持批注返工与一键复制 PR 描述 |
| **额度监控与效率复盘** | Gemini、Claude/GPT、Codex 额度散落各处，低额度撞限流卡死 | **三模型额度 + 低额降级 + ROI 账单**：同屏看三模型余量与重置倒计时，低额自动降级推理强度与限流接管，内置本地本机存储的效率与模型性价比账单 |

> [!TIP]
> **相辅相成的闭环**：Gemini 负责把你的自然语言翻译成“GPT 适合的高质量工程任务书”，Codex 负责以严谨的工程态度把代码与测试做到位，最后再由 Gemini 验收并用自然中文讲给你听——**兼具 Gemini 的可沟通性与 GPT 的严谨性**。

---

## 实机效果预览

<table>
  <tr>
    <td width="50%">
      <strong>1. 聊着天看进度：仅新进展增量播报，绝不刷屏</strong><br/>
      <img src="./docs/images/live-progress.png" alt="实时增量进度播报" />
    </td>
    <td width="50%">
      <strong>2. 顶栏直选 GPT 模型/推理强度 + Gemini 高质量任务书</strong><br/>
      <img src="./docs/images/task-brief.jpg" alt="顶栏模型选择与 Gemini 结构化任务书" />
    </td>
  </tr>
  <tr>
    <td width="50%">
      <strong>3. 原生「Codex 对话」面板：Markdown 回放 + 折叠原始 JSON</strong><br/>
      <img src="./docs/images/codex-history.jpg" alt="Codex 对话回放面板" />
    </td>
    <td width="50%">
      <strong>4. 原生「三模型额度」面板：5 小时 & 每周余量同屏看</strong><br/>
      <img src="./docs/images/tri-quota-monitor.jpg" alt="三模型并列额度监控面板" />
    </td>
  </tr>
</table>

---

## 组件一览（两个插件充分解耦，按需可选）

两套插件**完全独立、互不依赖**，你可以全装，也可以只装其中任意一个：

| 可选插件 | 能力说明 | 挂载形态 | 依赖外部包 |
| :--- | :--- | :--- | :---: |
| **`codex-orchestrator`** | 异步 Stdio MCP 桥接（15 个工具：单任务调度、模型管理、`codex_rollback` 安全回滚、`codex_swarm_*` 多 Worker 协作与留言板、低额自动降级与限流接管）+ **「Codex 对话」工作台**（Markdown 回放、红绿 Diff、一键安全回滚、批注返工、PR 摘要、Swarm 多泳道看板与实时留言板） | 全局 MCP + 全局规则 + 左侧栏/右侧辅助栏 Sidecar | 0（纯 Python / Node 标准库） |
| **`tri-quota-monitor`** | 同屏并列展示 **Gemini**、**Claude & GPT（Antigravity 内置）**、**Codex / GPT（本机 ChatGPT 订阅）** 三组每周与 5 小时额度 + 可选 **「效率账单」ROI 统计页**（无编排器数据时自动隐藏，保持 100% 解耦） | 左侧栏/右侧辅助栏原生 Sidecar（**0 MCP 工具污染**） | 0（纯 Node 标准库） |

---

## 快速安装

### 前置要求

- **Google Antigravity**（使用「三模型额度」需本机 `agy` CLI 可用）
- **Python 3.10+**（已在 Python 3.12 实测）
- **Node.js 18+**（运行原生 Sidecar UI 所需）
- **OpenAI Codex CLI**（`@openai/codex` `0.154+`，已在 `0.174.0` 实测，且已执行 `codex login` 登录）

---

### 方式一：让 Antigravity Agent 帮你一键安装（推荐）

不需要自己记命令，**直接复制下面任意一段提示词发给 Antigravity**，Agent 会自动完成环境体检、克隆仓库、跨平台安装并验证结果：

#### A. 一键全部安装（编排插件 + 对话回放 + 三模型额度）

```text
请帮我安装开源项目 https://github.com/linyubo0614/antigravity-codex-suite 的全部插件（codex-orchestrator + tri-quota-monitor）：
1. 先只读检查本机 python、node、git、codex 和 agy 是否可用（不要读取或打印任何 ~/.codex/auth.json 或密钥内容）；
2. 将仓库克隆到本地合适目录（若已存在则 git pull 更新）；
3. 先执行 `python scripts/install.py --all --dry-run` 预览安装计划，确认无误后执行 `python scripts/install.py --all` 安装到 Antigravity 全局插件目录；
4. 检查 ~/.gemini/config/plugins/ 下是否不存在同名的旧备份目录冲突，然后用简洁中文告诉我安装结果及下一步如何重启启用。
```

#### B. 按需只装其中一个插件（复制对应那段即可）

<details>
<summary><strong>仅安装「Codex 编排 + 对话回放面板」（codex-orchestrator）</strong></summary>

```text
请帮我从 https://github.com/linyubo0614/antigravity-codex-suite 仅安装 codex-orchestrator 插件（包含异步 MCP 桥接与「Codex 对话」回放面板，不安装额度监控插件）：
1. 检查本机 python、node、git、codex 是否可用（不要读取任何凭证文件）；
2. 克隆仓库并执行 `python scripts/install.py --only codex-orchestrator`（如果我不需要对话回放界面，可追加 `--without-history-ui`）；
3. 汇报安装路径、探测到的 python/codex 路径及重启启用步骤。
```

</details>

<details>
<summary><strong>仅安装「三模型并列额度监控」（tri-quota-monitor）</strong></summary>

```text
请帮我从 https://github.com/linyubo0614/antigravity-codex-suite 仅安装 tri-quota-monitor 插件（三模型并列额度监控原生 Sidecar，不安装编排器 MCP）：
1. 检查本机 python、node、git、agy、codex 是否可用（不要读取任何凭证文件）；
2. 克隆仓库并执行 `python scripts/install.py --only tri-quota-monitor`；
3. 汇报安装结果，并提醒我重启 Antigravity 后在左侧「扩展插件」或右侧辅助栏打开「三模型额度」。
```

</details>

---

### 方式二：一行免 Clone 安装（Windows / macOS / Linux）

**Windows PowerShell：**
```powershell
irm https://raw.githubusercontent.com/linyubo0614/antigravity-codex-suite/main/scripts/install.ps1 | iex
```

**macOS / Linux Bash：**
```bash
curl -fsSL https://raw.githubusercontent.com/linyubo0614/antigravity-codex-suite/main/scripts/install.sh | bash
```

> 一键脚本先检查所选组件依赖，写入后校验安装清单。完整诊断运行 `python scripts/doctor.py`，处理重名备份可加 `--fix`。

### 方式三：手动克隆与按需安装

```bash
git clone https://github.com/linyubo0614/antigravity-codex-suite.git
cd antigravity-codex-suite
```

```bash
# 一键全部安装（自动探测本机 python / codex，并按系统自动适配 Windows node.exe 与 macOS/Linux node）
python scripts/install.py --all

# 或按需分别安装：
python scripts/install.py --only codex-orchestrator                       # 仅装编排器 + 对话回放面板
python scripts/install.py --only codex-orchestrator --without-history-ui  # 仅装编排器 MCP（不含回放面板）
python scripts/install.py --only tri-quota-monitor                        # 仅装三模型并列额度面板
```

<details>
<summary><strong>更多参数：预览变更 / 自定义路径 / 安全卸载</strong></summary>

```bash
# 仅预览将创建或更新的文件，不写盘
python scripts/install.py --all --dry-run

# 若 python 或 codex 不在 PATH 中，可手动指定
python scripts/install.py --all --python-exe "/path/to/python" --codex-exe "/path/to/codex"

# 安全卸载（基于 .install-manifest.json，只删本安装器写入的文件，不误删你自定义的文件）
python scripts/install.py --uninstall tri-quota-monitor
python scripts/install.py --uninstall all
```

</details>

### 启用与免弹窗配置

1. 安装完成后**重启一次 Antigravity**，即可在左侧「扩展插件」与右侧辅助栏看到 **「Codex 对话」** 与 **「三模型额度」**。
2. 打开 **扩展插件（Plugins）** 确认对应插件已启用。
3. 将对话底栏权限档位设为 **自动判断**；首次调用 `codex_start` / `codex_wait` 时各选一次 **`Yes, and always allow`**，之后在任意工作区或空白对话中喊“交给 GPT”即可全程无打扰执行。

---

## 日常使用口令速查

| 你怎么说 | 会发生什么 |
| :--- | :--- |
| 普通提问 / 日常小改（不提 GPT） | **Gemini 直接完成**，响应最快、不闲置 Gemini 额度 |
| “把这个重构**交给 GPT** 写，顺便跑完单测” | Gemini 澄清边界 → 编译任务书 → 调 `codex_start` 异步派单 → 增量播报 → 读真实 Diff 四段式人话讲解 |
| “这个核心模块**很复杂、不能出错**，帮我改一下” | Gemini 识别大任务，**主动弹 `ask_question`** 让你一键选：**Codex Swarm 团队并行** / **单个 Codex** / **Gemini 直接做**（小任务默认不开 Swarm 省额度） |
| “**用 Swarm / 拉个 Codex 团队**帮我改这个需求” | 只要口令提及 Swarm / 团队，**尽量启用 `codex_swarm_create`** 拆分角色（如施工 + 单测/审查）在独立 Git Worktree 并发协作、共享留言板实时互通，完工后冲突预检安全合并 |
| “**让 GPT 帮我查一下 / 审查一下**这个仓库有没有隐患” | 自动以 `sandbox="read-only"` 派发只读任务（即使在空白非 Git 对话也能直接跑通） |
| “**看看有哪些 GPT 模型**” / “**以后默认用 `gpt-6.2-astra` 高推理**” | 调用 `codex_list_models` / `codex_set_defaults` 查询或落盘共享默认偏好，与「Codex 对话」面板顶栏下拉框双向同步（不改动 `config.toml`） |
| “**这次用 `gpt-6.2-sol` `ultra` 让 Codex 深度排查**” | 按 **本次口令 > 面板/共享偏好 > Codex `config.toml`** 三级优先级仅对本次任务生效，并在回放顶部标记实际模型与强度 |
| “**把刚才那次任务安全回滚**” / 在面板点「一键安全回滚」 | 严格安全预检是否会覆盖后续手改代码，自动备份当前补丁后反向还原，有冲突立即拦截绝不误删 |
| 需要临时锁定“绝不让 Gemini 改业务代码” | 设置环境变量 `ENFORCE_ORCHESTRATOR_STRICT=1` 或在工作区根目录新建 `.codex/strict_mode.lock` 启用严格写保护 Hook |

---

## 系统架构

```mermaid
flowchart LR
    U[用户] <--> G["Gemini (Antigravity)<br/>口令总控 · 任务书编译 · 人话讲解"]
    G <-->|异步 Stdio MCP<br/>codex_start / codex_wait / codex_list_models / codex_set_defaults| B["codex_async_mcp.py<br/>（纯 Python 标准库）"]
    B -->|UTF-8 stdin + JSONL 事件流<br/>--output-schema| C["codex exec / resume<br/>（本地 OpenAI Codex CLI）"]
    C <--> R[Git 工作区]
    B <-->|共享模型偏好| P["~/.codex/orchestrator_prefs.json"]
    B -->|events.jsonl / report.json| J["~/.codex/orchestrator_jobs/"]
    J -.->|回放 & Markdown 渲染| H["原生 Sidecar：Codex 对话"]
    P <-->|顶栏下拉框双向同步| H
    Q["原生 Sidecar：三模型额度"] -.->|agy usage --json| A["Antigravity CLI"]
    Q -.->|codex app-server v2 RPC<br/>account/rateLimits/read| C2["本地 Codex App Server"]
```

### 隐私与安全设计

- **绝不读取凭证文件**：两个插件与安装器均不读取 `~/.codex/auth.json` 或任何本地密钥，额度查询全部走官方公开协议（`agy usage --json` 与 `codex app-server` v2）。
- **防作弊两级验收**：Codex 完工必须按 `report_schema.json` 回报实际运行过的测试命令，Gemini 同步拉取真实 `git diff`（含已暂存与已提交改动）做 L1/L2 验收，防止“删测试骗绿灯”。
- **Windows 深度适配**：跳过 PowerShell 管道直接通过 UTF-8 `stdin` 传中文 Prompt（根治 CP936 `???` 乱码与非 TTY 假死），无控制台黑框闪烁，取消或退出时清理整棵子进程树。

---

## 常见问题与排错

<details>
<summary><strong>1. 安装完重启 Antigravity 后，左侧栏没有出现「Codex 对话」或「三模型额度」？</strong></summary>

1. 确认已安装到**全局目录** `~/.gemini/config/plugins/`（Antigravity 只从全局插件目录加载 Sidecar UI，不会加载工作区 `.agents/plugins/` 里的 Sidecar）。
2. 检查 `~/.gemini/config/plugins/` 下**不能**留有旧备份目录（如 `codex-orchestrator.bak`）：Antigravity 会扫描所有子目录，两个同名 `plugin.json` 会发生冲突并静默丢弃其中一个。
3. 检查 `~/.gemini/config/config.json` 中对应插件未被设为 `"enabled": false`。

</details>

<details>
<summary><strong>2. 为什么 Codex 执行完的任务在 ChatGPT 网页版里看不到？</strong></summary>

本地 `codex` CLI（无论命令行还是桌面端）的所有记录只保存在本机，不会同步到 `chatgpt.com` 网页聊天记录。本项目配套的 **「Codex 对话」原生 Sidecar 面板** 就是专门用来在 Antigravity 内直接以聊天气泡 + 可折叠工具流回放每次派单的完整记录。

</details>

<details>
<summary><strong>3. 为什么每次调 Codex 都弹出「Allow ...」确认框？</strong></summary>

请检查两处：① 将 Antigravity 输入框底栏从「请求审阅」切回 **自动判断**；② 首次触发 `codex_start` / `codex_wait` 时选择第 3 项 **`Yes, and always allow`**，之后即永久免确认。

</details>

<details>
<summary><strong>4. 新版 Codex CLI 报错不支持 <code>codex mcp-server</code> 或 <code>--full-auto</code>？</strong></summary>

OpenAI 已在 Codex `0.154.0` 起移除这两个旧接口。本项目原生适配 `0.154+`（已在 `0.174.0` 实测），底层使用 `codex exec` + `-s workspace-write` + `-c approval_policy="never"`，彻底避开过时参数。

</details>

---

## 本地开发与测试

```bash
# 1. 统一安装器与 Doctor 自检测试（12 tests）
python -m unittest discover -s scripts/tests -v

# 2. 异步 MCP 桥接、安全回滚与 Swarm 测试（18 tests）
python -m unittest discover -s .agents/plugins/codex-orchestrator/tests -v

# 3. 可选严格写保护 Hook 测试（13 tests）
python -m unittest discover -s .agents/tests -v

# 4. 「Codex 对话」Sidecar 工作台与 Swarm 前后端测试（22 tests）
node codex-history-ui/sidecars/codex_history/tests/test_codex_history.mjs

# 5. 「三模型额度」与 ROI 账单 Sidecar 测试（11 tests）
node plugins/tri-quota-monitor/sidecars/tri_quota/tests/test_tri_quota.mjs

# 6. 本机 7 项环境体检（加 --fix 可自动移出冲突插件备份目录）
python scripts/doctor.py
```

---

## 开源协议与支持

本项目基于 [MIT License](./LICENSE) 开源。如果这套双 AI 协作工作流帮你省下了切换窗口和反复扯皮的时间，欢迎点一个 **Star ⭐** 或提 Issue / PR 一起打磨！
