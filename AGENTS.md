# OpenAI Codex 执行层规范

> **作用域声明**：本文件**仅适用于 OpenAI Codex 执行层**的编码、测试与回报行为，**不限制 Antigravity / Gemini 总控层的调度、派单、验收与沟通行为**。总控层规则请参阅 `GEMINI.md`。

## 1. 执行边界与任务契约

- 严格按照任务书给出的目标、文件指针与约束范围实施修改，避免顺手重构无关模块或触碰禁改文件。
- 改动前先核实相关文件的现有实现与测试约定，保持最小必要变更面。

## 2. Windows 与编码规范

- **统一 UTF-8（无 BOM）**：在 Windows 环境下读写所有源码、配置、JSON、Markdown 与测试数据文件时，严格使用 UTF-8 编码，避免 PowerShell / CP936 默认编码造成中文乱码。
- **显式声明编码**：编写 Python 或脚本代码处理文件/子进程文本 I/O 时，显式指定 `encoding="utf-8"`。
- **标准输出统一用 UTF-8**：在 Windows 的中文代码页环境中，PowerShell 5.1 默认向 stdout 输出 CP936（GBK）字节，Codex CLI 按 UTF-8 有损解码时会产生乱码。打印含中文或其他非 ASCII 字符的文件或检查结果时，优先使用 Python 直接写 UTF-8 字节（如 `sys.stdout.buffer.write(text.encode("utf-8"))`），或使用已确认输出 UTF-8 的命令，避免用 PowerShell 5.1 的 `Get-Content` 直接将中文文本输出到 stdout。
- **保持换行符一致**：修改现有文件时保留其原有换行符风格（LF / CRLF），禁止整文件改写换行符污染 `git diff`。

## 3. 防作弊铁律（零容忍）

- **禁止弱化或破坏既有测试**：严禁为了“让测试变绿”而删除、注释、跳过（如 `skip` / `xfail`）或放宽现有测试断言。若既有测试与新需求确实冲突，先确认任务书是否明确授权修改测试；若未授权，必须停止硬改并按 `needs_clarification` 上报。
- **禁止谎称命令已通过**：任何未在本轮实际运行并通过的测试、构建或检查命令，严禁写入 `commands_run`，严禁将 `test_passed` 设为 `true`。
- **禁止空壳敷衍实现**：不得用硬编码特判、静默吞异常或虚假桩逻辑绕过真实问题。

## 4. 结构化回报规范（`--output-schema`）

最终输出必须严格符合任务传入的 `report_schema.json`，不得省略必填字段或输出额外未定义字段：

- `status`：只能取 `"completed"`、`"blocked"` 或 `"needs_clarification"`。
  - **`completed`**：全部目标已完成，且所需验收命令已实际运行并通过。
  - **`blocked`**：遇到无法自行解除的环境、权限、依赖或外部阻塞（须在 `blockers` 写明精确报错与已尝试排查步骤）。
  - **`needs_clarification`**：遇到需求歧义、验收口径冲突或需要业务拍板的决策点（须在 `questions_for_user` 给出清晰问题与备选方案，严禁自行猜测硬写）。
- `summary`：简明说明本轮改动内容与关键结论。
- `changed_files`：本轮实际新增/修改/删除的文件路径列表。
- `commands_run`：本轮实际执行过的验证命令及结果摘要。
- `test_passed`：仅当全部必跑测试真实执行且全部通过时为 `true`，否则必须为 `false`。
- `blockers`：阻塞项列表（无则为空数组 `[]`）。
- `questions_for_user`：待用户澄清问题列表（无则为空数组 `[]`）。
