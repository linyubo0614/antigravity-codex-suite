(() => {
  const COUNTDOWN_TICK_MS = 30_000;
  const AUTO_REFRESH_MS = 60_000;
  const RING_RADIUS = 13;
  const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

  const state = {
    loading: false,
    data: null,
    lastFetchAtMs: 0,
    noticeTimer: null,
    activeTab: "quota",
    roiDays: "7",
    roiAvailable: false,
    roiData: null,
  };

  const $ = (id) => document.getElementById(id);
  const esc = (s) =>
    String(s ?? "").replace(/[&<>"']/g, (c) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    })[c]);

  // ---------------------------------------------------------------------------
  // Host Theme Synchronization (Antigravity preload + postMessage `theme-change`)
  // ---------------------------------------------------------------------------
  const HOST_THEME_VAR_KEYS = [
    "--background",
    "--foreground",
    "--card",
    "--card-border",
    "--border",
    "--muted",
    "--muted-foreground",
    "--secondary",
    "--primary",
    "--editor-font-family",
  ];

  let isApplyingTheme = false;

  function parseSimpleLuminance(rawColor) {
    const s = String(rawColor || "").trim();
    if (!s || s === "transparent" || s.includes("var(")) return null;

    if (/^#[0-9a-fA-F]{3,8}$/.test(s)) {
      let r;
      let g;
      let b;
      if (s.length === 4 || s.length === 5) {
        r = parseInt(s[1] + s[1], 16) / 255;
        g = parseInt(s[2] + s[2], 16) / 255;
        b = parseInt(s[3] + s[3], 16) / 255;
      } else if (s.length === 7 || s.length === 9) {
        r = parseInt(s.slice(1, 3), 16) / 255;
        g = parseInt(s.slice(3, 5), 16) / 255;
        b = parseInt(s.slice(5, 7), 16) / 255;
      } else {
        return null;
      }
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    }

    const mRgb = /^rgba?\(\s*([\d.]+%?)\s*[,\s]\s*([\d.]+%?)\s*[,\s]\s*([\d.]+%?)/i.exec(s);
    if (mRgb) {
      const to01 = (v) => Math.max(0, Math.min(1, v.endsWith("%") ? parseFloat(v) / 100 : Number(v) / 255));
      return 0.2126 * to01(mRgb[1]) + 0.7152 * to01(mRgb[2]) + 0.722 * 0.1 * to01(mRgb[3]);
    }
    return null;
  }

  function probeBackgroundLuminance() {
    const probe = document.createElement("span");
    probe.style.cssText =
      "position:absolute;visibility:hidden;pointer-events:none;color:var(--background)";
    document.documentElement.appendChild(probe);
    let computed = "";
    try {
      computed = getComputedStyle(probe)?.color || "";
    } finally {
      probe.remove();
    }
    const mRgb = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/i.exec(computed);
    if (mRgb) {
      return (0.2126 * Number(mRgb[1]) + 0.7152 * Number(mRgb[2]) + 0.0722 * Number(mRgb[3])) / 255;
    }
    return parseSimpleLuminance(computed);
  }

  function applyThemeMode(mode) {
    if (mode !== "dark" && mode !== "light") return;
    isApplyingTheme = true;
    try {
      const root = document.documentElement;
      if (root.dataset.theme !== mode) root.dataset.theme = mode;
      if (root.style.colorScheme !== mode) root.style.colorScheme = mode;
      // Clear preload inline fallback so CSS tokens stay authoritative
      if (document.body?.style) {
        document.body.style.removeProperty("background");
        document.body.style.removeProperty("background-color");
        document.body.style.removeProperty("color");
      }
    } finally {
      isApplyingTheme = false;
    }
  }

  function syncHostTheme(explicitMode = null) {
    if (isApplyingTheme) return;
    if (explicitMode === "dark" || explicitMode === "light") {
      applyThemeMode(explicitMode);
      return;
    }
    const rootCs = getComputedStyle(document.documentElement);
    const rawBg = (rootCs.getPropertyValue("--background") || "").trim();
    if (rawBg) {
      const lum = probeBackgroundLuminance() ?? parseSimpleLuminance(rawBg);
      if (lum !== null) {
        applyThemeMode(lum < 0.5 ? "dark" : "light");
        return;
      }
    }
    const cls = `${document.documentElement.className || ""} ${document.body?.className || ""}`;
    if (/\b(dark|theme-dark|dark-theme)\b/i.test(cls)) {
      applyThemeMode("dark");
      return;
    }
    if (/\b(light|theme-light|light-theme)\b/i.test(cls)) {
      applyThemeMode("light");
      return;
    }
    const sysDark = Boolean(window.matchMedia?.("(prefers-color-scheme: dark)")?.matches);
    applyThemeMode(sysDark ? "dark" : "light");
  }

  function initThemeSync() {
    window.addEventListener("message", (event) => {
      if (window.parent && window.parent !== window && event?.source && event.source !== window.parent) {
        return;
      }
      const msg = event?.data;
      if (!msg || typeof msg !== "object") return;
      const body = msg.payload && typeof msg.payload === "object" ? msg.payload : msg;
      const isThemeMsg =
        msg.type === "theme-change" ||
        msg.type === "ag-sidecar-theme" ||
        ("cssVariables" in body && ("themeType" in body || "theme" in body));
      if (!isThemeMsg) return;

      const rawVars = body.cssVariables && typeof body.cssVariables === "object" ? body.cssVariables : null;
      if (rawVars) {
        isApplyingTheme = true;
        try {
          const entries = Object.entries(rawVars).filter(([k, v]) => {
            if (!k.startsWith("--") || v == null) return false;
            const s = String(v).trim();
            return s !== "" && !/url\s*\(|expression\s*\(|;/i.test(s);
          });
          if (entries.length === 0) {
            for (const k of HOST_THEME_VAR_KEYS) document.documentElement.style.removeProperty(k);
          } else {
            for (const [k, v] of entries) {
              document.documentElement.style.setProperty(k, String(v).trim());
            }
          }
        } finally {
          isApplyingTheme = false;
        }
      }

      const modeHint = String(body.themeType || body.mode || msg.themeType || "").toLowerCase();
      const explicit = modeHint.includes("dark")
        ? "dark"
        : modeHint.includes("light")
          ? "light"
          : null;
      syncHostTheme(explicit);
    });

    const mo = new MutationObserver(() => syncHostTheme());
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["style", "class"] });

    try {
      window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => syncHostTheme());
    } catch {}

    syncHostTheme();
    setTimeout(() => syncHostTheme(), 120);
  }

  // ---------------------------------------------------------------------------
  // Formatting & Visual Helpers
  // ---------------------------------------------------------------------------
  function getQuotaLevel(remainingPercent) {
    if (remainingPercent === null || remainingPercent === undefined || !Number.isFinite(Number(remainingPercent))) {
      return "na";
    }
    const pct = Number(remainingPercent);
    if (pct > 40) return "good";
    if (pct >= 15) return "warn";
    return "crit";
  }

  function formatPercentDisplay(remainingPercent) {
    if (remainingPercent === null || remainingPercent === undefined || !Number.isFinite(Number(remainingPercent))) {
      return "--";
    }
    const n = Math.max(0, Math.min(100, Number(remainingPercent)));
    return `${Math.round(n)}%`;
  }

  function formatResetCountdown(resetsAtSec, remainingPercent, nowMs = Date.now()) {
    if (!resetsAtSec || !Number.isFinite(Number(resetsAtSec))) {
      if (remainingPercent !== null && remainingPercent !== undefined && Number(remainingPercent) >= 99.5) {
        return "满额 · 尚未开始计时";
      }
      return "暂未提供重置时间";
    }

    const diffSec = Math.floor(Number(resetsAtSec) - nowMs / 1000);
    if (diffSec <= 0) return "即将重置";

    const days = Math.floor(diffSec / 86400);
    const hours = Math.floor((diffSec % 86400) / 3600);
    const mins = Math.floor((diffSec % 3600) / 60);

    if (days > 0) {
      return hours > 0 ? `${days} 天 ${hours} 小时后重置` : `${days} 天后重置`;
    }
    if (hours > 0) {
      return mins > 0 ? `${hours} 小时 ${mins} 分钟后重置` : `${hours} 小时后重置`;
    }
    if (mins > 0) {
      return `${mins} 分钟后重置`;
    }
    return "不足 1 分钟后重置";
  }

  function formatClock(ms) {
    if (!ms) return "--:--:--";
    const d = new Date(ms);
    const pad = (n) => String(n).padStart(2, "0");
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function formatSnapshotTime(ms) {
    if (!ms) return "";
    const d = new Date(ms);
    const pad = (n) => String(n).padStart(2, "0");
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function formatCompactTokens(n) {
    const num = Number(n) || 0;
    if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
    if (num >= 1_000) return `${(num / 1_000).toFixed(1)}K`;
    return String(Math.round(num));
  }

  function formatDurationShort(sec) {
    const total = Math.max(0, Math.round(Number(sec) || 0));
    if (total < 60) return `${total}s`;
    const mins = Math.floor(total / 60);
    const rem = total % 60;
    if (mins < 60) return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
    const hours = Math.floor(mins / 60);
    return `${hours}h ${mins % 60}m`;
  }

  function setActiveTab(tab) {
    state.activeTab = tab === "roi" && state.roiAvailable ? "roi" : "quota";
    const quotaEl = $("tab-quota");
    const roiEl = $("tab-roi");
    if (quotaEl) quotaEl.classList.toggle("hidden", state.activeTab !== "quota");
    if (roiEl) roiEl.classList.toggle("hidden", state.activeTab !== "roi");
    for (const btn of document.querySelectorAll(".view-tab")) {
      const active = btn.getAttribute("data-tab") === state.activeTab;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-selected", String(active));
    }
    if (state.activeTab === "roi" && !state.roiData) {
      void loadRoi(state.roiDays);
    }
  }

  function renderRoiDashboard(data) {
    const body = $("roi-body");
    if (!body) return;
    if (!data || !data.available) {
      body.innerHTML = `<div class="roi-empty">所选周期内暂无 Codex 编排任务记录，可切换至「全部」查看历史统计。</div>`;
      return;
    }
    const totalTokens = (Number(data.total_input_tokens) || 0) + (Number(data.total_output_tokens) || 0);
    const passRate = data.first_pass_rate == null ? "--" : `${data.first_pass_rate}%`;
    const passLevel = data.first_pass_rate == null ? "na" : data.first_pass_rate >= 75 ? "good" : data.first_pass_rate >= 50 ? "warn" : "crit";

    const kpis = `
      <div class="roi-kpis">
        <article class="roi-kpi">
          <div class="roi-kpi-label">总派单数</div>
          <div class="roi-kpi-val mono">${esc(String(data.total_jobs))}</div>
          <div class="roi-kpi-sub">${esc(String(data.total_sessions))} 次会话 · 完成 ${esc(String(data.completed_jobs ?? 0))}</div>
        </article>
        <article class="roi-kpi">
          <div class="roi-kpi-label">一次验收通过率</div>
          <div class="roi-kpi-val mono" data-level="${esc(passLevel)}">${esc(passRate)}</div>
          <div class="roi-kpi-sub">单轮即完成且无返工占比</div>
        </article>
        <article class="roi-kpi">
          <div class="roi-kpi-label">平均返工轮次</div>
          <div class="roi-kpi-val mono">${esc(String(data.avg_rework_rounds ?? 0))}</div>
          <div class="roi-kpi-sub">单次均值 ${esc(formatDurationShort(data.avg_duration_seconds))}</div>
        </article>
        <article class="roi-kpi">
          <div class="roi-kpi-label">累计 Token</div>
          <div class="roi-kpi-val mono">${esc(formatCompactTokens(totalTokens))}</div>
          <div class="roi-kpi-sub mono">入 ${esc(formatCompactTokens(data.total_input_tokens))} / 出 ${esc(formatCompactTokens(data.total_output_tokens))}</div>
        </article>
      </div>
    `;

    const modelRows = (data.by_model || []).map((m) => `
      <tr>
        <td><strong class="mono">${esc(m.model)}</strong></td>
        <td class="mono">${esc(String(m.jobs))}</td>
        <td class="mono">${m.first_pass_rate == null ? "--" : `${esc(String(m.first_pass_rate))}%`}</td>
        <td class="mono">${esc(formatDurationShort(m.avg_duration_seconds))}</td>
        <td class="mono">${esc(formatCompactTokens((m.input_tokens || 0) + (m.output_tokens || 0)))}</td>
      </tr>
    `).join("");

    const maxProjJobs = Math.max(1, ...(data.by_project || []).map((p) => Number(p.jobs) || 0));
    const projItems = (data.by_project || []).map((p) => {
      const pct = Math.max(6, Math.round(((Number(p.jobs) || 0) / maxProjJobs) * 100));
      return `
        <div class="roi-bar-row">
          <div class="roi-bar-head">
            <span class="roi-bar-name" title="${esc(p.project)}">${esc(p.project)}</span>
            <span class="roi-bar-meta mono">${esc(String(p.jobs))} 次 · ${esc(formatCompactTokens(p.total_tokens))}</span>
          </div>
          <div class="roi-bar-track"><div class="roi-bar-fill" style="width:${pct}%"></div></div>
        </div>
      `;
    }).join("");

    const days = (data.recent_days || []).slice(-14);
    const maxDayJobs = Math.max(1, ...days.map((d) => Number(d.jobs) || 0));
    const sparkBars = days.length ? `
      <div class="roi-card roi-trend-card">
        <div class="roi-card-head"><h3>每日派单趋势</h3><span class="roi-card-sub mono">最近 ${esc(String(days.length))} 个活跃日</span></div>
        <div class="roi-spark">
          ${days.map((d) => {
            const h = Math.max(12, Math.round(((Number(d.jobs) || 0) / maxDayJobs) * 100));
            return `<div class="roi-spark-col" title="${esc(d.date)} · ${esc(String(d.jobs))} 次 · ${esc(formatCompactTokens(d.tokens))} tokens">
              <div class="roi-spark-bar" style="height:${h}%"></div>
              <span class="roi-spark-lbl mono">${esc(d.date.slice(5))}</span>
            </div>`;
          }).join("")}
        </div>
      </div>
    ` : "";

    body.innerHTML = `
      ${kpis}
      <div class="roi-grid">
        <section class="roi-card">
          <div class="roi-card-head"><h3>各模型效率对比</h3><span class="roi-card-sub">按任务数排序</span></div>
          <div class="roi-table-wrap">
            <table class="roi-table">
              <thead><tr><th>模型</th><th>派单</th><th>一次通过</th><th>均耗时</th><th>Token</th></tr></thead>
              <tbody>${modelRows || '<tr><td colspan="5" class="roi-empty-cell">暂无数据</td></tr>'}</tbody>
            </table>
          </div>
        </section>
        <section class="roi-card">
          <div class="roi-card-head"><h3>项目投入分布</h3><span class="roi-card-sub">Top 10</span></div>
          <div class="roi-bars">${projItems || '<div class="roi-empty-cell">暂无数据</div>'}</div>
        </section>
      </div>
      ${sparkBars}
    `;
  }

  function buildRoiSummaryText(data) {
    if (!data || !data.available) return "";
    const rangeLabel = data.days === "all" ? "全部历史" : `近 ${data.days} 天`;
    const totalTokens = (Number(data.total_input_tokens) || 0) + (Number(data.total_output_tokens) || 0);
    const topModels = (data.by_model || []).slice(0, 3)
      .map((m) => `- ${m.model}: ${m.jobs} 次（一次通过率 ${m.first_pass_rate}%，均耗时 ${formatDurationShort(m.avg_duration_seconds)}）`)
      .join("\n");
    return [
      `## AI 工程效率账单（${rangeLabel}）`,
      `- 总派单：${data.total_jobs} 次（${data.total_sessions} 个会话）`,
      `- 一次验收通过率：${data.first_pass_rate}% · 平均返工：${data.avg_rework_rounds} 轮`,
      `- 累计耗时：${formatDurationShort(data.total_duration_seconds)} · 累计 Token：${formatCompactTokens(totalTokens)}`,
      topModels ? `\n### 模型对比\n${topModels}` : "",
    ].filter(Boolean).join("\n");
  }

  async function loadRoi(days = state.roiDays, { probeAllFallback = false } = {}) {
    state.roiDays = days;
    for (const btn of document.querySelectorAll(".roi-range-btn")) {
      btn.classList.toggle("is-active", btn.getAttribute("data-days") === days);
    }
    try {
      const fetchImpl = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
      const resp = await fetchImpl(`/api/roi?days=${encodeURIComponent(days)}`, { cache: "no-store" });
      if (!resp.ok) return;
      let payload = await resp.json();
      if (probeAllFallback && !payload.available && days !== "all") {
        const allResp = await fetchImpl("/api/roi?days=all", { cache: "no-store" });
        if (allResp.ok) {
          const allPayload = await allResp.json();
          if (allPayload.available) {
            state.roiAvailable = true;
            state.roiDays = "all";
            payload = allPayload;
            for (const btn of document.querySelectorAll(".roi-range-btn")) {
              btn.classList.toggle("is-active", btn.getAttribute("data-days") === "all");
            }
          }
        }
      }
      if (payload.available) state.roiAvailable = true;
      const tabsEl = $("view-tabs");
      if (tabsEl) tabsEl.classList.toggle("hidden", !state.roiAvailable);
      state.roiData = payload;
      if (state.roiAvailable) renderRoiDashboard(payload);
    } catch {
      // Optional analytics stay silently hidden when unavailable.
    }
  }

  function buildRingSvg(remainingPercent, level) {
    const pct =
      level === "na" ? 0 : Math.max(0, Math.min(100, Number(remainingPercent)));
    const dashOffset = RING_CIRCUMFERENCE * (1 - pct / 100);
    return `
      <svg class="quota-ring" viewBox="0 0 34 34" aria-hidden="true">
        <circle class="quota-ring-track" cx="17" cy="17" r="${RING_RADIUS}" />
        <circle
          class="quota-ring-fill"
          data-level="${esc(level)}"
          cx="17"
          cy="17"
          r="${RING_RADIUS}"
          stroke-dasharray="${RING_CIRCUMFERENCE.toFixed(2)}"
          stroke-dashoffset="${dashOffset.toFixed(2)}"
          transform="rotate(-90 17 17)"
        />
      </svg>
    `;
  }

  function getErrorHint(card) {
    switch (card.errorCode) {
      case "cli_not_found":
        return "请确认本机已安装 Antigravity CLI（默认路径 %LOCALAPPDATA%\\agy\\bin\\agy.exe）。";
      case "cli_not_logged_in":
        return "请先在终端或 Antigravity 中完成登录，再点击重试。";
      case "cli_timeout":
        return "agy usage 响应超过 25 秒，请检查网络或稍后重试。";
      case "api_key_mode":
        return "API Key 按量计费不提供 5 小时 / 每周订阅窗口；切换 ChatGPT 订阅登录后即可展示。";
      case "not_logged_in":
        return "请在终端执行 codex login 登录 ChatGPT 订阅账号后重试。";
      case "codex_not_found":
        return "未检测到本机 codex.exe，且暂无可用的 ~/.codex/sessions 离线快照。";
      case "rpc_timeout":
        return "codex app-server 响应超时，请稍后重试或检查网络连通性。";
      default:
        return "该数据源异常不影响其他模型卡片的正常监控。";
    }
  }

  function renderQuotaRow(label, winData, nowMs) {
    const avail = Boolean(winData && winData.available);
    const pct = avail ? winData.remainingPercent : null;
    const level = getQuotaLevel(pct);
    const pctText = formatPercentDisplay(pct);
    const resetText = avail
      ? formatResetCountdown(winData.resetsAt, pct, nowMs)
      : "当前账号未返回此窗口";
    const resetTitle = winData?.resetTimeIso ? `重置时间：${new Date(winData.resetTimeIso).toLocaleString()}` : "";

    return `
      <div class="quota-row">
        <div class="quota-row-left">
          <div class="quota-row-label">${esc(label)}</div>
          <div
            class="quota-row-reset"
            data-resets-at="${winData?.resetsAt ? esc(String(winData.resetsAt)) : ""}"
            data-pct="${pct !== null ? esc(String(pct)) : ""}"
            data-avail="${avail ? "1" : "0"}"
            ${resetTitle ? `title="${esc(resetTitle)}"` : ""}
          >${esc(resetText)}</div>
        </div>
        <div class="quota-row-right">
          <div class="quota-pct-wrap">
            <span class="quota-pct-num mono" data-level="${esc(level)}">${esc(pctText)}</span>
            ${avail ? '<span class="quota-pct-unit">剩余</span>' : ""}
          </div>
          ${buildRingSvg(pct, level)}
        </div>
      </div>
    `;
  }

  function renderCard(card, nowMs) {
    const staleTag = card.stale
      ? `<span class="pill-tag is-stale" title="${esc(card.warning || "当前展示缓存或离线快照")}">离线快照</span>`
      : "";

    if (!card.ok) {
      const isCrit = card.errorCode !== "api_key_mode" && card.errorCode !== "not_logged_in";
      return `
        <article class="quota-card" data-card-id="${esc(card.id)}">
          <div class="card-header">
            <div class="card-title-group">
              <span class="model-dot" data-accent="${esc(card.accent)}"></span>
              <div class="card-title-text">
                <h2 class="card-title">${esc(card.title)}</h2>
                <p class="card-sub">${esc(card.subtitle)}</p>
              </div>
            </div>
            <div class="card-badges">
              <span class="pill-tag">${esc(card.badge)}</span>
            </div>
          </div>
          <div class="card-error ${isCrit ? "is-crit" : ""}">
            <div class="card-error-title">${esc(card.error || "暂无法获取额度")}</div>
            <div class="card-error-hint">${esc(getErrorHint(card))}</div>
            <button
              type="button"
              class="card-retry-btn"
              data-retry-source="${esc(card.sourceKey)}"
            >重试此数据源</button>
          </div>
        </article>
      `;
    }

    const footNote = card.stale
      ? `<div class="card-foot" title="${esc(card.warning || "")}">
           <span>${
             card.snapshotAtMs
               ? `离线快照 · ${esc(formatSnapshotTime(card.snapshotAtMs))}`
               : "展示上次缓存快照"
           }</span>
           <span>${esc(card.warning ? "实时通道暂不可用" : "")}</span>
         </div>`
      : "";

    return `
      <article class="quota-card" data-card-id="${esc(card.id)}">
        <div class="card-header">
          <div class="card-title-group">
            <span class="model-dot" data-accent="${esc(card.accent)}"></span>
            <div class="card-title-text">
              <h2 class="card-title">${esc(card.title)}</h2>
              <p class="card-sub">${esc(card.subtitle)}</p>
            </div>
          </div>
          <div class="card-badges">
            ${staleTag}
            <span class="pill-tag">${esc(card.badge)}</span>
          </div>
        </div>
        <div class="card-rows">
          ${renderQuotaRow("每周限额", card.weekly, nowMs)}
          ${renderQuotaRow("5 小时限额", card.fiveHour, nowMs)}
        </div>
        ${footNote}
      </article>
    `;
  }

  function renderSourceBadges(sources) {
    const container = $("source-badges");
    if (!container || !sources) return;

    const buildBadge = (label, src) => {
      let stateKey = "ok";
      let statusText = "正常";
      if (!src?.ok) {
        stateKey = "error";
        statusText = src?.error || "异常";
      } else if (src?.stale) {
        stateKey = "stale";
        statusText = src?.source === "codex-session-cache" ? "离线快照" : "缓存";
      } else if (src?.fromCache) {
        statusText = "缓存中";
      } else {
        statusText = "实时";
      }
      const tip = `${label}：${statusText}${src?.fetchedAtMs ? `（${formatClock(src.fetchedAtMs)}）` : ""}`;
      return `<span class="src-badge" data-state="${esc(stateKey)}" title="${esc(tip)}"><i class="src-dot"></i>${esc(label)}</span>`;
    };

    container.innerHTML =
      buildBadge("Antigravity", sources.agy) + buildBadge("Codex", sources.codex);
  }

  function renderBankedResets(bankedResets) {
    const bar = $("banked-bar");
    if (!bar) return;
    const total = Array.isArray(bankedResets)
      ? bankedResets.reduce((sum, item) => sum + (Number(item?.remainingCount) || 0), 0)
      : 0;
    if (total <= 0) {
      bar.classList.add("hidden");
      bar.innerHTML = "";
      return;
    }
    bar.classList.remove("hidden");
    bar.innerHTML = `<span>Antigravity 账户含 <strong>${esc(String(total))}</strong> 次额外重置券（Banked Resets）</span>`;
  }

  function showNotice(text, isWarn = false, durationMs = 4000) {
    const bar = $("notice-bar");
    if (!bar) return;
    if (state.noticeTimer) {
      clearTimeout(state.noticeTimer);
      state.noticeTimer = null;
    }
    if (!text) {
      bar.classList.add("hidden");
      bar.textContent = "";
      return;
    }
    bar.textContent = text;
    bar.classList.toggle("is-warn", Boolean(isWarn));
    bar.classList.remove("hidden");
    if (durationMs > 0) {
      state.noticeTimer = setTimeout(() => {
        bar.classList.add("hidden");
        state.noticeTimer = null;
      }, durationMs);
    }
  }

  function renderOverview(payload) {
    const nowMs = Date.now();
    const grid = $("quota-grid");
    const stamp = $("updated-stamp");
    if (stamp) {
      stamp.textContent = `更新于 ${formatClock(payload.fetchedAtMs || nowMs)}`;
    }
    renderSourceBadges(payload.sources);
    renderBankedResets(payload.bankedResets);

    if (grid && Array.isArray(payload.cards)) {
      grid.innerHTML = payload.cards.map((card) => renderCard(card, nowMs)).join("");
    }
  }

  // Local 30s countdown update without any network call
  function tickLocalCountdowns() {
    const nowMs = Date.now();
    const nodes = document.querySelectorAll(".quota-row-reset[data-avail='1']");
    for (const el of nodes) {
      const resetsAtRaw = el.getAttribute("data-resets-at");
      const pctRaw = el.getAttribute("data-pct");
      const resetsAt = resetsAtRaw ? Number(resetsAtRaw) : null;
      const pct = pctRaw !== "" && pctRaw !== null ? Number(pctRaw) : null;
      el.textContent = formatResetCountdown(resetsAt, pct, nowMs);
    }
  }

  function setLoading(isLoading) {
    state.loading = isLoading;
    const btn = $("refresh-btn");
    const lbl = $("refresh-label");
    if (btn) {
      btn.disabled = isLoading;
      btn.classList.toggle("loading", isLoading);
    }
    if (lbl) {
      lbl.textContent = isLoading ? "刷新中…" : "刷新";
    }
  }

  async function loadQuotas({ force = false, source = "all", silent = false } = {}) {
    if (state.loading) return;
    if (!silent) setLoading(true);

    try {
      const params = new URLSearchParams();
      if (force) params.set("force", "1");
      if (source && source !== "all") params.set("source", source);
      const qs = params.toString();
      const fetchImpl = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
      const headers = silent ? { "X-Sidecar-Background-Poll": "1" } : undefined;
      const resp = await fetchImpl(`/api/quotas${qs ? `?${qs}` : ""}`, {
        cache: "no-store",
        ...(headers ? { headers } : {}),
      });
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status}`);
      }
      const payload = await resp.json();
      state.data = payload;
      state.lastFetchAtMs = Date.now();
      renderOverview(payload);

      if (force && payload.throttled && payload.cooldownRemainingSec > 0) {
        showNotice(
          `刷新防抖冷却中，已展示最新缓存（${payload.cooldownRemainingSec} 秒后可再次强制刷新）`,
          false,
          3500
        );
      } else if (!silent) {
        showNotice("");
      }
    } catch (err) {
      if (!silent) {
        showNotice(`拉取额度失败：${err?.message || "未知错误"}`, true, 5000);
      }
      const stamp = $("updated-stamp");
      if (stamp && !state.data) {
        stamp.textContent = "加载失败";
      }
    } finally {
      if (!silent) setLoading(false);
    }
  }

  function bindEvents() {
    const refreshBtn = $("refresh-btn");
    if (refreshBtn) {
      refreshBtn.addEventListener("click", () => {
        loadQuotas({ force: true, source: "all", silent: false });
        if (state.roiAvailable || state.activeTab === "roi") {
          void loadRoi(state.roiDays);
        }
      });
    }

    const tabs = $("view-tabs");
    if (tabs) {
      tabs.addEventListener("click", (ev) => {
        const btn = ev.target?.closest?.("[data-tab]");
        if (!btn) return;
        setActiveTab(btn.getAttribute("data-tab"));
      });
    }

    const roiSection = $("tab-roi");
    if (roiSection) {
      roiSection.addEventListener("click", async (ev) => {
        const rangeBtn = ev.target?.closest?.("[data-days]");
        if (rangeBtn) {
          void loadRoi(rangeBtn.getAttribute("data-days") || "7");
          return;
        }
        if (ev.target?.closest?.("#roi-copy-btn")) {
          const summary = buildRoiSummaryText(state.roiData);
          if (!summary) return;
          try {
            await navigator.clipboard.writeText(summary);
            showNotice("效率账单摘要已复制到剪贴板。", false, 2800);
          } catch {
            showNotice("复制失败，请检查剪贴板权限。", true, 3000);
          }
        }
      });
    }

    const grid = $("quota-grid");
    if (grid) {
      grid.addEventListener("click", (ev) => {
        const btn = ev.target?.closest?.("[data-retry-source]");
        if (!btn) return;
        const src = btn.getAttribute("data-retry-source") || "all";
        loadQuotas({ force: true, source: src, silent: false });
      });
    }

    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        tickLocalCountdowns();
        if (Date.now() - state.lastFetchAtMs >= AUTO_REFRESH_MS) {
          loadQuotas({ force: false, source: "all", silent: true });
        }
      }
    });

    // Zero-request local countdown tick every 30s
    setInterval(() => {
      tickLocalCountdowns();
    }, COUNTDOWN_TICK_MS);

    // Silent background sync every 60s ONLY when panel is visible
    setInterval(() => {
      if (document.visibilityState === "visible") {
        loadQuotas({ force: false, source: "all", silent: true });
      }
    }, AUTO_REFRESH_MS);
  }

  initThemeSync();
  bindEvents();
  loadQuotas({ force: false, source: "all", silent: false });
  void loadRoi("7", { probeAllFallback: true });
})();
