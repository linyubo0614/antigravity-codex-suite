(() => {
  "use strict";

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
    ["running", "运行中"], ["completed", "已完成"], ["failed", "失败"],
    ["cancelled", "已取消"], ["blocked", "受阻"], ["needs_clarification", "待澄清"],
  ]);
  const effortLabels = new Map([
    ["minimal", "minimal · 极简"], ["low", "low · 低"], ["medium", "medium · 中"],
    ["high", "high · 高"], ["xhigh", "xhigh · 极高"], ["max", "max · 最大"], ["ultra", "ultra · 极限"],
  ]);
  const fallbackEfforts = ["low", "medium", "high", "xhigh", "max", "ultra"];
  const effortLabel = (value) => effortLabels.get(value) ?? value;
  const boardKindLabels = new Map([
    ["update", "进展"], ["contract", "契约"], ["question", "提问"], ["handoff", "交接"], ["blocker", "阻塞"],
  ]);
  const labels = new Map([
    ["thread.started", "会话开始"], ["agent_message", "Codex"],
    ["command_execution", "命令"], ["file_change", "文件改动"],
    ["web_search", "网页搜索"], ["mcp_tool_call", "MCP 工具"],
    ["error", "错误 / 重连"], ["turn.completed", "轮次结束"],
  ]);
  const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const format = (value) => typeof value === "object" && value !== null
    ? JSON.stringify(value, null, 2) : String(value ?? "");
  const pre = (value) => `<pre>${esc(format(value))}</pre>`;
  const number = new Intl.NumberFormat("zh-CN");
  const date = new Intl.DateTimeFormat("zh-CN", {
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
  });
  const time = (value) => Number.isFinite(Date.parse(value)) ? date.format(new Date(value)) : "—";
  const duration = (seconds) => {
    if (seconds == null) return "—";
    const total = Math.floor(seconds);
    return total < 60 ? `${total} 秒` : `${Math.floor(total / 60)} 分 ${total % 60} 秒`;
  };
  const badge = (value) => {
    const label = statusLabels.get(value) ?? value ?? "未知";
    return `<span class="badge" data-state="${esc(value)}">${esc(label)}</span>`;
  };
  function disclosure(key, title, content) {
    return `<details data-disclosure="${esc(key)}"><summary>${esc(title)}</summary>${content}</details>`;
  }

  const reportFields = [
    ["changed_files", "改动文件"], ["commands_run", "执行命令"],
    ["blockers", "阻塞项"], ["questions_for_user", "待确认问题"],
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
    if (data.error || response.ok === false) throw new Error(data.error || "读取失败");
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
      modelSelect.innerHTML = '<option value="">模型列表暂不可用</option>';
      effortSelect.innerHTML = '<option value="">跟随默认</option>';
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
      ? `跟随默认 (${defaultModelEntry?.display_name || defaults.model})`
      : "跟随 Codex 默认";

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
    const defaultEffortLabel = defaultEffortHint ? `跟随默认 (${defaultEffortHint})` : "跟随默认";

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
        if (adv.remaining_5h != null) parts.push(`5 小时余量 ${Math.round(adv.remaining_5h)}%`);
        if (adv.remaining_week != null) parts.push(`周余量 ${Math.round(adv.remaining_week)}%`);
        const autoNote = prefs.auto_downgrade ? "已开启低额自动降级（后续任务自动降至 medium）" : "建议勾选右上角「低额降级」或切换轻量模型";
        quotaBanner.textContent = `Codex 额度偏低（${parts.join(" · ") || "触发预警"}）：${autoNote}。`;
        quotaBanner.hidden = false;
      } else {
        quotaBanner.textContent = "";
        quotaBanner.hidden = true;
      }
    }
    modelSelect.title = hasChoices
      ? "派发新任务时默认使用的 Codex 模型（仅作用于编排器，不改 config.toml）"
      : "未发现本地模型缓存（~/.codex/models_cache.json），沿用 Codex 默认";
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
        const modelDisplay = findModelEntry(eff.model)?.display_name || eff.model || "Codex 默认";
        const tag = formatModelTag(modelDisplay, eff.reasoning_effort);
        if (Object.hasOwn(patch, "auto_downgrade")) {
          setNotice(prefs.auto_downgrade ? "已开启低额度自动降级推理强度。" : "已关闭低额度自动降级。", 3000);
        } else if (!prefs.model && !prefs.reasoning_effort) {
          setNotice(`已恢复跟随 Codex 默认配置${tag ? `（${tag}）` : ""}。`, 3000);
        } else {
          setNotice(`默认派单模型已设为 ${tag || modelDisplay}（后续新任务生效）。`, 3000);
        }
      }
    } catch (error) {
      setNotice(`保存模型偏好失败：${error.message}`);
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
          <span class="job-meta">${esc(String(sw.worker_count))} 位 Worker${sw.running_workers > 0 ? ` · ${sw.running_workers} 运行中` : ""} · ${esc(time(sw.created_at))}</span>
        </button>`).join("") || '<p class="empty">暂无 Swarm 团队记录。让 Gemini 用 codex_swarm_create 派发多 Worker 协作后会显示在这里。</p>';
      replaceList(html);
      return;
    }
    const html = jobs.map((job) => `
      <button class="job" type="button" data-job="${esc(job.job_id)}"${job.job_id === selected ? ' aria-current="true"' : ""}>
        <span class="job-heading"><strong>${esc(job.title)}</strong>${badge(job.status)}</span>
        <span class="job-meta">${esc([job.source, job.cwd_name || job.mode, job.model, time(job.started_at)].filter(Boolean).join(" · "))}</span>
      </button>`).join("") || '<p class="empty">没有符合条件的任务。</p>';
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
      <header><h3>Gemini 任务书</h3><button type="button" data-action="copy">复制</button></header>
      ${clipped ? `<div class="prompt-preview">${pre(preview + "…")}</div>` : ""}
      ${clipped ? disclosure("prompt", "展开完整任务书", pre(prompt)) : pre(prompt || "暂无任务书。")}
    </article>`;
  }

  function eventContent(event) {
    switch (event.type) {
      case "thread.started": return pre(event.thread_id || event.session_id || event.thread?.id);
      case "command_execution": return pre(event.command) +
        (event.aggregated_output || event.output ? pre(event.aggregated_output || event.output) : "");
      case "file_change": return pre(Array.isArray(event.changes)
        ? event.changes.map((change) => `${change?.kind || "修改"}  ${change?.path || ""}`).join("\n")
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
      ? (event.exit_code == null ? event.status || "" : `退出码 ${event.exit_code}`) : "";
    const caption = event.type === "command_execution" ? event.command
      : event.type === "error" ? event.message || event.error?.message : "";
    const headline = String(caption || "").slice(0, 110);
    return `<div class="step${event.type === "error" || (typeof event.exit_code === "number" && event.exit_code !== 0) ? " step-error" : ""}">
      ${disclosure(`event-${event.id ?? index}`, [label, tool, exit, headline].filter(Boolean).join(" · "), eventContent(event))}
    </div>`;
  }

  function renderDiffLines(diffText) {
    if (!diffText || !diffText.trim()) return '<p class="muted">当前任务无代码文本差异。</p>';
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

  function workbenchPanel(data) {
    const jobId = data.summary.job_id;
    const diff = diffCache.get(jobId);
    const hasSession = Boolean(data.summary.session_id);
    const checks = diff?.l1_checks;
    const checkItems = checks ? [
      ["退出码 0", checks.exit_ok],
      ["报告结构合法", checks.report_valid],
      ["验收测试通过", checks.test_passed],
      ["已执行验证命令", checks.has_commands],
    ].map(([lbl, ok]) => `<span class="l1-pill" data-ok="${ok ? "1" : "0"}">${ok ? "✓" : "·"} ${esc(lbl)}</span>`).join("") : "";

    const preview = rollbackPreview && rollbackPreview.job_id === jobId ? rollbackPreview : null;
    const rollbackBox = preview ? `
      <div class="workbench-box${preview.can_rollback ? "" : " is-warn"}">
        <div class="workbench-box-title">${preview.can_rollback ? "安全回滚预检通过（执行前将自动备份当前未提交补丁）" : "严格安全模式已拦截回滚"}</div>
        <p class="muted">${esc(preview.message || "")}</p>
        ${Array.isArray(preview.conflicts) && preview.conflicts.length
          ? `<ul class="conflict-list">${preview.conflicts.map((c) => `<li>${esc(c)}</li>`).join("")}</ul>` : ""}
        <div class="workbench-box-actions">
          ${preview.can_rollback ? `<button type="button" class="btn-danger" data-action="rollback-confirm">确认安全回滚</button>` : ""}
          <button type="button" data-action="rollback-cancel">关闭</button>
        </div>
      </div>` : "";

    const reworkBox = reworkOpen ? `
      <div class="workbench-box">
        <div class="workbench-box-title">批注打回返工（续跑同一 Codex 会话）</div>
        <textarea id="rework-note" class="rework-input" rows="3" placeholder="写明需要修改的具体位置、问题和重验要求…"></textarea>
        <div class="workbench-box-actions">
          <button type="button" class="btn-primary" data-action="rework-submit">发送返工指令</button>
          <button type="button" data-action="rework-cancel">取消</button>
        </div>
      </div>` : "";

    const diffBody = diff ? `
      <div class="diff-section">
        ${checkItems ? `<div class="l1-checks">${checkItems}</div>` : ""}
        ${diff.diff_stat ? `<pre class="diff-stat">${esc(diff.diff_stat)}</pre>` : ""}
        ${renderDiffLines(diff.diff_text)}
        ${diff.truncated ? '<p class="muted">Diff 超过 200 KB 已截断显示。</p>' : ""}
      </div>` : "";

    return `
      <div class="workbench">
        <div class="workbench-actions">
          <button type="button" data-action="toggle-diff">${diff ? "刷新 Diff" : "查看 Diff 与验收"}</button>
          <button type="button" data-action="copy-pr">复制 PR 描述</button>
          ${hasSession ? `<button type="button" data-action="toggle-rework">批注打回返工</button>` : ""}
          <button type="button" data-action="rollback-preview">一键安全回滚</button>
        </div>
        ${rollbackBox}
        ${reworkBox}
        ${diffBody}
      </div>`;
  }

  function reportBubble(data, report) {
    const raw = data.report_raw || (report && JSON.stringify(report, null, 2));
    const rawDisclosure = raw ? disclosure("report-raw", "查看原始 JSON", pre(raw)) : "";
    if (!report) {
      const activity = [
        ["progress", "进度记录", data.progress_md],
        ["stderr", "错误日志末尾", data.stderr_tail],
      ].filter(([, , value]) => value).map(([key, label, value]) => disclosure(key, label, pre(value)));
      return `<article class="bubble codex report"><header><h3>Codex 最终交付</h3></header>
        <p class="muted">${data.report_raw ? "结构化报告暂不可读。" : "暂无最终报告。"}</p>
        ${workbenchPanel(data)}
        ${activity.join("")}${rawDisclosure}</article>`;
    }
    const testResult = report.test_passed ? "已通过" : "未通过或未运行";
    return `<article class="bubble codex report">
      <header><h3>Codex 最终交付</h3>${badge(report.status)}</header>
      ${markdown(report.summary)}
      <p class="test-result">验收测试 · ${testResult}</p>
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
      detail.innerHTML = '<p class="empty">选择左侧 Swarm 团队查看多 Worker 协作泳道与实时共享留言板。</p>';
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
        <div class="workbench-box-title">${canMergeAll ? "Swarm 累计冲突预检通过" : "检测到分支冲突或无法合并"}</div>
        ${mp.message ? `<p class="muted">${esc(mp.message)}</p>` : ""}
        ${Array.isArray(mp.branches) ? `<ul class="merge-list">${mp.branches.map((b) => `
          <li><strong>${esc(b.worker || b.branch)}</strong>（<code>${esc(b.branch || "")}</code>）· ${b.can_merge === false ? "冲突" : b.has_commits === false ? "无新提交" : "可安全合并"}
            ${Array.isArray(b.conflicts) && b.conflicts.length ? ` — ${esc(b.conflicts.join(", "))}` : ""}</li>`).join("")}</ul>` : ""}
        <div class="workbench-box-actions">
          ${canMergeAll && !swarmMergeConfirm ? `<button type="button" class="btn-primary" data-action="swarm-merge-arm">合并到主分支</button>` : ""}
          ${canMergeAll && swarmMergeConfirm ? `<button type="button" class="btn-danger" data-action="swarm-merge-confirm">二次确认：执行安全合并</button>` : ""}
          <button type="button" data-action="swarm-merge-close">关闭</button>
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
            ${w.branch ? `<span>分支 <code>${esc(w.branch)}</code></span>` : "<span>只读模式</span>"}
            ${mTag ? `<span>模型 ${esc(mTag)}</span>` : ""}
            ${w.duration_seconds != null ? `<span>耗时 ${esc(duration(w.duration_seconds))}</span>` : ""}
            ${tok > 0 ? `<span>Token ${esc(number.format(tok))}</span>` : ""}
          </div>
          ${w.diff_stat ? `<pre class="diff-stat">${esc(w.diff_stat)}</pre>` : ""}
          ${w.job_id ? `<button type="button" class="lane-open" data-open-job="${esc(w.job_id)}">查看该 Worker 对话</button>` : ""}
        </article>`;
    }).join("");

    const boardHtml = messages.map((m) => `
      <div class="board-msg" data-kind="${esc(m.kind || "update")}">
        <div class="board-msg-head">
          <span class="board-seq">#${esc(String(m.seq ?? ""))}</span>
          <strong>${esc(m.from || "coordinator")}</strong> → <span class="board-to">@${esc(m.to || "all")}</span>
          <span class="badge">${esc(boardKindLabels.get(m.kind) ?? m.kind ?? "消息")}</span>
          <span class="muted">${esc(time(m.timestamp))}</span>
        </div>
        ${markdown(m.text || "")}
      </div>`).join("") || '<p class="empty">共享留言板暂无消息。</p>';

    const targetOptions = ['<option value="all">@all（全体成员）</option>']
      .concat(workers.map((w) => `<option value="${esc(w.name)}">@${esc(w.name)}</option>`)).join("");

    detail.innerHTML = `
      <header class="session">
        <div class="session-title"><h2>${esc(sw.goal || sw.swarm_id)}</h2>${badge(workers.some((w) => w.status === "running") ? "running" : "completed")}</div>
        <div class="meta">
          <span>Swarm · ${esc(sw.swarm_id)}</span>
          <span>${esc(String(workers.length))} 位 Worker</span>
          <span>${esc(time(sw.created_at))}</span>
        </div>
        <div class="cwd">${esc(sw.cwd || "")}</div>
        <div class="workbench-actions" style="margin-top:.65rem">
          <button type="button" data-action="swarm-preflight">分支冲突预检与合并</button>
        </div>
        ${mergeBox}
      </header>
      <div class="conversation">
        <section>
          <h3 class="section-heading">Worker 并行泳道</h3>
          <div class="swarm-lanes">${lanes}</div>
        </section>
        <section class="swarm-board-section">
          <h3 class="section-heading">团队共享留言板（Codex 实时互通）</h3>
          <div class="swarm-board">${boardHtml}</div>
          <div class="board-composer">
            <select id="board-to" aria-label="接收成员">${targetOptions}</select>
            <select id="board-kind" aria-label="消息类型">
              <option value="update">进展</option>
              <option value="contract">契约</option>
              <option value="handoff">交接</option>
              <option value="question">提问</option>
            </select>
            <input id="board-text" type="text" placeholder="向 Swarm 留言板发送协调指令或接口约定…">
            <button type="button" class="btn-primary" data-action="swarm-post">发送</button>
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
      detail.innerHTML = '<p class="empty">选择任务查看对话。</p>';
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
      ? `最终回复已合并到下方的「Codex 最终交付」卡片。${showTools ? "" : "勾选右上角可查看工具与命令记录。"}`
      : "暂无对话。启用工具与命令可查看执行记录。";
    const token = summary.token_usage;
    const modelTag = formatModelTag(summary.model, summary.reasoning_effort);
    const roundBar = summary.session_id ? `
      <nav class="rounds" aria-label="会话轮次">
        ${rounds.map((round, i) => `<button type="button" data-round="${esc(round.job_id)}"
          aria-pressed="${round.job_id === summary.job_id}" title="${esc(round.title)}">第 ${i + 1} 轮 · ${esc(round.mode)}</button>`).join("")}
      </nav>` : "";
    detail.innerHTML = `
      <header class="session">
        <div class="session-title"><h2>${esc(summary.title)}</h2>${badge(summary.status)}</div>
        <div class="meta"><span>${esc(summary.source)} · ${esc(summary.mode)}</span>${modelTag ? `<span class="meta-model">模型 ${esc(modelTag)}</span>` : ""}<span>${esc(time(summary.started_at))}</span>
          <span>耗时 ${esc(duration(summary.duration_seconds))}</span>
          <span>Token 输入 ${esc(number.format(token.input_tokens))} / 输出 ${esc(number.format(token.output_tokens))}</span></div>
        <div class="cwd" title="${esc(summary.session_id)}">${esc(summary.cwd || "工作目录未知")}</div>
        ${roundBar}
      </header>
      <div class="conversation">
        ${promptBubble(prompt)}
        <div class="timeline-head">
          <h3>执行时间线</h3>
          <label><input type="checkbox" id="tools" ${showTools ? "checked" : ""}> ${showTools ? "显示全部 · 切换为只看对话" : "展开全部工具与命令"}</label>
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
        if (!jobs.length) replaceList('<p class="empty">任务列表读取失败。</p>');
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
      detail.innerHTML = '<p class="empty">正在读取对话…</p>';
    }
    if (viewMode !== "jobs") setViewMode("jobs");
    else renderList();
    screen("detail");
    setNotice();
    void loadDetail(id);
  }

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
        setNotice("复制失败，请手动选中复制。");
        return;
      }
    }
    setNotice(okMessage, 3000);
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

    if (action === "copy" && current) {
      await copyText(current.prompt, "任务书已复制。");
      return;
    }
    if (action === "toggle-diff" && current) {
      const jobId = current.summary.job_id;
      try {
        const diff = await request("/api/diff", { id: jobId });
        diffCache.set(jobId, diff);
        renderDetail(true);
      } catch (error) {
        setNotice(`读取 Diff 失败：${error.message}`);
      }
      return;
    }
    if (action === "copy-pr" && current) {
      try {
        const res = await request("/api/pr-summary", { id: current.summary.job_id });
        await copyText(res.markdown || "", "PR 描述已复制到剪贴板。");
      } catch (error) {
        setNotice(`生成 PR 描述失败：${error.message}`);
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
        setNotice(res.message || "已安全回滚本次任务改动（已自动保存回滚前补丁备份）。", 4500);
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
        setNotice("请先填写返工批注。");
        return;
      }
      try {
        const res = await request("/api/rework", null, false, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ job_id: current.summary.job_id, note }),
        });
        reworkOpen = false;
        setNotice(`已派发返工任务（${res.job_id || "新轮次"}）。`, 4000);
        await loadList();
        if (res.job_id) selectJob(res.job_id);
      } catch (error) {
        setNotice(`派发返工失败：${error.message}`);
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
        setNotice(res.message || "Swarm 分支已安全合并到主分支。", 4500);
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
        setNotice("留言已发送到团队共享留言板。", 2500);
        await loadSwarmDetail(currentSwarm.swarm_id);
      } catch (error) {
        setNotice(`发送留言失败：${error.message}`);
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
