(() => {
  "use strict";

  const byId = (id) => document.getElementById(id);
  const list = byId("job-list");
  const detail = byId("detail");
  const search = byId("search");
  const status = byId("status");
  const refresh = byId("refresh");
  const notice = byId("notice");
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

  let jobs = [];
  let current = null;
  let selected = params.get("id");
  let hasRunning = false;
  let showTools = false;
  let listVersion = 0;
  let detailVersion = 0;
  let pollInFlight = false;
  let pollTimer;
  let searchTimer;

  function screen(value) {
    document.body.dataset.screen = value;
    byId("show-list").setAttribute("aria-pressed", String(value === "list"));
    byId("show-detail").setAttribute("aria-pressed", String(value === "detail"));
  }

  function setNotice(message = "") {
    notice.textContent = message;
    notice.hidden = !message;
  }

  async function request(route, query, silent) {
    const fetchImpl = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
    const suffix = query ? `?${new URLSearchParams(query)}` : "";
    const response = await fetchImpl(route + suffix, {
      headers: silent ? { "X-Sidecar-Background-Poll": "1" } : undefined,
    });
    const data = await response.json();
    if (data.error || response.ok === false) throw new Error(data.error || "读取失败");
    return data;
  }

  function renderList() {
    const html = jobs.map((job) => `
      <button class="job" type="button" data-job="${esc(job.job_id)}"${job.job_id === selected ? ' aria-current="true"' : ""}>
        <span class="job-heading"><strong>${esc(job.title)}</strong>${badge(job.status)}</span>
        <span class="job-meta">${esc(job.source)} · ${esc(job.cwd_name || job.mode)} · ${esc(time(job.started_at))}</span>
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
    const content = eventContent(event);
    if (event.type === "agent_message") {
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
      ${disclosure(`event-${event.id ?? index}`, [label, tool, exit, headline].filter(Boolean).join(" · "), content)}
    </div>`;
  }

  function reportBubble(data) {
    const report = data.report;
    if (!report) {
      const activity = [
        ["progress", "进度记录", data.progress_md],
        ["stderr", "错误日志末尾", data.stderr_tail],
        ["report-raw", "原始报告", data.report_raw],
      ].filter(([, , value]) => value).map(([key, label, value]) => disclosure(key, label, pre(value)));
      return `<article class="bubble codex report"><header><h3>Codex 最终交付</h3></header>
        <p class="muted">${data.report_raw ? "结构化报告暂不可读。" : "暂无最终报告。"}</p>
        ${activity.join("")}</article>`;
    }
    const fields = [
      ["changed_files", "改动文件"], ["commands_run", "执行命令"],
      ["blockers", "阻塞项"], ["questions_for_user", "待确认问题"],
    ];
    const testResult = report.test_passed === true ? "已通过" : report.test_passed === false ? "未通过或未运行" : "未报告";
    return `<article class="bubble codex report">
      <header><h3>Codex 最终交付</h3>${badge(report.status)}</header>
      ${pre(report.summary)}
      <p class="test-result">验收测试 · ${testResult}</p>
      <dl>${fields.map(([key, label]) => {
        const items = Array.isArray(report[key]) ? report[key] : [];
        return `<div><dt>${label}</dt><dd>${items.length
          ? `<ul>${items.map((item) => `<li>${esc(format(item))}</li>`).join("")}</ul>` : "—"}</dd></div>`;
      }).join("")}</dl>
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
    const token = summary.token_usage;
    const roundBar = summary.session_id ? `
      <nav class="rounds" aria-label="会话轮次">
        ${rounds.map((round, i) => `<button type="button" data-round="${esc(round.job_id)}"
          aria-pressed="${round.job_id === summary.job_id}" title="${esc(round.title)}">第 ${i + 1} 轮 · ${esc(round.mode)}</button>`).join("")}
      </nav>` : "";
    detail.innerHTML = `
      <header class="session">
        <div class="session-title"><h2>${esc(summary.title)}</h2>${badge(summary.status)}</div>
        <div class="meta"><span>${esc(summary.source)} · ${esc(summary.mode)}</span><span>${esc(time(summary.started_at))}</span>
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
          ${events.map((event, index) => showTools || event.type === "agent_message" || event.type === "error"
            ? eventRow(event, index) : "").filter(Boolean).join("") || '<p class="empty">暂无对话。启用工具与命令可查看执行记录。</p>'}
        </div>
        ${reportBubble(current)}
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
  refresh.addEventListener("click", () => void loadList());
  byId("show-list").addEventListener("click", () => screen("list"));
  byId("show-detail").addEventListener("click", () => screen("detail"));
  document.addEventListener("visibilitychange", schedulePoll);
  if (selected) screen("detail");
  void loadList();
})();
