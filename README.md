<div align="center">

# Antigravity Codex Suite

**让 Google Antigravity（Gemini）成为你的本地 OpenAI Codex 总控与人话翻译官：口令优先调度、增量进度播报、读懂真实 Diff 讲解原理，附带双 AI 对话回放与三模型并列额度监控原生插件。**

**简体中文** | [English](./README.en.md)

[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](./LICENSE)
[![零第三方依赖](https://img.shields.io/badge/依赖-零第三方依赖（纯标准库）-blue.svg)](#系统架构)
[![Antigravity 原生插件](https://img.shields.io/badge/Google%20Antigravity-MCP%20%2B%20原生%20Sidecar-orange.svg)](#包含组件两插件充分解耦按需可选)

</div>

---

## 为什么做这套项目？

同时使用多个 AI 编程工具时，常见的几个痛点：

- **分工与沟通割裂**：**Gemini（Antigravity）** 沟通自然、大上下文调研与规划舒服；**OpenAI Codex（GPT）** 工程严谨、重度编码与排错极强，但输出生硬难读。与其自己切窗口复制粘贴，不如只跟 Gemini 聊，让 Gemini 派活给本地 Codex、看完真实 `git diff` 验收后再用人话讲给你听。
- **旧教程已失效且 Windows 坑多**：新版 Codex CLI（`0.154+`）已移除 `codex mcp-server` 和 `--full-auto`；同步 MCP 调用长任务极易撞 30–60 秒超时墙；Windows PowerShell 5.1 的 CP936 代码页还会把中文 Prompt 吃成 `???`，非 TTY 管道则容易假死挂起。
- **多模型额度分散难看**：Antigravity 的 **Gemini**、**Claude & GPT** 与本机 **OpenAI Codex（ChatGPT 订阅）** 各自维护 5 小时与每周限额，来回切换查看很不方便。

**Antigravity Codex Suite** 用**两套 100% 解耦、零外部依赖的 Antigravity 原生插件**一次性解决上述问题——既可以**按需单独安装**，也支持**一键全部安装**。

---

## 包含组件（两插件充分解耦，按需可选）

| 插件名称 | 核心功能 | 支持单独安装？ |
| :--- | :--- | :---: |
| **`codex-orchestrator`** | 零依赖异步 Stdio MCP 桥接（`codex_start` / `codex_wait` / `codex_resume` / `codex_cancel`）+ 口令优先路由规则 + 禁止“GPT 复读机”四段式人话讲解 + 可选原生 **「Codex 对话」回放 Sidecar 面板**（左侧整页 `/global` 与右侧辅助栏 `/pane`） | 支持 |
| **`tri-quota-monitor`** | 原生 **「三模型额度」并列监控 Sidecar 面板**：通过官方 `agy usage --json` 与 `codex app-server` v2 稳定接口，同屏展示 **Gemini**、**Claude 与 GPT（Antigravity）**、**Codex / GPT（ChatGPT 订阅）** 的每周与 5 小时剩余额度及重置倒计时 | 支持 |

### 核心特性

- **1+1 > 2 的双模型互补**：Gemini 真正“听得懂人话”——擅长陪你把模糊想法聊透、拆清需求边界，并编译成结构清晰的高质量任务书，让 GPT 一上手就能精准发力；Codex（GPT）则以严谨的工程态度见长——擅长长程编码、深度排错并死磕测试闭环，最大限度守住代码质量。把 **Gemini 的高可沟通性** 与 **GPT 的高工程严谨性** 串联起来，两者相辅相成，你只需要用自然语言和 Gemini 沟通，就能稳定拿到高质量的工程交付。
- **口令优先 + 复杂任务主动问询**：常规任务默认由 Gemini 直接完成（不浪费 Gemini 额度）；当你明确说出“交给 GPT / 让 Codex 写”时立刻异步派单；遇到复杂或高重要性任务时，Gemini 主动通过 `ask_question` 询问由谁执行。
- **彻底根治“GPT 复读机”**：完工后 MCP 桥自动带回真实 `git_diff_stat`、`git_diff_excerpt` 与 `untracked_files`，Gemini 先亲自读懂代码改动并完成 L1/L2 防作弊验收，再用通俗中文讲清 **一句话结论 / 改动原理解读 / 实测与风险边界 / 下一步建议**。
- **仅新进展播报，绝不刷屏**：短窗口异步轮询 `codex exec --json` 事件流（大幅降低长任务撞 MCP 超时墙的风险），有实质进展才发 1–2 句自然中文进度，深度思考时保持静默，超过 90 秒无事件自动发防假死提醒。
- **零第三方依赖 & 零凭证读取**：纯 Python 3 标准库 + 纯 Node.js 标准库实现；**绝不读取 `~/.codex/auth.json`**，不使用任何非官方反代接口。

---

## 效果预览

### 1. 对话框内实时增量进度播报
![实时增量进度](./docs/images/live-progress.png)

### 2. Gemini 细化编译的高质量任务书实例
![Gemini 结构化任务书实例](./docs/images/task-brief.jpg)

### 3. 原生「Codex 对话」双 AI 对话回放面板
![Codex 对话回放面板](./docs/images/codex-history.jpg)

### 4. 原生「三模型额度」并列额度监控面板
![三模型并列额度监控](./docs/images/tri-quota-monitor.jpg)

---

## 前置条件

- **Google Antigravity**（使用「三模型额度」需本机 `agy` CLI 可用）
- **Python 3.10+**（已在 Python 3.12 验证）
- **Node.js 18+**（用于运行原生 Sidecar UI）
- **OpenAI Codex CLI**（`@openai/codex` `0.154+`，已在 `0.174.0` 验证，并已完成 `codex login` 登录）

---

## 安装方式

先克隆本仓库：

```bash
git clone https://github.com/linyubo0614/antigravity-codex-suite.git
cd antigravity-codex-suite
```

### 方式一：一键全部安装（推荐）

自动探测你当前电脑的 `python` 和 `codex` 路径，将两个插件完整、自包含地安装到全局 `~/.gemini/config/plugins/`（**零路径硬编码，跨设备即装即用**）：

```bash
python scripts/install.py --all
```

### 方式二：按需分别安装（两个插件完全独立可选）

```bash
# 仅安装「Codex 编排 + 对话回放面板」插件
python scripts/install.py --only codex-orchestrator

# 仅安装「Codex 编排 MCP 桥接」（不装对话回放 UI 面板）
python scripts/install.py --only codex-orchestrator --without-history-ui

# 仅安装「三模型并列额度监控」面板插件
python scripts/install.py --only tri-quota-monitor
```

### 预览变更、指定路径与一键卸载

```bash
# 仅预览将创建/更新的文件，不实际写盘
python scripts/install.py --all --dry-run

# 若 python 或 codex 不在 PATH 中，可手动指定路径
python scripts/install.py --all --python-exe "C:\Path\To\python.exe" --codex-exe "C:\Path\To\codex.exe"

# 单独卸载某个插件或全部卸载
python scripts/install.py --uninstall tri-quota-monitor
python scripts/install.py --uninstall all
```

### 在 Antigravity 中启用

1. 安装完成后，**重启一次 Antigravity** 以加载新安装的全局 Sidecar 与 MCP 服务。
2. 打开 **扩展插件（Plugins）** 确认 `codex-orchestrator` 和/或 `tri-quota-monitor` 已开启；若左侧栏未立即出现 Sidecar 入口，确认没有同名旧备份目录留在 `~/.gemini/config/plugins/` 中，并检查 `~/.gemini/config/config.json` 中对应插件未被禁用。
3. 建议在对话底栏使用 **自动判断** 模式；首次调用 `codex_start` / `codex_wait` 时选择 **`Yes, and always allow`**，之后在任意工作区或空白对话里喊“交给 GPT”即可全程静默丝滑执行。

---

## 系统架构

```mermaid
flowchart LR
    U[用户] <--> G["Gemini (Antigravity)<br/>口令总控层 & 人话翻译官"]
    G <-->|异步 Stdio MCP<br/>codex_start / codex_wait / codex_resume| B["codex_async_mcp.py<br/>（纯 Python 标准库）"]
    B -->|UTF-8 stdin + JSONL 事件流<br/>--output-schema| C["codex.exe exec / resume<br/>（本地 OpenAI Codex CLI）"]
    C <--> R[Git 工作区]
    B -->|events.jsonl / report.json| J["~/.codex/orchestrator_jobs/"]
    J -.->|只读回放| H["原生 Sidecar：Codex 对话面板"]
    Q["原生 Sidecar：三模型额度面板"] -.->|agy usage --json| A["Antigravity CLI"]
    Q -.->|codex app-server v2 RPC<br/>account/rateLimits/read| C2["本地 Codex App Server"]
```

---

## 目录结构

```text
.
├── README.md                                 # 简体中文文档（默认）
├── README.en.md                              # 英文文档
├── LICENSE                                   # MIT 开源协议
├── GEMINI.md                                 # 工作区 Gemini 总控规则模板
├── AGENTS.md                                 # Codex 执行层与防作弊规则模板
├── docs/images/                              # 效果预览截图
├── codex-history-ui/                         # 「Codex 对话」原生 Sidecar 源码
├── plugins/
│   └── tri-quota-monitor/                    # 「三模型额度」独立原生 Sidecar 插件源码
├── .agents/
│   ├── hooks.json                            # 可选严格模式写保护 Hook（默认放行）
│   ├── scripts/guard_orchestrator_writes.py  # 严格锁脚本（ENFORCE_ORCHESTRATOR_STRICT=1 开启）
│   └── plugins/codex-orchestrator/           # 工作区版 Codex 编排插件与异步 MCP 桥接
└── scripts/
    ├── install.py                            # 统一模块化 / 一键全部安装器
    ├── install_codex_orchestrator.py         # 编排插件同步与便携打包工具
    └── tests/                                # 安装器自动化测试
```

---

## 运行全部测试

```bash
# 统一安装器与编排安装脚本测试
python -m unittest discover -s scripts/tests -v

# 异步 MCP 桥接测试
python -m unittest discover -s .agents/plugins/codex-orchestrator/tests -v

# 写保护 Hook 测试
python -m unittest discover -s .agents/tests -v

# 两个原生 Sidecar UI 单元测试（Node.js）
node codex-history-ui/sidecars/codex_history/tests/test_codex_history.mjs
node plugins/tri-quota-monitor/sidecars/tri_quota/tests/test_tri_quota.mjs
```

---

## 开源协议

[MIT](./LICENSE)
