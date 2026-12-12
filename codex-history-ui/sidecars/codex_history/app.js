(() => {
  "use strict";
  const langKey = "acs.language";
  let english = !/^zh/i.test(globalThis.navigator?.language || "zh");
  try {
    const choice = localStorage.getItem(langKey);
    if (choice) english = choice === "en";
  } catch { /* Storage may be disabled by the host. */ }
  function hasStoredLanguage() {
    try { return !!localStorage.getItem(langKey); } catch { return false; }
  }
  const languageOverride = globalThis.location?.hash?.match(/^#acs-(en|zh)$/);
  if (languageOverride) english = languageOverride[1] === "en";
  const ui = (zh, en) => english ? en : zh;
  const langButton = document.getElementById("language");
  if (langButton?.addEventListener) {
    langButton.textContent = ui("English", "中文");
    langButton.addEventListener("click", () => {
      try {
        localStorage.setItem(langKey, ui("en", "zh"));
      } catch { /* Fall back to a URL fragment in storage-restricted views. */ }
      if (languageOverride || !hasStoredLanguage()) location.hash = "#acs-" + ui("en", "zh");
      location.reload();
    });
  }
  // Translate only the initial shell, before rendering any user or model text.
  if (english && document.documentElement?.querySelectorAll) {
    document.documentElement.lang = "en";
    const labels = {
      "Codex 对话": "History",
      "面板视图": "Panel view",
      "对话回放": "Replay",
      "Swarm 团队": "Swarm",
      "默认 Codex 模型设置": "Default Codex settings",
      "默认模型": "Default model",
      "派发新任务时默认使用的 Codex 模型": "Default model for new tasks",
      "加载模型…": "Loading models…",
      "推理强度": "Reasoning effort",
      "派发新任务时默认使用的推理强度": "Default reasoning effort for new tasks",
      "跟随默认": "Default",
      "5 小时余量低于 15% 或周余量低于 10% 时自动降级推理强度": "Reduce effort below 15% (5h) or 10% (weekly)",
      "低额降级": "Auto reduce",
      "任务运行中": "Running",
      "刷新": "Refresh",
      "面板": "Panels",
      "任务列表": "Jobs",
      "搜索任务": "Find jobs",
      "搜索任务、目录或会话": "Search tasks, folders or sessions",
      "筛选状态": "Filter by status",
      "全部状态": "All statuses",
      "运行中": "Running",
      "已完成": "Completed",
      "失败": "Failed",
      "已取消": "Cancelled",
      "受阻": "Blocked",
      "待澄清": "Needs input",
      "正在读取任务…": "Loading jobs…",
      "选择任务查看对话。": "Select a job to view the conversation."
    };
    for (const el of document.documentElement.querySelectorAll("*")) {
      for (const attr of ["title", "placeholder", "aria-label"]) {
        const value = el.getAttribute(attr);
        if (Object.hasOwn(labels, value)) el.setAttribute(attr, labels[value]);
      }
      for (const node of el.childNodes) {
        if (node.nodeType !== 3) continue;
        const key = node.data.trim();
        if (Object.hasOwn(labels, key)) node.data = node.data.replace(key, labels[key]);
      }
    }
  }


  const byId = (id) => document.getElementById(id);
  const list = byId("job-list");
  const detail = byId("detail");
  const search = byId("search");
  const status = byId("status");
  const refresh = byId("refresh");
  const notice = byId("notice");
  const quotaBanner = byId("quota-banner");
  const modelSelect = byId("model-select");
  const effortSelect = byId("effort-select");
  const autoDowngradeInput = byId("auto-downgrade");
  const swarmCountEl = byId("swarm-count");
  const filtersEl = document.querySelector?.(".filters") || null;
  const params = new URLSearchParams(location.search);
  document.body.dataset.screen = "list";

  const themeKeys = [
    "--background", "--foreground", "--card", "--card-border", "--border",
    "--muted", "--muted-foreground", "--secondary", "--primary", "--editor-font-family",
  ];
  window.addEventListener("message", (event) => {
    if (window.parent === window || event.source !== window.parent) return;
    const msg = event.data;
    if (!msg || !["theme-change", "ag-sidecar-theme"].includes(msg.type)) return;
    const body = msg.payload ?? msg;
    const root = document.documentElement;
    if (body.cssVariables && typeof body.cssVariables === "object") {
      for (const key of themeKeys) {
        const value = body.cssVariables[key];
        if (typeof value === "string" && !/url\s*\(|expression\s*\(|[;{}]/i.test(value)) {
          root.style.setProperty(key, value);
        } else {
          root.style.removeProperty(key);
        }
      }
    }
    const hint = String(body.themeType || body.mode || msg.themeType || "").toLowerCase();
    if (hint.includes("dark")) root.dataset.theme = "dark";
    else if (hint.includes("light")) root.dataset.theme = "light";
    else delete root.dataset.theme;
  });

  const statusLabels = new Map([
    ["running", ui("运行中", "Running")], ["completed", ui("已完成", "Completed")], ["failed", ui("失败", "Failed")],
    ["cancelled", ui("已取消", "Cancelled")], ["blocked", ui("受阻", "Blocked")], ["needs_clarification", ui("待澄清", "Needs input")],
  ]);
  const effortLabels = new Map([
    ["minimal", ui("minimal · 极简", "minimal")], ["low", ui("low · 低", "low")], ["medium", ui("medium · 中", "medium")],
    ["high", ui("high · 高", "high")], ["xhigh", ui("xhigh · 极高", "xhigh")], ["max", ui("max · 最大", "max")], ["ultra", ui("ultra · 极限", "ultra")],
  ]);
  const fallbackEfforts = ["low", "medium", "high", "xhigh", "max", "ultra"];
  const effortLabel = (value) => effortLabels.get(value) ?? value;
  const boardKindLabels = new Map([
    ["update", ui("进展", "Update")], ["contract", ui("契约", "Contract")], ["question", ui("提问", "Question")], ["handoff", ui("交接", "Handoff")], ["blocker", ui("阻塞", "Blocker")],
  ]);
  const labels = new Map([
    ["thread.started", ui("会话开始", "Session started")], ["agent_message", "Codex"],
    ["command_execution", ui("命令", "Command")], ["file_change", ui("文件改动", "File changes")],
    ["web_search", ui("网页搜索", "Web search")], ["mcp_tool_call", ui("MCP 工具", "MCP tool")],
    ["error", ui("错误 / 重连", "Error / reconnect")], ["turn.completed", ui("轮次结束", "Turn ended")],
  ]);
  const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const format = (value) => typeof value === "object" && value !== null
    ? JSON.stringify(value, null, 2) : String(value ?? "");
  const pre = (value) => `<pre>${esc(format(value))}</pre>`;
  const number = new Intl.NumberFormat(ui("zh-CN", "en-US"));
  const date = new Intl.DateTimeFormat(ui("zh-CN", "en-US"), {
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
  });
  const time = (value) => Number.isFinite(Date.parse(value)) ? date.format(new Date(value)) : "—";
  const duration = (seconds) => {
    if (seconds == null) return "—";
    const total = Math.floor(seconds);
    return total < 60 ? `${total} ${ui("秒", "sec")}` : `${Math.floor(total / 60)} ${ui("分", "min")} ${total % 60} ${ui("秒", "sec")}`;
  };
  const badge = (value) => {
    const label = statusLabels.get(value) ?? value ?? ui("未知", "Unknown");
    return `<span class="badge" data-state="${esc(value)}">${esc(label)}</span>`;
  };
  function disclosure(key, title, content) {
    return `<details data-disclosure="${esc(key)}"><summary>${esc(title)}</summary>${content}</details>`;
  }

  const reportFields = [
    ["changed_files", ui("改动文件", "Changed files")], ["commands_run", ui("执行命令", "Commands run")],
    ["blockers", ui("阻塞项", "Blockers")], ["questions_for_user", ui("待确认问题", "Open questions")],
  ];
  const reportScalars = ["status", "summary", "test_passed"];
  const reportKeys = [...reportScalars, ...reportFields.map(([key]) => key)];
  const reportStatuses = new Set(["completed", "blocked", "needs_clarification"]);

  function isReport(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value) &&
      Object.keys(value).length === reportKeys.length && reportKeys.every((key) => Object.hasOwn(value, key)) &&
      reportStatuses.has(value.status) && typeof value.summary === "string" && typeof value.test_passed === "boolean" &&
      reportFields.every(([key]) => Array.isArray(value[key]) && value[key].every((item) => typeof item === "string"));
  }

  function sameReport(left, right) {
    return reportScalars.every((key) => left[key] === right[key]) && reportFields.every(([key]) =>
      left[key].length === right[key].length && left[key].every((item, index) => item === right[key][index]));
  }

  function parseJson(value) {
    if (typeof value !== "string") return null;
    try {
      return JSON.parse(value);
    } catch {
      return null;
    }
  }

  const agentText = (event) => event.text || event.message || "";

  function resolveReport(data) {
    const report = isReport(data.report) ? data.report : null;
    let lastAgent = data.events.length - 1;
    while (lastAgent >= 0 && data.events[lastAgent].type !== "agent_message") lastAgent--;
    const candidate = lastAgent >= 0 ? parseJson(agentText(data.events[lastAgent])) : null;
    if (isReport(candidate) && (!report || sameReport(report, candidate))) {
      return { report: report ?? candidate, hiddenIndex: lastAgent };
    }
    return { report, hiddenIndex: -1 };
  }

  function markdownInline(text, depth = 0) {
    if (depth >= 4) return esc(text);
    // Every token emits fixed markup or escaped text. Escaped text is never parsed again.
    const tokens = /(?<escape>\\[\\`*_\[\]<>])|(?<ticks>`+)(?<code>[^`\n]+)\k<ticks>(?!`)|<\/?[A-Za-z][^<>]*>|<!--[^<>]*-->|\[(?<label>[^\[\]\n]+)\]\((?<url>(?:[^\s()<>]|\([^\s()<>]*\))+)\)|(?<bold>\*\*|__)(?<strong>\S(?:.*?\S)?)\k<bold>|(?<italic>\*|_)(?<em>[^\s*_](?:[^*_]*?[^\s*_])?)\k<italic>/g;
    let html = "";
    let end = 0;
    for (const match of text.matchAll(tokens)) {
      const { escape, code, label, url, strong, em } = match.groups;
      html += esc(text.slice(end, match.index));
      if (escape) html += esc(escape.slice(1));
      else if (code) html += `<code>${esc(code)}</code>`;
      else if (url && /^https?:\/\/[^/\\\s]/i.test(url) && !/[\\\u0000-\u001f\u007f]/.test(url)) {
        html += `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(label)}</a>`;
      } else if (strong) html += `<strong>${markdownInline(strong, depth + 1)}</strong>`;
      else if (em) html += `<em>${markdownInline(em, depth + 1)}</em>`;
      else html += esc(match[0]);
      end = match.index + match[0].length;
    }
    return html + esc(text.slice(end));
  }

  const markdownFence = /^ {0,3}(`{3,}|~{3,})(.*)$/;
  const markdownList = /^ {0,3}([-+*]|\d{1,9}[.)])[ \t]+(.*)$/;
  const markdownQuote = /^ {0,3}>[ \t]?(.*)$/;
  const tableCells = (line) => line.trim().replace(/^\||(?<!\\)\|$/g, "")
    .split(/(?<!\\)\|/).map((cell) => cell.trim().replace(/\\\|/g, "|"));

  function markdown(value) {
    const lines = format(value).split(/\r\n?|\n/);
    const blocks = [];
    let paragraph = [];
    function flushParagraph() {
      if (!paragraph.length) return;
      blocks.push(`<p>${paragraph.map((line) => markdownInline(line)).join("\n")}</p>`);
      paragraph = [];
    }

    let index = 0;
    while (index < lines.length) {
      const line = lines[index++];
      const fence = markdownFence.exec(line);
      const heading = /^ {0,3}(#{1,6})[ \t]+(.*)$/.exec(line);
      const list = markdownList.exec(line);
      if (!line.trim()) {
        flushParagraph();
      } else if (fence) {
        flushParagraph();
        const code = [];
        const [, marker] = fence;
        while (index < lines.length) {
          const next = lines[index++];
          const close = markdownFence.exec(next);
          if (close && close[1][0] === marker[0] && close[1].length >= marker.length && !close[2].trim()) break;
          code.push(next);
        }
        blocks.push(`<pre class="md-code"><code>${esc(code.join("\n"))}</code></pre>`);
      } else if (heading) {
        flushParagraph();
        const level = heading[1].length;
        blocks.push(`<h${level}>${markdownInline(heading[2].replace(/[ \t]+#+[ \t]*$/, ""))}</h${level}>`);
      } else if (markdownQuote.test(line)) {
        flushParagraph();
        const quote = [markdownQuote.exec(line)[1]];
        while (markdownQuote.test(lines[index] ?? "")) quote.push(markdownQuote.exec(lines[index++])[1]);
        blocks.push(`<blockquote><p>${quote.map((part) => markdownInline(part)).join("\n")}</p></blockquote>`);
      } else if (list) {
        flushParagraph();
        const ordered = /^\d/.test(list[1]);
        const tag = ordered ? "ol" : "ul";
        const start = ordered ? parseInt(list[1], 10) : 1;
        const items = [list[2]];
        for (let next; (next = markdownList.exec(lines[index] ?? "")) && /^\d/.test(next[1]) === ordered; index++) {
          items.push(next[2]);
        }
        blocks.push(`<${tag}${start === 1 ? "" : ` start="${start}"`}>${items.map((item) =>
          `<li>${markdownInline(item)}</li>`).join("")}</${tag}>`);
      } else if (line.includes("|") && /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/.test(lines[index] ?? "")) {
        const columns = tableCells(line);
        if (columns.length !== tableCells(lines[index]).length) {
          paragraph.push(line);
          continue;
        }
        flushParagraph();
        index++;
        const header = columns.map((cell) => `<th scope="col">${markdownInline(cell)}</th>`).join("");
        const rows = [];
        while (lines[index]?.includes("|")) {
          const cells = tableCells(lines[index++]);
          rows.push(`<tr>${columns.map((_, i) => `<td>${markdownInline(cells[i] ?? "")}</td>`).join("")}</tr>`);
        }
        blocks.push(`<div class="md-table"><table><thead><tr>${header}</tr></thead><tbody>${rows.join("")}</tbody></table></div>`);
      } else {
        paragraph.push(line);
      }
    }
    flushParagraph();
    return `<div class="md">${blocks.join("")}</div>`;
  }

  let jobs = [];
  let swarms = [];
  let current = null;
  let currentSwarm = null;
  let viewMode = "jobs";
  let selectedSwarm = null;
  let diffCache = new Map();
  let rollbackPreview = null;
  let reworkOpen = false;
  let swarmMergePreview = null;
  let swarmMergeConfirm = false;
  let modelsInfo = null;
  let selected = params.get("id");
  let hasRunning = false;
  let showTools = false;
  let listVersion = 0;
  let detailVersion = 0;
  let swarmVersion = 0;
  let modelsVersion = 0;
  let prefsSaving = false;
  let pollInFlight = false;
  let pollTimer;
  let searchTimer;
  let noticeTimer;

  function screen(value) {
    document.body.dataset.screen = value;
    byId("show-list").setAttribute("aria-pressed", String(value === "list"));
    byId("show-detail").setAttribute("aria-pressed", String(value === "detail"));
  }

  function setNotice(message = "", autoClearMs = 0) {
    clearTimeout(noticeTimer);
    notice.textContent = message;
    notice.hidden = !message;
    if (message && autoClearMs > 0) {
      noticeTimer = setTimeout(() => {
        if (notice.textContent === message) {
          notice.textContent = "";
          notice.hidden = true;
        }
      }, autoClearMs);
    }
  }

  const apiErrors = new Map([
    [
      "找不到该任务",
      "Job not found"
    ],
    [
      "找不到支持安全操作的 Codex Orchestrator 后端",
      "Orchestrator backend unavailable"
    ],
    [
      "Codex Orchestrator 操作超时",
      "Orchestrator timed out"
    ],
    [
      "Codex Orchestrator 未返回操作结果",
      "No result returned"
    ],
    [
      "Codex Orchestrator 返回内容过大",
      "Response too large"
    ],
    [
      "Codex Orchestrator 返回的 JSON 无效",
      "Invalid JSON response"
    ],
    [
      "请求体必须是 JSON 对象",
      "Expected a JSON object"
    ],
    [
      "dry_run 与 confirm 必须为布尔值",
      "dry_run and confirm must be booleans"
    ],
    [
      "执行操作需要 confirm: true",
      "Set confirm to true to continue"
    ],
    [
      "返工批注不能为空",
      "Enter revision feedback"
    ],
    [
      "该任务缺少 session_id",
      "Missing session ID"
    ],
    [
      "找不到该 Swarm",
      "Swarm not found"
    ],
    [
      "留言不能为空",
      "Enter a message"
    ]
  ]);

  async function request(route, query, silent, options) {
    const fetchImpl = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
    const suffix = query ? `?${new URLSearchParams(query)}` : "";
    const headers = { ...(options?.headers || {}) };
    if (silent) headers["X-Sidecar-Background-Poll"] = "1";
    const init = Object.keys(headers).length || options?.method
      ? { ...options, headers: Object.keys(headers).length ? headers : undefined }
      : undefined;
    const response = await fetchImpl(route + suffix, init);
    const data = await response.json();
    if (data.error || response.ok === false) {
      const message = data.error || ui("读取失败", "Read failed");
      throw new Error(english ? apiErrors.get(message) || message : message);
    }
    return data;
  }

  function formatModelTag(model, effort) {
    if (!model && !effort) return "";
    return [model, effort].filter(Boolean).join(" · ");
  }

  function findModelEntry(slug) {
    if (!slug || !Array.isArray(modelsInfo?.models)) return null;
    return modelsInfo.models.find((item) => item.slug === slug) || null;
  }

  function renderModelControls() {
    if (!modelSelect || !effortSelect) return;
    if (!modelsInfo) {
      modelSelect.innerHTML = ui('<option value="">模型列表暂不可用</option>', '<option value="">Models unavailable</option>');
      effortSelect.innerHTML = ui('<option value="">跟随默认</option>', '<option value="">Default</option>');
      modelSelect.value = "";
      effortSelect.value = "";
      modelSelect.disabled = true;
      effortSelect.disabled = true;
      return;
    }
    const models = Array.isArray(modelsInfo.models) ? modelsInfo.models : [];
    const defaults = modelsInfo.config_defaults || { model: "", reasoning_effort: "" };
    const prefs = modelsInfo.prefs || { model: "", reasoning_effort: "" };
    const defaultModelEntry = findModelEntry(defaults.model);
    const defaultModelLabel = defaults.model
      ? `${ui("跟随默认 (", "Default (")}${defaultModelEntry?.display_name || defaults.model})`
      : ui("跟随 Codex 默认", "Codex default");

    const modelOptions = [`<option value="">${esc(defaultModelLabel)}</option>`];
    for (const item of models) {
      modelOptions.push(`<option value="${esc(item.slug)}">${esc(item.display_name || item.slug)}</option>`);
    }
    if (prefs.model && !models.some((item) => item.slug === prefs.model)) {
      modelOptions.push(`<option value="${esc(prefs.model)}">${esc(prefs.model)}</option>`);
    }
    modelSelect.innerHTML = modelOptions.join("");
    modelSelect.value = prefs.model || "";

    const activeSlug = prefs.model || defaults.model;
    const activeEntry = findModelEntry(activeSlug);
    const efforts = activeEntry?.efforts?.length
      ? activeEntry.efforts
      : (modelsInfo.cache_available ? [] : fallbackEfforts);
    const defaultEffortHint = !prefs.model && defaults.reasoning_effort
      ? defaults.reasoning_effort
      : (activeEntry?.default_reasoning_level || defaults.reasoning_effort || "");
    const defaultEffortLabel = defaultEffortHint ? `${ui("跟随默认 (", "Default (")}${defaultEffortHint})` : ui("跟随默认", "Default");

    const effortOptions = [`<option value="">${esc(defaultEffortLabel)}</option>`];
    for (const level of efforts) {
      effortOptions.push(`<option value="${esc(level)}">${esc(effortLabel(level))}</option>`);
    }
    if (prefs.reasoning_effort && !efforts.includes(prefs.reasoning_effort)) {
      effortOptions.push(`<option value="${esc(prefs.reasoning_effort)}">${esc(effortLabel(prefs.reasoning_effort))}</option>`);
    }
    effortSelect.innerHTML = effortOptions.join("");
    effortSelect.value = prefs.reasoning_effort || "";

    const hasChoices = models.length > 0 || Boolean(prefs.model);
    modelSelect.disabled = prefsSaving || !hasChoices;
    effortSelect.disabled = prefsSaving || (!efforts.length && !prefs.reasoning_effort);
    if (autoDowngradeInput) {
      autoDowngradeInput.checked = prefs.auto_downgrade === true;
      autoDowngradeInput.disabled = prefsSaving;
    }
    if (quotaBanner) {
      const adv = modelsInfo.quota_advisory;
      if (adv) {
        const parts = [];
        if (adv.remaining_5h != null) parts.push(`${ui("5 小时余量", "5h remaining")} ${Math.round(adv.remaining_5h)}%`);
        if (adv.remaining_week != null) parts.push(`${ui("周余量", "Weekly remaining")} ${Math.round(adv.remaining_week)}%`);
        const autoNote = prefs.auto_downgrade ? ui("已开启低额自动降级（后续任务自动降至 medium）", "Auto reduce to medium enabled") : ui("建议勾选右上角「低额降级」或切换轻量模型", "Enable Auto reduce or choose a lighter model");
        quotaBanner.textContent = `${ui("Codex 额度偏低（", "Low Codex quota (")}${parts.join(" · ") || ui("触发预警", "warning")}）：${autoNote}。`;
        quotaBanner.hidden = false;
      } else {
        quotaBanner.textContent = "";
        quotaBanner.hidden = true;
      }
    }
    modelSelect.title = hasChoices
      ? ui("派发新任务时默认使用的 Codex 模型（仅作用于编排器，不改 config.toml）", "Default model for new tasks only. Leaves config.toml unchanged.")
      : ui("未发现本地模型缓存（~/.codex/models_cache.json），沿用 Codex 默认", "No local model cache. Using Codex defaults.");
  }

  async function loadModels(silent = false) {
    if (!modelSelect || !effortSelect) return;
    const version = ++modelsVersion;
    try {
      const data = await request("/api/models", null, silent);
      if (version !== modelsVersion) return;
      if (!data || !Array.isArray(data.models) || typeof data.prefs !== "object") return;
      modelsInfo = data;
      renderModelControls();
    } catch {
      if (version === modelsVersion && !modelsInfo) renderModelControls();
    }
  }

  async function savePrefs(patch) {
    if (prefsSaving) return;
    prefsSaving = true;
    renderModelControls();
    try {
      const data = await request("/api/prefs", null, false, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
      });
      if (data && Array.isArray(data.models) && typeof data.prefs === "object") {
        modelsInfo = data;
        const prefs = data.prefs || {};
        const eff = data.effective || {};
        const modelDisplay = findModelEntry(eff.model)?.display_name || eff.model || ui("Codex 默认", "Codex default");
        const tag = formatModelTag(modelDisplay, eff.reasoning_effort);
        if (Object.hasOwn(patch, "auto_downgrade")) {
          setNotice(prefs.auto_downgrade ? ui("已开启低额度自动降级推理强度。", "Auto reduce enabled.") : ui("已关闭低额度自动降级。", "Auto reduce disabled."), 3000);
        } else if (!prefs.model && !prefs.reasoning_effort) {
          setNotice(`${ui("已恢复跟随 Codex 默认配置", "Restored Codex defaults")}${tag ? `（${tag}）` : ""}。`, 3000);
        } else {
          setNotice(`${ui("默认派单模型已设为", "Default model set to")} ${tag || modelDisplay}${ui("（后续新任务生效）。", "(new tasks only).")}`, 3000);
        }
      }
    } catch (error) {
      setNotice(`${ui("保存模型偏好失败：", "Could not save preferences:")}${error.message}`);
    } finally {
      prefsSaving = false;
      renderModelControls();
    }
  }

  function renderList() {
    if (filtersEl) filtersEl.hidden = viewMode !== "jobs";
    if (viewMode === "swarms") {
      const html = swarms.map((sw) => `
        <button class="job" type="button" data-swarm="${esc(sw.swarm_id)}"${sw.swarm_id === selectedSwarm ? ' aria-current="true"' : ""}>
          <span class="job-heading"><strong>${esc(sw.goal || sw.swarm_id)}</strong>${badge(sw.running_workers > 0 ? "running" : "completed")}</span>
          <span class="job-meta">${esc(String(sw.worker_count))} ${ui("位 Worker", "workers")}${sw.running_workers > 0 ? ` · ${sw.running_workers} ${ui("运行中", "running")}` : ""} · ${esc(time(sw.created_at))}</span>
        </button>`).join("") || `<p class="empty">${ui("暂无 Swarm 团队记录。让 Gemini 用 codex_swarm_create 派发多 Worker 协作后会显示在这里。", "No teams yet. Ask Gemini to start a team with codex_swarm_create.")}</p>`;
      replaceList(html);
      return;
    }
    const html = jobs.map((job) => `
      <button class="job" type="button" data-job="${esc(job.job_id)}"${job.job_id === selected ? ' aria-current="true"' : ""}>
        <span class="job-heading"><strong>${esc(job.title)}</strong>${badge(job.status)}</span>
        <span class="job-meta">${esc([job.source, job.cwd_name || job.mode, job.model, time(job.started_at)].filter(Boolean).join(" · "))}</span>
      </button>`).join("") || `<p class="empty">${ui("没有符合条件的任务。", "No matching jobs.")}</p>`;
    replaceList(html);
  }

  let listHtml;
  function replaceList(html) {
    if (html === listHtml) return;
    const focused = list.contains(document.activeElement) ? document.activeElement.dataset.job : null;
    listHtml = html;
    list.innerHTML = html;
    if (focused) [...list.querySelectorAll("[data-job]")].find((el) => el.dataset.job === focused)?.focus();
  }

  function promptBubble(prompt) {
    const lines = prompt.split(/\r?\n/);
    const clipped = lines.length > 8 || prompt.length > 700;
    const preview = lines.slice(0, 8).join("\n").slice(0, 700);
    return `<article class="bubble gemini">
      <header><h3>${ui("Gemini 任务书", "Gemini brief")}</h3><button type="button" data-action="copy">${ui("复制", "Copy")}</button></header>
      ${clipped ? `<div class="prompt-preview">${pre(preview + "…")}</div>` : ""}
      ${clipped ? disclosure("prompt", ui("展开完整任务书", "Expand brief"), pre(prompt)) : pre(prompt || ui("暂无任务书。", "No brief."))}
    </article>`;
  }

  function eventContent(event) {
    switch (event.type) {
      case "thread.started": return pre(event.thread_id || event.session_id || event.thread?.id);
      case "command_execution": return pre(event.command) +
        (event.aggregated_output || event.output ? pre(event.aggregated_output || event.output) : "");
      case "file_change": return pre(Array.isArray(event.changes)
        ? event.changes.map((change) => `${change?.kind || ui("修改", "Edit")}  ${change?.path || ""}`).join("\n")
        : event.path || event);
      case "mcp_tool_call": return pre(event.error ?? event.result ?? event.arguments ?? event);
      case "web_search": return pre(event.query || event.action || event);
      case "error": return pre(event.message || event.error || event);
      case "turn.completed": return pre(event.usage ?? event);
      default: return pre(event.text || event.message);
    }
  }

  function eventRow(event, index) {
    if (event.type === "agent_message") {
      const message = agentText(event);
      const json = typeof message !== "string" || /^\s*\{\s*(?:["}]|$)/.test(message) ||
        (/^\s*\[/.test(message) && Array.isArray(parseJson(message)));
      const content = json ? pre(message) : markdown(message);
      return `<article class="bubble codex"><header><h3>Codex</h3></header>${content}</article>`;
    }
    const label = labels.get(event.type) ?? event.type;
    const tool = event.type === "mcp_tool_call" ? [event.server, event.tool].filter(Boolean).join(" / ") : "";
    const exit = event.type === "command_execution"
      ? (event.exit_code == null ? event.status || "" : `${ui("退出码", "Exit code")} ${event.exit_code}`) : "";
    const caption = event.type === "command_execution" ? event.command
      : event.type === "error" ? event.message || event.error?.message : "";
    const headline = String(caption || "").slice(0, 110);
    return `<div class="step${event.type === "error" || (typeof event.exit_code === "number" && event.exit_code !== 0) ? " step-error" : ""}">
      ${disclosure(`event-${event.id ?? index}`, [label, tool, exit, headline].filter(Boolean).join(" · "), eventContent(event))}
    </div>`;
  }

  function renderDiffLines(diffText) {
    if (!diffText || !diffText.trim()) return ui('<p class="muted">当前任务无代码文本差异。</p>', '<p class="muted">No text changes.</p>');
    const rows = diffText.split(/\r?\n/).map((line) => {
      let cls = "diff-ctx";
      if (line.startsWith("diff --git") || line.startsWith("+++") || line.startsWith("---")) cls = "diff-file";
      else if (line.startsWith("@@")) cls = "diff-hunk";
      else if (line.startsWith("+")) cls = "diff-add";
      else if (line.startsWith("-")) cls = "diff-del";
      return `<div class="${cls}">${esc(line)}</div>`;
    }).join("");
    return `<div class="diff-viewer">${rows}</div>`;
  }

  // Only allow counts, fixed labels and validated states into the shareable draft.
  function shareReport(data) {
    const { report } = resolveReport(data);
    if (!report) return ui("暂无结构化报告。", "No structured report available.");
    const counts = new Map();
    for (const file of report.changed_files) {
      const suffix = file.split(".").pop().toLowerCase();
      const group = /^(js|jsx|ts|tsx|mjs|css|html|py|md|rs|go|java|c|cpp|h|json|yaml|yml)$/.test(suffix)
        ? suffix : ui("其他", "other");
      counts.set(group, (counts.get(group) || 0) + 1);
    }
    const scope = [...counts].map(([type, n]) => type + " × " + n).join(", ");
    return [
      ui("# Codex 验收报告", "# Codex acceptance report"), "",
      ui("- 报告状态：", "- Report status: ") + statusLabels.get(report.status),
      ui("- 改动文件：", "- Files changed: ") + report.changed_files.length + (scope ? " · " + scope : ""),
      ui("- 执行命令数：", "- Commands run: ") + report.commands_run.length,
      ui("- 测试（自报）：", "- Tests (reported): ") + (report.test_passed
        ? ui("通过", "Passed") : ui("未通过或未运行", "Failed or not run")),
      ui("- 阻塞项：", "- Blockers: ") + report.blockers.length,
      ui("- 待确认：", "- Open questions: ") + report.questions_for_user.length,
      "", ui("## 改动说明", "## Changes"), ui("待补充", "Add a short summary"),
      "", ui("## 风险与未验证项", "## Risks and unverified behavior"),
      ui("请在分享前补充", "Describe before sharing")
    ].join("\n");
  }

  function previewReport(data) {
    const dialog = document.createElement("dialog");
    dialog.className = "share-dialog";
    dialog.innerHTML = `<form method="dialog"><strong>${ui("验收报告预览", "Preview report")}</strong>
      <p>${ui("默认仅含统计。分享前检查补充内容。", "Counts only by default. Check your edits before sharing.")}</p>
      <textarea class="rework-input" rows="16" aria-label="Markdown"></textarea>
      <div class="workbench-box-actions">
        <button type="button" class="btn-primary">${ui("复制 Markdown", "Copy Markdown")}</button>
        <button type="button" data-save>${ui("下载 .md", "Save .md")}</button>
        <button>${ui("关闭", "Close")}</button>
      </div></form>`;
    const field = dialog.querySelector("textarea");
    field.value = shareReport(data);
    dialog.querySelector(".btn-primary").onclick = async () => {
      if (await copyText(field.value, ui("报告已复制", "Report copied"))) dialog.close();
      else field.select();
    };
    dialog.querySelector("[data-save]").onclick = () => {
      const a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob([field.value], {type: "text/markdown;charset=utf-8"}));
      a.download = "acceptance.md";
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    };
    dialog.onclose = () => dialog.remove();
    document.body.append(dialog);
    dialog.showModal();
  }

  function workbenchPanel(data) {
    const jobId = data.summary.job_id;
    const diff = diffCache.get(jobId);
    const hasSession = Boolean(data.summary.session_id);
    const checks = diff?.l1_checks;
    const checkItems = checks ? [
      [ui("退出码 0", "Exit code 0"), checks.exit_ok],
      [ui("报告结构合法", "Valid report"), checks.report_valid],
      [ui("验收测试通过", "Tests passed"), checks.test_passed],
      [ui("已执行验证命令", "Verification commands run"), checks.has_commands],
    ].map(([lbl, ok]) => `<span class="l1-pill" data-ok="${ok ? "1" : "0"}">${ok ? "✓" : "·"} ${esc(lbl)}</span>`).join("") : "";

    const preview = rollbackPreview && rollbackPreview.job_id === jobId ? rollbackPreview : null;
    const rollbackBox = preview ? `
      <div class="workbench-box${preview.can_rollback ? "" : " is-warn"}">
        <div class="workbench-box-title">${preview.can_rollback ? ui("安全回滚预检通过（执行前将自动备份当前未提交补丁）", "Preflight passed. Pending changes will be backed up before rollback.") : ui("严格安全模式已拦截回滚", "Rollback blocked")}</div>
        <p class="muted">${esc(preview.message || "")}</p>
        ${Array.isArray(preview.conflicts) && preview.conflicts.length
          ? `<ul class="conflict-list">${preview.conflicts.map((c) => `<li>${esc(c)}</li>`).join("")}</ul>` : ""}
        <div class="workbench-box-actions">
          ${preview.can_rollback ? `<button type="button" class="btn-danger" data-action="rollback-confirm">${ui("确认安全回滚", "Confirm rollback")}</button>` : ""}
          <button type="button" data-action="rollback-cancel">${ui("关闭", "Close")}</button>
        </div>
      </div>` : "";

    const reworkBox = reworkOpen ? `
      <div class="workbench-box">
        <div class="workbench-box-title">${ui("批注打回返工（续跑同一 Codex 会话）", "Request revisions in this session")}</div>
        <textarea id="rework-note" class="rework-input" rows="3" placeholder=ui("写明需要修改的具体位置、问题和重验要求…", "Describe the issue, location and verification steps…")></textarea>
        <div class="workbench-box-actions">
          <button type="button" class="btn-primary" data-action="rework-submit">${ui("发送返工指令", "Submit revision")}</button>
          <button type="button" data-action="rework-cancel">${ui("取消", "Cancel")}</button>
        </div>
      </div>` : "";

    const diffBody = diff ? `
      <div class="diff-section">
        ${checkItems ? `<div class="l1-checks">${checkItems}</div>` : ""}
        ${diff.diff_stat ? `<pre class="diff-stat">${esc(diff.diff_stat)}</pre>` : ""}
        ${renderDiffLines(diff.diff_text)}
        ${diff.truncated ? ui('<p class="muted">Diff 超过 200 KB 已截断显示。</p>', '<p class="muted">Diff truncated at 200 KB.</p>') : ""}
      </div>` : "";

    return `
      <div class="workbench">
        <div class="workbench-actions">
          <button type="button" data-action="toggle-diff">${diff ? ui("刷新 Diff", "Refresh diff") : ui("查看 Diff 与验收", "Inspect diff")}</button>
          <button type="button" data-action="report">${ui("分享验收报告", "Share report")}</button>
          <button type="button" data-action="copy-pr">${ui("复制 PR 描述", "Copy PR description")}</button>
          ${hasSession ? `<button type="button" data-action="toggle-rework">${ui("批注打回返工", "Request revision")}</button>` : ""}
          <button type="button" data-action="rollback-preview">${ui("一键安全回滚", "Check rollback")}</button>
        </div>
        ${rollbackBox}
        ${reworkBox}
        ${diffBody}
      </div>`;
  }

  function reportBubble(data, report) {
    const raw = data.report_raw || (report && JSON.stringify(report, null, 2));
    const rawDisclosure = raw ? disclosure("report-raw", ui("查看原始 JSON", "Raw JSON"), pre(raw)) : "";
    if (!report) {
      const activity = [
        ["progress", ui("进度记录", "Progress"), data.progress_md],
        ["stderr", ui("错误日志末尾", "Error log tail"), data.stderr_tail],
      ].filter(([, , value]) => value).map(([key, label, value]) => disclosure(key, label, pre(value)));
      return `<article class="bubble codex report"><header><h3>${ui("Codex 最终交付", "Codex delivery")}</h3></header>
        <p class="muted">${data.report_raw ? ui("结构化报告暂不可读。", "Cannot read structured report.") : ui("暂无最终报告。", "No final report yet.")}</p>
        ${workbenchPanel(data)}
        ${activity.join("")}${rawDisclosure}</article>`;
    }
    const testResult = report.test_passed ? ui("已通过", "Passed") : ui("未通过或未运行", "Failed or not run");
    return `<article class="bubble codex report">
      <header><h3>${ui("Codex 最终交付", "Codex delivery")}</h3>${badge(report.status)}</header>
      ${markdown(report.summary)}
      <p class="test-result">${ui("验收测试 ·", "Tests ·")} ${testResult}</p>
      <dl>${reportFields.map(([key, label]) => {
        const items = report[key];
        return `<div><dt>${label}</dt><dd>${items.length
          ? `<ul>${items.map((item) => `<li>${esc(item)}</li>`).join("")}</ul>` : "—"}</dd></div>`;
      }).join("")}</dl>
      ${workbenchPanel(data)}
      ${rawDisclosure}
    </article>`;
  }

  function renderSwarmDetail() {
    if (!currentSwarm) {
      detail.innerHTML = ui('<p class="empty">选择左侧 Swarm 团队查看多 Worker 协作泳道与实时共享留言板。</p>', '<p class="empty">Select a team to view its workers and message board.</p>');
      return;
    }
    const sw = currentSwarm;
    const workers = Array.isArray(sw.workers) ? sw.workers : [];
    const messages = Array.isArray(sw.board_messages) ? sw.board_messages : [];
    const mp = swarmMergePreview && swarmMergePreview.swarm_id === sw.swarm_id ? swarmMergePreview : null;
    const canMergeAll = Boolean(mp && mp.ok !== false && mp.can_merge !== false &&
      (!Array.isArray(mp.branches) || mp.branches.every((b) => b.can_merge !== false)));

    const mergeBox = mp ? `
      <div class="workbench-box${canMergeAll ? "" : " is-warn"}">
        <div class="workbench-box-title">${canMergeAll ? ui("Swarm 累计冲突预检通过", "Merge preflight passed") : ui("检测到分支冲突或无法合并", "Conflict or merge unavailable")}</div>
        ${mp.message ? `<p class="muted">${esc(mp.message)}</p>` : ""}
        ${Array.isArray(mp.branches) ? `<ul class="merge-list">${mp.branches.map((b) => `
          <li><strong>${esc(b.worker || b.branch)}</strong>（<code>${esc(b.branch || "")}</code>）· ${b.can_merge === false ? ui("冲突", "Conflict") : b.has_commits === false ? ui("无新提交", "No commits") : ui("可安全合并", "Ready to merge")}
            ${Array.isArray(b.conflicts) && b.conflicts.length ? ` — ${esc(b.conflicts.join(", "))}` : ""}</li>`).join("")}</ul>` : ""}
        <div class="workbench-box-actions">
          ${canMergeAll && !swarmMergeConfirm ? `<button type="button" class="btn-primary" data-action="swarm-merge-arm">${ui("合并到主分支", "Merge into main")}</button>` : ""}
          ${canMergeAll && swarmMergeConfirm ? `<button type="button" class="btn-danger" data-action="swarm-merge-confirm">${ui("二次确认：执行安全合并", "Confirm merge")}</button>` : ""}
          <button type="button" data-action="swarm-merge-close">${ui("关闭", "Close")}</button>
        </div>
      </div>` : "";

    const lanes = workers.map((w) => {
      const mTag = formatModelTag(w.model, w.reasoning_effort);
      const tok = w.token_usage ? (w.token_usage.input_tokens || 0) + (w.token_usage.output_tokens || 0) : 0;
      return `
        <article class="swarm-lane">
          <header>
            <div><strong>@${esc(w.name || "worker")}</strong> <span class="muted">${esc(w.role || "")}</span></div>
            ${badge(w.status)}
          </header>
          <div class="lane-meta">
            ${w.branch ? `<span>${ui("分支", "Branch")} <code>${esc(w.branch)}</code></span>` : `<span>${ui("只读模式", "Read only")}</span>`}
            ${mTag ? `<span>${ui("模型", "Model")} ${esc(mTag)}</span>` : ""}
            ${w.duration_seconds != null ? `<span>${ui("耗时", "Duration")} ${esc(duration(w.duration_seconds))}</span>` : ""}
            ${tok > 0 ? `<span>Token ${esc(number.format(tok))}</span>` : ""}
          </div>
          ${w.diff_stat ? `<pre class="diff-stat">${esc(w.diff_stat)}</pre>` : ""}
          ${w.job_id ? `<button type="button" class="lane-open" data-open-job="${esc(w.job_id)}">${ui("查看该 Worker 对话", "View worker history")}</button>` : ""}
        </article>`;
    }).join("");

    const boardHtml = messages.map((m) => `
      <div class="board-msg" data-kind="${esc(m.kind || "update")}">
        <div class="board-msg-head">
          <span class="board-seq">#${esc(String(m.seq ?? ""))}</span>
          <strong>${esc(m.from || "coordinator")}</strong> → <span class="board-to">@${esc(m.to || "all")}</span>
          <span class="badge">${esc(boardKindLabels.get(m.kind) ?? m.kind ?? ui("消息", "Message"))}</span>
          <span class="muted">${esc(time(m.timestamp))}</span>
        </div>
        ${markdown(m.text || "")}
      </div>`).join("") || `<p class="empty">${ui("共享留言板暂无消息。", "No messages yet.")}</p>`;

    const targetOptions = [ui('<option value="all">@all（全体成员）</option>', '<option value="all">@all (everyone)</option>')]
      .concat(workers.map((w) => `<option value="${esc(w.name)}">@${esc(w.name)}</option>`)).join("");

    detail.innerHTML = `
      <header class="session">
        <div class="session-title"><h2>${esc(sw.goal || sw.swarm_id)}</h2>${badge(workers.some((w) => w.status === "running") ? "running" : "completed")}</div>
        <div class="meta">
          <span>Swarm · ${esc(sw.swarm_id)}</span>
          <span>${esc(String(workers.length))} ${ui("位 Worker", "workers")}</span>
          <span>${esc(time(sw.created_at))}</span>
        </div>
        <div class="cwd">${esc(sw.cwd || "")}</div>
        <div class="workbench-actions" style="margin-top:.65rem">
          <button type="button" data-action="swarm-preflight">${ui("分支冲突预检与合并", "Check and merge branches")}</button>
        </div>
        ${mergeBox}
      </header>
      <div class="conversation">
        <section>
          <h3 class="section-heading">${ui("Worker 并行泳道", "Parallel workers")}</h3>
          <div class="swarm-lanes">${lanes}</div>
        </section>
        <section class="swarm-board-section">
          <h3 class="section-heading">${ui("团队共享留言板（Codex 实时互通）", "Team board")}</h3>
          <div class="swarm-board">${boardHtml}</div>
          <div class="board-composer">
            <select id="board-to" aria-label=ui("接收成员", "Recipient")>${targetOptions}</select>
            <select id="board-kind" aria-label=ui("消息类型", "Message type")>
              <option value="update">${ui("进展", "Update")}</option>
              <option value="contract">${ui("契约", "Contract")}</option>
              <option value="handoff">${ui("交接", "Handoff")}</option>
              <option value="question">${ui("提问", "Question")}</option>
            </select>
            <input id="board-text" type="text" placeholder=ui("向 Swarm 留言板发送协调指令或接口约定…", "Post a coordination note or interface agreement…")>
            <button type="button" class="btn-primary" data-action="swarm-post">${ui("发送", "Send")}</button>
          </div>
        </section>
      </div>`;
  }

  function renderDetail(keepState = true) {
    if (viewMode === "swarms") {
      renderSwarmDetail();
      return;
    }
    if (!current) {
      detail.innerHTML = ui('<p class="empty">选择任务查看对话。</p>', '<p class="empty">Select a job to view the conversation.</p>');
      return;
    }
    const open = new Map(keepState ? [...detail.querySelectorAll("details")].map((node) =>
      [node.dataset.disclosure, node.open]) : []);
    const focused = detail.contains(document.activeElement) ? document.activeElement : null;
    const scroll = detail.scrollTop;
    const pageScroll = window.scrollY;
    const { summary, prompt, events, related_jobs: rounds } = current;
    const { report, hiddenIndex } = resolveReport(current);
    const timeline = events.map((event, index) => index !== hiddenIndex &&
      (showTools || event.type === "agent_message" || event.type === "error") ? eventRow(event, index) : "").join("");
    const emptyTimeline = hiddenIndex >= 0
      ? `${ui("最终回复已合并到下方的「Codex 最终交付」卡片。", "See the final response in Codex delivery below. ")}${showTools ? "" : ui("勾选右上角可查看工具与命令记录。", "Enable tools to see the command log.")}`
      : ui("暂无对话。启用工具与命令可查看执行记录。", "No messages. Enable tools to see the command log.");
    const token = summary.token_usage;
    const modelTag = formatModelTag(summary.model, summary.reasoning_effort);
    const roundBar = summary.session_id ? `
      <nav class="rounds" aria-label=ui("会话轮次", "Turns")>
        ${rounds.map((round, i) => `<button type="button" data-round="${esc(round.job_id)}"
          aria-pressed="${round.job_id === summary.job_id}" title="${esc(round.title)}">${ui("第", "Turn")} ${i + 1} ${ui("轮 ·", "·")} ${esc(round.mode)}</button>`).join("")}
      </nav>` : "";
    detail.innerHTML = `
      <header class="session">
        <div class="session-title"><h2>${esc(summary.title)}</h2>${badge(summary.status)}</div>
        <div class="meta"><span>${esc(english ? new Map([["全局", "Global"], ["工作区", "Workspace"], ["自定义", "Custom"]]).get(summary.source) || summary.source : summary.source)} · ${esc(summary.mode)}</span>${modelTag ? `<span class="meta-model">${ui("模型", "Model")} ${esc(modelTag)}</span>` : ""}<span>${esc(time(summary.started_at))}</span>
          <span>${ui("耗时", "Duration")} ${esc(duration(summary.duration_seconds))}</span>
          <span>${ui("Token 输入", "Tokens in")} ${esc(number.format(token.input_tokens))} ${ui("/ 输出", "/ out")} ${esc(number.format(token.output_tokens))}</span></div>
        <div class="cwd" title="${esc(summary.session_id)}">${esc(summary.cwd || ui("工作目录未知", "Unknown directory"))}</div>
        ${roundBar}
      </header>
      <div class="conversation">
        ${promptBubble(prompt)}
        <div class="timeline-head">
          <h3>${ui("执行时间线", "Timeline")}</h3>
          <label><input type="checkbox" id="tools" ${showTools ? "checked" : ""}> ${showTools ? ui("显示全部 · 切换为只看对话", "Show conversation only") : ui("展开全部工具与命令", "Show tools and commands")}</label>
        </div>
        <div class="timeline">
          ${timeline || `<p class="empty">${emptyTimeline}</p>`}
        </div>
        ${reportBubble(current, report)}
      </div>`;
    for (const node of detail.querySelectorAll("details")) {
      node.open = open.get(node.dataset.disclosure) ?? (showTools && node.closest(".step") !== null);
    }
    if (keepState && focused) {
      const next = [...detail.querySelectorAll("button, input, summary")].find((node) =>
        (focused.id && node.id === focused.id) ||
        (focused.dataset.round && node.dataset.round === focused.dataset.round) ||
        (focused.dataset.action && node.dataset.action === focused.dataset.action) ||
        (focused.tagName === "SUMMARY" && node.tagName === "SUMMARY" &&
          focused.parentElement.dataset.disclosure === node.parentElement.dataset.disclosure));
      next?.focus({ preventScroll: true });
    }
    detail.scrollTop = keepState ? scroll : 0;
    if (keepState && window.scrollY !== pageScroll) window.scrollTo(0, pageScroll);
  }

  async function loadDetail(id, silent = false) {
    const version = ++detailVersion;
    try {
      const data = await request("/api/job", { id }, silent);
      if (version !== detailVersion || id !== selected) return;
      const same = current?.summary.job_id === id;
      current = data;
      renderDetail(same);
    } catch (error) {
      if (version !== detailVersion || id !== selected) return;
      if (!silent || !current) setNotice(error.message);
    }
  }

  function schedulePoll() {
    clearTimeout(pollTimer);
    if (document.hidden || !hasRunning || pollInFlight) return;
    pollTimer = setTimeout(async () => {
      if (document.hidden || !hasRunning) return;
      pollInFlight = true;
      try {
        await loadList(true);
      } finally {
        pollInFlight = false;
        schedulePoll();
      }
    }, 10_000);
  }

  async function loadList(silent = false) {
    const version = ++listVersion;
    if (!silent) {
      clearTimeout(pollTimer);
      refresh.disabled = true;
      setNotice();
    }
    try {
      const payload = await request("/api/jobs", { q: search.value, status: status.value }, silent);
      if (version !== listVersion) return;
      jobs = payload.jobs;
      hasRunning = payload.has_running;
      byId("live").hidden = !hasRunning;
      if (!selected && jobs.length) selected = jobs[0].job_id;
      renderList();
      if (selected && (!silent || (!document.hidden && (!current ||
        current.related_jobs.some((round) => round.status === "running") || hasRunning)))) {
        await loadDetail(selected, silent);
      }
    } catch (error) {
      if (version === listVersion && !silent) {
        if (!jobs.length) replaceList(ui('<p class="empty">任务列表读取失败。</p>', '<p class="empty">Failed to load jobs.</p>'));
        setNotice(error.message);
      }
    } finally {
      if (version === listVersion) {
        refresh.disabled = false;
        schedulePoll();
      }
    }
  }

  async function loadSwarms(silent = false) {
    try {
      const payload = await request("/api/swarms", null, silent);
      swarms = Array.isArray(payload?.swarms) ? payload.swarms : [];
      if (swarmCountEl) {
        swarmCountEl.textContent = String(swarms.length);
        swarmCountEl.hidden = swarms.length === 0;
      }
      if (!selectedSwarm && swarms.length) selectedSwarm = swarms[0].swarm_id;
      if (viewMode === "swarms") {
        renderList();
        if (selectedSwarm) await loadSwarmDetail(selectedSwarm, silent);
        else renderSwarmDetail();
      }
    } catch {
      // Optional swarm list fails silently.
    }
  }

  async function loadSwarmDetail(id, silent = false) {
    const version = ++swarmVersion;
    try {
      const data = await request("/api/swarm", { id }, silent);
      if (version !== swarmVersion || id !== selectedSwarm) return;
      currentSwarm = data;
      if (viewMode === "swarms") renderSwarmDetail();
    } catch (error) {
      if (version === swarmVersion && !silent) setNotice(error.message);
    }
  }

  function setViewMode(mode) {
    viewMode = mode === "swarms" ? "swarms" : "jobs";
    for (const btn of document.querySelectorAll?.(".mode-tab") || []) {
      btn.setAttribute("aria-selected", String(btn.dataset.mode === viewMode));
    }
    renderList();
    if (viewMode === "swarms") {
      if (selectedSwarm) void loadSwarmDetail(selectedSwarm);
      else renderSwarmDetail();
    } else {
      renderDetail(false);
    }
  }

  function selectJob(id) {
    selected = id;
    rollbackPreview = null;
    reworkOpen = false;
    if (current?.summary.job_id !== id) {
      current = null;
      detail.innerHTML = ui('<p class="empty">正在读取对话…</p>', '<p class="empty">Loading conversation…</p>');
    }
    if (viewMode !== "jobs") setViewMode("jobs");
    else renderList();
    screen("detail");
    setNotice();
    void loadDetail(id);
  }

  function bindReviewActions() {
    const toggle = byId("review-enable");
    const bar = byId("review-actions");
    const dialog = byId("review-dialog");
    if (!toggle || !bar || !dialog?.showModal) return;
    const storageKey = "acs.reviewButtons.v1";
    const actions = [byId("review-start"), byId("review-fix"), byId("review-again")];
    const ids = byId("review-ids");
    const output = byId("review-text");
    const error = byId("review-error");
    const confirm = byId("review-confirm");
    const host = window.sidecar;
    const conversation = host?.conversationId;
    const canSend = Boolean(conversation && typeof host?.agent?.sendMessage === "function");
    let pending = false;

    byId("review-label").textContent = ui("审查按钮", "Review buttons");
    actions[0].textContent = ui("双模型审查", "Dual review");
    actions[1].textContent = ui("修复问题", "Fix findings");
    actions[2].textContent = ui("重新审查", "Review again");
    byId("review-context").textContent = canSend
      ? ui("发送至当前 Gemini 会话，使用当前工作区", "Uses the active Gemini conversation and workspace")
      : ui("未连接会话，可复制指令到 Gemini", "No conversation attached. Copy a prompt to Gemini.");
    byId("review-close").textContent = ui("取消", "Cancel");
    byId("review-ids-label").textContent = ui("问题编号（逗号分隔）", "Finding numbers (comma-separated)");
    toggle.checked = false;
    try { toggle.checked = localStorage.getItem(storageKey) === "on"; } catch {}
    bar.hidden = !toggle.checked;
    toggle.addEventListener("change", () => {
      bar.hidden = !toggle.checked;
      if (bar.hidden && dialog.open) dialog.close();
      try { localStorage.setItem(storageKey, toggle.checked ? "on" : "off"); }
      catch { setNotice(ui("本次打开期间生效", "Preference applies to this view only"), 3000); }
    });

    function showPrompt(message, failed) {
      byId("review-title").textContent = ui("复制到 Gemini", "Copy to Gemini");
      byId("review-description").textContent = failed
        ? ui("未确认发送成功。先检查当前对话，避免重复派单。", "Delivery unconfirmed. Check the conversation before retrying.")
        : ui("在目标项目的 Gemini 对话中粘贴并发送。", "Paste into Gemini in the target project.");
      byId("review-choices").hidden = true;
      output.hidden = false;
      output.value = message;
      error.textContent = "";
      confirm.textContent = ui("复制指令", "Copy prompt");
      if (!dialog.open) dialog.showModal();
      output.select();
    }

    async function dispatch(message) {
      if (!toggle.checked || pending) return;
      if (!canSend || host.conversationId !== conversation) return showPrompt(message, false);
      pending = true;
      for (const button of actions) button.disabled = true;
      if (dialog.open) dialog.close();
      try {
        const result = await host.agent.sendMessage(message, conversation);
        if (result?.error || result?.success === false) throw new Error("Delivery failed");
        setNotice(ui("已发送，请在 Gemini 当前会话查看结果。", "Sent. See the active Gemini conversation for results."), 5000);
      } catch {
        if (toggle.checked) showPrompt(message, true);
      } finally {
        pending = false;
        for (const button of actions) button.disabled = false;
      }
    }

    actions[0].onclick = () => dispatch(ui(
      "双模型审查当前工作区的 Git 改动。请用 codex_review_diff，只读审查，按严重程度编号汇总。",
      "Dual review the current workspace diff using codex_review_diff. Read only. Number findings by severity."));
    actions[2].onclick = () => dispatch(ui(
      "重新审查当前工作区的 Git 改动。用 codex_review_diff 重新做双模型只读审查，核对上次问题并列出新增问题。",
      "Review again using codex_review_diff. Run a fresh read-only dual review, verify prior findings and list new ones."));
    actions[1].onclick = () => {
      if (!toggle.checked || pending) return;
      byId("review-title").textContent = actions[1].textContent;
      byId("review-description").textContent = ui(
        "按当前 Gemini 会话最新审查报告的编号修复。确认后可修改工作区文件。",
        "Use finding numbers from the latest review in this Gemini conversation. Confirming allows workspace edits.");
      error.textContent = "";
      byId("review-choices").hidden = false;
      output.hidden = true;
      ids.value = "";
      confirm.textContent = canSend ? ui("确认修复", "Confirm fix") : ui("生成指令", "Prepare prompt");
      dialog.showModal();
      ids.focus();
    };
    byId("review-close").onclick = () => dialog.close();
    byId("review-form").onsubmit = async event => {
      event.preventDefault();
      if (!toggle.checked || pending) return;
      if (!output.hidden) {
        if (await copyText(output.value, ui("指令已复制", "Prompt copied"))) dialog.close();
        else output.select();
        return;
      }
      const numbers = ids.value.trim().replaceAll("，", ",").split(",").map(s => s.trim());
      if (numbers.some(n => !/^[1-9]\d{0,3}$/.test(n))) {
        error.textContent = ui("请输入正整数编号，例如 1, 3。", "Enter positive numbers, e.g. 1, 3.");
        ids.focus();
        return;
      }
      const selectedIds = [...new Set(numbers)].join(", ");
      await dispatch(ui(
        "只修复本会话最新审查报告中的问题 #" + selectedIds + "。先核对仓库和 Diff 指纹，报告缺失、过期或编号不明确时先询问，不要修改。",
        "Fix only findings #" + selectedIds + " from the latest review in this conversation. Verify repository and diff fingerprint. Ask before editing if missing, stale or ambiguous."));
    };
  }

  bindReviewActions();

  async function copyText(text, okMessage) {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const field = document.createElement("textarea");
      field.value = text;
      field.className = "clipboard";
      document.body.append(field);
      field.select();
      let copied = false;
      try {
        copied = document.execCommand("copy");
      } catch {
        // Clipboard permissions vary between the host and standalone browser.
      } finally {
        field.remove();
      }
      if (!copied) {
        setNotice(ui("复制失败，请手动选中复制。", "Copy failed. Select the text manually."));
        return;
      }
    }
    setNotice(okMessage, 3000);
    return true;
  }

  list.addEventListener("click", (event) => {
    const swBtn = event.target.closest("[data-swarm]");
    if (swBtn) {
      selectedSwarm = swBtn.dataset.swarm;
      swarmMergePreview = null;
      swarmMergeConfirm = false;
      renderList();
      screen("detail");
      void loadSwarmDetail(selectedSwarm);
      return;
    }
    const button = event.target.closest("[data-job]");
    if (button) selectJob(button.dataset.job);
  });
  detail.addEventListener("click", async (event) => {
    const openJob = event.target.closest("[data-open-job]");
    if (openJob) {
      selectJob(openJob.dataset.openJob);
      return;
    }
    const round = event.target.closest("[data-round]");
    if (round) {
      selectJob(round.dataset.round);
      return;
    }
    const actionBtn = event.target.closest("[data-action]");
    if (!actionBtn) return;
    const action = actionBtn.dataset.action;

    if (action === "report" && current) return previewReport(current);
    if (action === "copy" && current) {
      await copyText(current.prompt, ui("任务书已复制。", "Brief copied."));
      return;
    }
    if (action === "toggle-diff" && current) {
      const jobId = current.summary.job_id;
      try {
        const diff = await request("/api/diff", { id: jobId });
        diffCache.set(jobId, diff);
        renderDetail(true);
      } catch (error) {
        setNotice(`${ui("读取 Diff 失败：", "Failed to load diff:")}${error.message}`);
      }
      return;
    }
    if (action === "copy-pr" && current) {
      try {
        const res = await request("/api/pr-summary", { id: current.summary.job_id, lang: ui("zh", "en") });
        await copyText(res.markdown || "", ui("PR 描述已复制到剪贴板。", "PR description copied."));
      } catch (error) {
        setNotice(`${ui("生成 PR 描述失败：", "Failed to create PR description:")}${error.message}`);
      }
      return;
    }
    if (action === "rollback-preview" && current) {
      const jobId = current.summary.job_id;
      try {
        const res = await request("/api/rollback", null, false, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ job_id: jobId, dry_run: true }),
        });
        rollbackPreview = { ...res, job_id: jobId };
        renderDetail(true);
      } catch (error) {
        rollbackPreview = { job_id: jobId, can_rollback: false, message: error.message };
        renderDetail(true);
      }
      return;
    }
    if (action === "rollback-cancel") {
      rollbackPreview = null;
      renderDetail(true);
      return;
    }
    if (action === "rollback-confirm" && current) {
      const jobId = current.summary.job_id;
      try {
        const res = await request("/api/rollback", null, false, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ job_id: jobId, dry_run: false, confirm: true }),
        });
        rollbackPreview = null;
        diffCache.delete(jobId);
        setNotice(res.message || ui("已安全回滚本次任务改动（已自动保存回滚前补丁备份）。", "Rolled back. A backup patch was saved."), 4500);
        renderDetail(true);
      } catch (error) {
        rollbackPreview = { job_id: jobId, can_rollback: false, message: error.message };
        renderDetail(true);
      }
      return;
    }
    if (action === "toggle-rework") {
      reworkOpen = !reworkOpen;
      renderDetail(true);
      return;
    }
    if (action === "rework-cancel") {
      reworkOpen = false;
      renderDetail(true);
      return;
    }
    if (action === "rework-submit" && current) {
      const note = byId("rework-note")?.value?.trim() || "";
      if (!note) {
        setNotice(ui("请先填写返工批注。", "Enter a revision request."));
        return;
      }
      try {
        const res = await request("/api/rework", null, false, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ job_id: current.summary.job_id, note }),
        });
        reworkOpen = false;
        setNotice(`${ui("已派发返工任务（", "Revision started (")}${res.job_id || ui("新轮次", "new turn")}）。`, 4000);
        await loadList();
        if (res.job_id) selectJob(res.job_id);
      } catch (error) {
        setNotice(`${ui("派发返工失败：", "Revision failed:")}${error.message}`);
      }
      return;
    }
    if (action === "swarm-preflight" && currentSwarm) {
      const sid = currentSwarm.swarm_id;
      try {
        const res = await request("/api/swarm/merge", null, false, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ swarm_id: sid, dry_run: true }),
        });
        swarmMergePreview = { ...res, swarm_id: sid };
        swarmMergeConfirm = false;
        renderSwarmDetail();
      } catch (error) {
        swarmMergePreview = { swarm_id: sid, can_merge: false, message: error.message };
        renderSwarmDetail();
      }
      return;
    }
    if (action === "swarm-merge-arm") {
      swarmMergeConfirm = true;
      renderSwarmDetail();
      return;
    }
    if (action === "swarm-merge-close") {
      swarmMergePreview = null;
      swarmMergeConfirm = false;
      renderSwarmDetail();
      return;
    }
    if (action === "swarm-merge-confirm" && currentSwarm) {
      const sid = currentSwarm.swarm_id;
      try {
        const res = await request("/api/swarm/merge", null, false, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ swarm_id: sid, dry_run: false, confirm: true }),
        });
        swarmMergePreview = null;
        swarmMergeConfirm = false;
        setNotice(res.message || ui("Swarm 分支已安全合并到主分支。", "Swarm branches merged."), 4500);
        await loadSwarmDetail(sid);
      } catch (error) {
        swarmMergePreview = { swarm_id: sid, can_merge: false, message: error.message };
        swarmMergeConfirm = false;
        renderSwarmDetail();
      }
      return;
    }
    if (action === "swarm-post" && currentSwarm) {
      const inputEl = byId("board-text");
      const text = inputEl?.value?.trim() || "";
      if (!text) return;
      const to = byId("board-to")?.value || "all";
      const kind = byId("board-kind")?.value || "update";
      try {
        await request("/api/swarm/post", null, false, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ swarm_id: currentSwarm.swarm_id, text, to, kind }),
        });
        if (inputEl) inputEl.value = "";
        setNotice(ui("留言已发送到团队共享留言板。", "Message sent."), 2500);
        await loadSwarmDetail(currentSwarm.swarm_id);
      } catch (error) {
        setNotice(`${ui("发送留言失败：", "Send failed:")}${error.message}`);
      }
    }
  });
  detail.addEventListener("change", (event) => {
    if (event.target.id !== "tools") return;
    showTools = event.target.checked;
    renderDetail();
  });
  search.addEventListener("input", () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => void loadList(), 200);
  });
  status.addEventListener("change", () => void loadList());
  refresh.addEventListener("click", () => {
    void loadList();
    void loadModels();
    void loadSwarms();
  });
  for (const btn of document.querySelectorAll?.(".mode-tab") || []) {
    btn.addEventListener("click", () => setViewMode(btn.dataset.mode));
  }
  modelSelect?.addEventListener("change", () => void savePrefs({ model: modelSelect.value }));
  effortSelect?.addEventListener("change", () => void savePrefs({ reasoning_effort: effortSelect.value }));
  autoDowngradeInput?.addEventListener("change", () => void savePrefs({ auto_downgrade: autoDowngradeInput.checked }));
  byId("show-list").addEventListener("click", () => screen("list"));
  byId("show-detail").addEventListener("click", () => screen("detail"));
  document.addEventListener("visibilitychange", schedulePoll);
  if (selected) screen("detail");
  void loadList();
  void loadModels();
  void loadSwarms(true);
})();
