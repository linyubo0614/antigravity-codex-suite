(() => {
  "use strict";

  const byId = (id) => document.getElementById(id);
  const list = byId("job-list");
  const detail = byId("detail");
  const search = byId("search");
  const status = byId("status");
  const refresh = byId("refresh");
  const notice = byId("notice");
  const modelSelect = byId("model-select");
  const effortSelect = byId("effort-select");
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
  let current = null;
  let modelsInfo = null;
  let selected = params.get("id");
  let hasRunning = false;
  let showTools = false;
  let listVersion = 0;
  let detailVersion = 0;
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
        if (!prefs.model && !prefs.reasoning_effort) {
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
      ${rawDisclosure}
    </article>`;
  }

  function renderDetail(keepState = true) {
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

  function selectJob(id) {
    selected = id;
    if (current?.summary.job_id !== id) {
      current = null;
      detail.innerHTML = '<p class="empty">正在读取对话…</p>';
    }
    renderList();
    screen("detail");
    setNotice();
    void loadDetail(id);
  }

  list.addEventListener("click", (event) => {
    const button = event.target.closest("[data-job]");
    if (button) selectJob(button.dataset.job);
  });
  detail.addEventListener("click", async (event) => {
    const round = event.target.closest("[data-round]");
    if (round) selectJob(round.dataset.round);
    const copy = event.target.closest("[data-action=copy]");
    if (!copy || !current) return;
    const prompt = current.prompt;
    try {
      await navigator.clipboard.writeText(prompt);
    } catch {
      const field = document.createElement("textarea");
      field.value = prompt;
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
        copy.focus();
      }
      if (!copied) {
        setNotice("复制失败。可展开任务书并选中文字复制。");
        return;
      }
    }
    setNotice("任务书已复制。");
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
  });
  modelSelect?.addEventListener("change", () => void savePrefs({ model: modelSelect.value }));
  effortSelect?.addEventListener("change", () => void savePrefs({ reasoning_effort: effortSelect.value }));
  byId("show-list").addEventListener("click", () => screen("list"));
  byId("show-detail").addEventListener("click", () => screen("detail"));
  document.addEventListener("visibilitychange", schedulePoll);
  if (selected) screen("detail");
  void loadList();
  void loadModels();
})();
