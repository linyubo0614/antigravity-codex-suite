/**
 * Antigravity Native Sidecar UI Backend for Tri-Quota Monitor.
 *
 * - In Antigravity host runtime: mounts the pages, quota and ROI APIs via `sidecar_sdk`.
 * - In standalone mode (`--standalone` or no `ANTIGRAVITY_SIDECAR_WEB_PORT`): serves on `127.0.0.1`.
 * - Set `TRI_QUOTA_NO_LISTEN=1` when importing in offline unit tests.
 */

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AGY_CACHE_TTL_MS, AGY_FORCE_DEBOUNCE_MS, getAgyQuota } from "./agy_quota.mjs";
import {
  CODEX_CACHE_TTL_MS,
  CODEX_FORCE_DEBOUNCE_MS,
  disposeCodexQuotaClient,
  formatCodexPlanLabel,
  getCodexQuota,
} from "./codex_quota.mjs";
import { getRoiAnalytics } from "./roi_analytics.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOGO_PATH = path.resolve(__dirname, "..", "..", "assets", "logo.svg");

const STATIC_FILES = {
  "/styles.css": { file: "styles.css", type: "text/css; charset=utf-8" },
  "/app.js": { file: "app.js", type: "application/javascript; charset=utf-8" },
};

function readAsset(name) {
  return fs.readFileSync(path.join(__dirname, name), "utf8");
}

function readLogoSvg() {
  try {
    return fs.readFileSync(LOGO_PATH, "utf8");
  } catch {
    return "";
  }
}

function emptyWindow() {
  return {
    available: false,
    remainingPercent: null,
    remainingFraction: null,
    resetsAt: null,
    resetTimeIso: null,
  };
}

function normalizeAgyCard(id, title, subtitle, accent, agyRes, groupData) {
  const hasGroup = Boolean(groupData && groupData.available);
  if (agyRes?.ok && hasGroup) {
    return {
      id,
      title,
      subtitle,
      badge: "Antigravity",
      accent,
      sourceKey: "agy",
      ok: true,
      stale: Boolean(agyRes.stale),
      fromCache: Boolean(agyRes.fromCache),
      fetchedAtMs: agyRes.fetchedAtMs || 0,
      snapshotAtMs: null,
      warning: null,
      groupName: groupData.groupName || title,
      description: groupData.description || "",
      weekly: groupData.weekly || emptyWindow(),
      fiveHour: groupData.fiveHour || emptyWindow(),
      errorCode: null,
      error: null,
    };
  }

  // If latest refresh failed but we still have a previous valid snapshot in memory, keep showing it as stale
  if (!agyRes?.ok && hasGroup) {
    return {
      id,
      title,
      subtitle,
      badge: "Antigravity",
      accent,
      sourceKey: "agy",
      ok: true,
      stale: true,
      fromCache: true,
      fetchedAtMs: agyRes.fetchedAtMs || 0,
      snapshotAtMs: agyRes.fetchedAtMs || null,
      warning: agyRes.error || "最新刷新失败，展示上次缓存快照",
      groupName: groupData.groupName || title,
      description: groupData.description || "",
      weekly: groupData.weekly || emptyWindow(),
      fiveHour: groupData.fiveHour || emptyWindow(),
      errorCode: agyRes.errorCode || "cli_error",
      error: null,
    };
  }

  const missingGroupMsg = agyRes?.ok
    ? `agy usage 未返回「${title}」配额分组`
    : agyRes?.error || "Antigravity 额度查询失败";

  return {
    id,
    title,
    subtitle,
    badge: "Antigravity",
    accent,
    sourceKey: "agy",
    ok: false,
    stale: false,
    fromCache: Boolean(agyRes?.fromCache),
    fetchedAtMs: agyRes?.fetchedAtMs || 0,
    snapshotAtMs: null,
    warning: null,
    groupName: title,
    description: "",
    weekly: emptyWindow(),
    fiveHour: emptyWindow(),
    errorCode: agyRes?.ok ? "group_missing" : agyRes?.errorCode || "cli_error",
    error: missingGroupMsg,
  };
}

function normalizeCodexCard(codexRes) {
  const data = codexRes?.data || null;
  const planType = data?.planType || null;
  const badge = data?.planLabel || formatCodexPlanLabel(planType);
  const hasData = Boolean(data && data.available);

  if (codexRes?.ok && hasData) {
    return {
      id: "codex_gpt",
      title: "Codex / GPT 模型",
      subtitle: "ChatGPT 订阅",
      badge,
      accent: "codex",
      sourceKey: "codex",
      ok: true,
      stale: Boolean(codexRes.stale),
      fromCache: Boolean(codexRes.fromCache),
      fetchedAtMs: codexRes.fetchedAtMs || 0,
      snapshotAtMs: codexRes.snapshotAtMs || null,
      warning: codexRes.stale
        ? codexRes.fallbackReason || "实时通道暂不可用，当前展示本机离线会话快照"
        : null,
      planType,
      authMode: data.authMode || "chatgpt",
      limitId: data.limitId || "codex",
      weekly: data.weekly || emptyWindow(),
      fiveHour: data.fiveHour || emptyWindow(),
      errorCode: null,
      error: null,
    };
  }

  // Keep prior cached snapshot visible if latest call failed for a transient non-auth reason
  const isAuthTerminal =
    codexRes?.errorCode === "api_key_mode" || codexRes?.errorCode === "not_logged_in";
  if (!codexRes?.ok && hasData && !isAuthTerminal) {
    return {
      id: "codex_gpt",
      title: "Codex / GPT 模型",
      subtitle: "ChatGPT 订阅",
      badge,
      accent: "codex",
      sourceKey: "codex",
      ok: true,
      stale: true,
      fromCache: true,
      fetchedAtMs: codexRes.fetchedAtMs || 0,
      snapshotAtMs: codexRes.snapshotAtMs || codexRes.fetchedAtMs || null,
      warning: codexRes.error || "最新刷新失败，展示缓存快照",
      planType,
      authMode: data.authMode || "chatgpt",
      limitId: data.limitId || "codex",
      weekly: data.weekly || emptyWindow(),
      fiveHour: data.fiveHour || emptyWindow(),
      errorCode: codexRes.errorCode || "rpc_error",
      error: null,
    };
  }

  return {
    id: "codex_gpt",
    title: "Codex / GPT 模型",
    subtitle: "ChatGPT 订阅",
    badge: isAuthTerminal && codexRes?.errorCode === "api_key_mode" ? "API Key" : badge,
    accent: "codex",
    sourceKey: "codex",
    ok: false,
    stale: false,
    fromCache: Boolean(codexRes?.fromCache),
    fetchedAtMs: codexRes?.fetchedAtMs || 0,
    snapshotAtMs: codexRes?.snapshotAtMs || null,
    warning: null,
    planType,
    authMode: data?.authMode || null,
    limitId: data?.limitId || "codex",
    weekly: emptyWindow(),
    fiveHour: emptyWindow(),
    errorCode: codexRes?.errorCode || "rpc_error",
    error: codexRes?.error || "Codex 额度查询失败",
  };
}

export function buildQuotaOverview(agyRes, codexRes, nowMs = Date.now()) {
  const geminiCard = normalizeAgyCard(
    "gemini",
    "Gemini 模型",
    "Antigravity",
    "gemini",
    agyRes,
    agyRes?.data?.gemini
  );
  const claudeCard = normalizeAgyCard(
    "agy_claude_gpt",
    "Claude 与 GPT 模型",
    "Antigravity 内置",
    "claude",
    agyRes,
    agyRes?.data?.claudeGpt
  );
  const codexCard = normalizeCodexCard(codexRes);

  const throttled = Boolean(agyRes?.throttled || codexRes?.throttled);
  const cooldownRemainingSec = Math.max(
    Number(agyRes?.cooldownRemainingSec || 0),
    Number(codexRes?.cooldownRemainingSec || 0)
  );

  return {
    ok: true,
    fetchedAtMs: nowMs,
    cacheTtlSec: Math.round(Math.min(AGY_CACHE_TTL_MS, CODEX_CACHE_TTL_MS) / 1000),
    debounceSec: Math.round(Math.min(AGY_FORCE_DEBOUNCE_MS, CODEX_FORCE_DEBOUNCE_MS) / 1000),
    throttled,
    cooldownRemainingSec,
    bankedResets: Array.isArray(agyRes?.data?.bankedResets) ? agyRes.data.bankedResets : [],
    sources: {
      agy: {
        ok: Boolean(agyRes?.ok),
        fromCache: Boolean(agyRes?.fromCache),
        stale: Boolean(agyRes?.stale),
        throttled: Boolean(agyRes?.throttled),
        source: agyRes?.source || "agy-cli",
        fetchedAtMs: agyRes?.fetchedAtMs || 0,
        cooldownRemainingSec: Number(agyRes?.cooldownRemainingSec || 0),
        errorCode: agyRes?.errorCode || null,
        error: agyRes?.error || null,
      },
      codex: {
        ok: Boolean(codexRes?.ok),
        fromCache: Boolean(codexRes?.fromCache),
        stale: Boolean(codexRes?.stale),
        throttled: Boolean(codexRes?.throttled),
        source: codexRes?.source || "codex-app-server",
        fetchedAtMs: codexRes?.fetchedAtMs || 0,
        snapshotAtMs: codexRes?.snapshotAtMs || null,
        fallbackReason: codexRes?.fallbackReason || null,
        cooldownRemainingSec: Number(codexRes?.cooldownRemainingSec || 0),
        planType: codexRes?.data?.planType || null,
        authMode: codexRes?.data?.authMode || null,
        errorCode: codexRes?.errorCode || null,
        error: codexRes?.error || null,
      },
    },
    cards: [geminiCard, claudeCard, codexCard],
  };
}

async function writeQuotaSnapshot(result, env, now) {
  if (!result?.ok || !result.data?.available || result.error || result.errorCode) return;
  const { fiveHour, weekly } = result.data;
  const numberOrNull = (value) => Number.isFinite(value) ? value : null;
  try {
    const directory = env.CODEX_HOME?.trim() || path.join(os.homedir(), ".codex");
    const snapshot = {
      five_hour_remaining_percent: numberOrNull(fiveHour?.remainingPercent),
      weekly_remaining_percent: numberOrNull(weekly?.remainingPercent),
      five_hour_resets_at: numberOrNull(fiveHour?.resetsAt),
      weekly_resets_at: numberOrNull(weekly?.resetsAt),
      stale: Boolean(result.stale),
      updated_at: new Date(now).toISOString(),
    };
    await fs.promises.mkdir(directory, { recursive: true });
    const temp = path.join(directory, `.quota_snapshot.${randomUUID()}.tmp`);
    const handle = await fs.promises.open(temp, "wx", 0o600);
    try {
      try {
        await handle.writeFile(JSON.stringify(snapshot) + "\n", "utf8");
      } finally {
        await handle.close();
      }
      await fs.promises.rename(temp, path.join(directory, "quota_snapshot.json"));
    } finally {
      await fs.promises.unlink(temp).catch(() => {});
    }
  } catch {
    // Snapshot export is optional and must never interrupt quota reads.
  }
}

export async function handleQuotas(query = {}, deps = {}) {
  const q = query || {};
  const forceAll =
    q.force === true ||
    q.force === "1" ||
    q.force === "true" ||
    q.refresh === true ||
    q.refresh === "1" ||
    q.refresh === "true";
  const targetSource = String(q.source || "all").trim().toLowerCase();

  const forceAgy = forceAll && (targetSource === "all" || targetSource === "agy");
  const forceCodex = forceAll && (targetSource === "all" || targetSource === "codex");

  const fetchAgy = deps.getAgyQuota || getAgyQuota;
  const fetchCodex = deps.getCodexQuota || getCodexQuota;
  const nowFn = deps.now || (() => Date.now());

  // Query both official sources in parallel with strict per-source fault isolation
  const [agySettled, codexSettled] = await Promise.allSettled([
    fetchAgy({ force: forceAgy }),
    fetchCodex({ force: forceCodex }),
  ]);

  const agyRes =
    agySettled.status === "fulfilled"
      ? agySettled.value
      : {
          ok: false,
          hasData: false,
          source: "agy-cli",
          fetchedAtMs: 0,
          errorCode: "unexpected_error",
          error: agySettled.reason?.message || "Antigravity 额度查询异常",
        };

  const codexRes =
    codexSettled.status === "fulfilled"
      ? codexSettled.value
      : {
          ok: false,
          hasData: false,
          source: "codex-app-server",
          fetchedAtMs: 0,
          errorCode: "unexpected_error",
          error: codexSettled.reason?.message || "Codex 额度查询异常",
        };

  const now = nowFn();
  const snapshotEnv = deps.env ?? (fetchCodex === getCodexQuota ? process.env : null);
  if (snapshotEnv) await writeQuotaSnapshot(codexRes, snapshotEnv, now);
  return buildQuotaOverview(agyRes, codexRes, now);
}

export function handleHealth() {
  return {
    ok: true,
    plugin: "tri-quota-monitor",
    version: "1.0.0",
    nodeVersion: process.version,
    cacheTtlSec: Math.round(AGY_CACHE_TTL_MS / 1000),
    debounceSec: Math.round(AGY_FORCE_DEBOUNCE_MS / 1000),
  };
}

function registerCleanupHooks() {
  const cleanup = () => {
    try {
      disposeCodexQuotaClient();
    } catch {}
  };
  process.once("SIGINT", () => {
    cleanup();
    process.exit(0);
  });
  process.once("SIGTERM", () => {
    cleanup();
    process.exit(0);
  });
  process.once("exit", cleanup);
}

function isMainEntryModule() {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  const normalize = (p) => (process.platform === "win32" ? p.toLowerCase() : p);
  try {
    const selfPath = fs.realpathSync(fileURLToPath(import.meta.url));
    const entryPath = fs.realpathSync(path.resolve(argv1));
    return normalize(selfPath) === normalize(entryPath);
  } catch {
    const selfPath = path.resolve(fileURLToPath(import.meta.url));
    const entryPath = path.resolve(argv1);
    return normalize(selfPath) === normalize(entryPath);
  }
}

const isStandalone =
  process.argv.includes("--standalone") || !process.env.ANTIGRAVITY_SIDECAR_WEB_PORT;
const isNoListen = process.env.TRI_QUOTA_NO_LISTEN === "1" || !isMainEntryModule();

if (!isNoListen) {
  registerCleanupHooks();
}

function watchBackend() {
  // Auto-retire when backend ESM files change on disk; Antigravity host (`restart_policy: "always"`) respawns fresh code.
  const watchedFiles = ["main.mjs", "agy_quota.mjs", "codex_quota.mjs", "roi_analytics.mjs"].map((f) =>
    path.join(__dirname, f)
  );
  const readCodeSig = () =>
    watchedFiles
      .map((p) => {
        try {
          const st = fs.statSync(p);
          return `${Math.floor(st.mtimeMs)}:${st.size}`;
        } catch {
          return "missing";
        }
      })
      .join("|");
  const bootCodeSig = readCodeSig();
  const watchTimer = setInterval(() => {
    const curSig = readCodeSig();
    if (curSig !== bootCodeSig && !curSig.includes("missing")) {
      const settled = watchedFiles.every((p) => {
        try {
          return Date.now() - fs.statSync(p).mtimeMs >= 250;
        } catch {
          return false;
        }
      });
      if (settled) {
        disposeCodexQuotaClient();
        process.exit(0);
      }
    }
  }, 3000);
  if (typeof watchTimer.unref === "function") watchTimer.unref();
}

if (!isNoListen && !isStandalone) {
  watchBackend();
  const { SidecarApp, Response } = await import("sidecar_sdk");
  const app = new SidecarApp();

  app.page("/", () => readAsset("index.html"));
  app.page("/pane", () => readAsset("index.html"));
  app.page("/global", () => readAsset("index.html"));

  for (const [route, meta] of Object.entries(STATIC_FILES)) {
    app.api(route, () => new Response(readAsset(meta.file), { contentType: meta.type }), "GET");
  }
  app.api(
    "/logo.svg",
    () => new Response(readLogoSvg(), { contentType: "image/svg+xml; charset=utf-8" }),
    "GET"
  );

  app.api("/api/health", () => handleHealth(), "GET");
  app.api("/api/quotas", (data) => handleQuotas(data || {}), "GET");
  app.api("/api/roi", (data) => getRoiAnalytics(data || {}), "GET");

  await app.run();
} else if (!isNoListen) {
  const portArgIdx = process.argv.indexOf("--port");
  const port = portArgIdx >= 0 ? Number(process.argv[portArgIdx + 1]) || 0 : 0;

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");

    if (
      url.pathname === "/" ||
      url.pathname === "/pane" ||
      url.pathname === "/global" ||
      url.pathname === "/index.html"
    ) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(readAsset("index.html"));
      return;
    }

    if (url.pathname === "/preload.js") {
      res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
      res.end("/* standalone noop preload */");
      return;
    }

    if (url.pathname === "/logo.svg") {
      res.writeHead(200, { "Content-Type": "image/svg+xml; charset=utf-8" });
      res.end(readLogoSvg());
      return;
    }

    if (STATIC_FILES[url.pathname]) {
      const m = STATIC_FILES[url.pathname];
      res.writeHead(200, { "Content-Type": m.type });
      res.end(readAsset(m.file));
      return;
    }

    if (url.pathname === "/api/health") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(handleHealth()));
      return;
    }

    if (url.pathname === "/api/quotas" || url.pathname === "/api/roi") {
      const isRoi = url.pathname === "/api/roi";
      if (isRoi && req.method !== "GET") {
        res.writeHead(405, { Allow: "GET" });
        res.end();
        return;
      }
      const hostHdr = String(req.headers.host || "").toLowerCase();
      const hostOk = !hostHdr || /^(?:127\.0\.0\.1|localhost)(?::\d+)?$/.test(hostHdr);
      const originHdr = String(req.headers.origin || "").trim();
      const originOk =
        !originHdr || /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(originHdr);
      if (!hostOk || !originOk) {
        res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({
          ok: false,
          error: isRoi ? "Forbidden cross-origin ROI request" : "Forbidden cross-origin quota request",
        }));
        return;
      }

      const q = Object.fromEntries(url.searchParams.entries());
      const getPayload = isRoi ? getRoiAnalytics : handleQuotas;
      getPayload(q)
        .then((payload) => {
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(payload));
        })
        .catch((err) => {
          res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({
            ok: false,
            error: isRoi ? "ROI query failed" : err?.message || "Quota query failed",
          }));
        });
      return;
    }

    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not found");
  });

  server.listen(port, "127.0.0.1", () => {
    const addr = server.address();
    const url = `http://127.0.0.1:${addr.port}/global`;
    console.log(`[tri_quota standalone] listening on ${url}`);
    if (process.argv.includes("--open")) {
      try {
        const child =
          process.platform === "darwin"
            ? spawn("open", [url], { stdio: "ignore", detached: true })
            : process.platform === "win32"
              ? spawn("cmd.exe", ["/d", "/s", "/c", "start", "", url], {
                  stdio: "ignore",
                  detached: true,
                  windowsHide: true,
                })
              : spawn("xdg-open", [url], { stdio: "ignore", detached: true });
        if (typeof child.unref === "function") child.unref();
      } catch {}
    }
  });
}
