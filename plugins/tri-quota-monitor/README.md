# 三模型额度监控（`tri-quota-monitor`）

面向 Antigravity 的原生 Sidecar UI 插件，在同一面板中**并列展示三组模型的每周限额与 5 小时限额**：

1. **Gemini 模型**（Antigravity 官方 CLI `agy usage --json`）
2. **Claude 与 GPT 模型（Antigravity 内置）**（Antigravity 官方 CLI `agy usage --json`）
3. **Codex / GPT 模型（ChatGPT 订阅）**（OpenAI Codex 官方稳定 v2 JSON-RPC `codex app-server --listen stdio://`）

## 特性

- **双官方入口挂载，零 MCP 工具污染**：
  - 左侧边栏「扩展组件」独立视图：`/global`（`SIDECAR_UI_ENTRYPOINT_SIDEBAR`）
  - 右侧辅助面板常驻视图：`/pane`（`SIDECAR_UI_ENTRYPOINT_AUX_PANE`）
- **零 Token 消耗、零凭证读取**：
  - 仅调用官方公开接口（`agy usage --json` 与 `codex app-server --listen stdio://`）；
  - 绝不读取 `~/.codex/auth.json` 或任何本地凭证文件。
- **双通道并行 + 单卡故障隔离 + 离线优雅降级**：
  - 两个数据源并行拉取、互不阻塞；任一数据源失败仅在对应卡片内展示原因与重试按钮；
  - 当 `codex app-server` 异常或离线时，自动扫描 `~/.codex/sessions/` 最近 JSONL 日志中最新的非空 `token_count.rate_limits` 作为离线快照并标注 `离线快照` 与快照时间；
  - 若 Codex 当前处于 `apiKey` 模式或未登录，给出明确中文提示而非误导数据。
- **节流与节能**：
  - 服务端 45 秒 TTL 内存缓存 + 10 秒手动刷新防抖 + 并发请求去重；
  - 前端每 30 秒纯本地刷新倒计时（0 请求），仅在面板可见（`document.visibilityState === "visible"`）时每 60 秒静默同步一次 `/api/quotas`。
- **原生主题自适应**：
  - 引入 `/preload.js` 并同步 Antigravity 宿主明暗/自定义主题变量（带温暖纸感兜底配色）。

## 目录结构

```text
~/.gemini/config/plugins/tri-quota-monitor/
├── plugin.json
├── README.md
├── assets/
│   └── logo.svg
└── sidecars/
    └── tri_quota/
        ├── sidecar.json
        ├── package.json
        ├── main.mjs
        ├── agy_quota.mjs
        ├── codex_quota.mjs
        ├── index.html
        ├── app.js
        ├── styles.css
        └── tests/
            └── test_tri_quota.mjs
```

## 接口说明

- `GET /pane`：右侧辅助面板入口页面
- `GET /global`：左侧边栏扩展组件全局视图页面
- `GET /api/health`：Sidecar 健康检查
- `GET /api/quotas`：获取三栏额度总览 JSON
  - `?force=1`：手动强制刷新（受 10 秒防抖保护）
  - `?source=agy|codex`：按需针对单个数据源重试

## 在 Antigravity 中开启与查看

1. 在 Antigravity 中打开 **Customizations / Plugins** 页面，找到 **三模型额度监控**（目录标识 `tri-quota-monitor`），确认开关已启用。
2. 启用后即可通过以下两种方式打开面板：
   - **左侧边栏**：点击左侧边栏「扩展组件」中的 **「三模型额度」**，以宽屏三栏并列视图查看；
   - **右侧辅助面板**：在对话窗口右侧辅助面板切换至 **「三模型额度」**，边对话边常驻监控（窄宽自动堆叠、无横向滚动条）。

## 本地独立调试与单元测试

```bash
# 在克隆后的仓库根目录运行纯 Node.js 离线单元测试
node plugins/tri-quota-monitor/sidecars/tri_quota/tests/test_tri_quota.mjs

# macOS / Linux 本地独立启动预览（监听 127.0.0.1 随机端口）
node "$HOME/.gemini/config/plugins/tri-quota-monitor/sidecars/tri_quota/main.mjs" --standalone --open
```

```powershell
# Windows PowerShell 本地独立启动预览
node "$env:USERPROFILE\.gemini\config\plugins\tri-quota-monitor\sidecars\tri_quota\main.mjs" --standalone --open
```
