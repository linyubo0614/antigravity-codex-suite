/**
 * Antigravity official CLI (`agy usage --json`) quota reader.
 *
 * Extracts:
 *   - Column 1: Gemini models (weekly + 5-hour quota)
 *   - Column 2: Claude & GPT models (Antigravity built-in, weekly + 5-hour quota)
 *
 * Compliance & Reliability:
 *   - Uses only the official `agy` binary via `execFile` (no shell interpolation).
 *   - Zero token usage, zero credential file access.
 *   - Server-side 45s TTL in-memory cache + 10s manual refresh debounce + in-flight deduplication.
 */

import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const AGY_CACHE_TTL_MS = 45_000;
export const AGY_FORCE_DEBOUNCE_MS = 10_000;
export const AGY_FAIL_DEBOUNCE_MS = 3_000;
export const AGY_EXEC_TIMEOUT_MS = 25_000;

function clamp(num, min, max) {
  return Math.max(min, Math.min(max, num));
}

function roundPercent(value) {
  const clamped = clamp(value, 0, 100);
  const rounded = Math.round(clamped * 10) / 10;
  return Number.isInteger(rounded) ? rounded : rounded;
}

function isExecutableFile(p) {
  try {
    const st = fs.statSync(p);
    if (!st.isFile()) return false;
    if (process.platform === "win32") {
      if (!/\.(exe|cmd|bat)$/i.test(p)) return false;
      if (/\.(cmd|bat)$/i.test(p) && /[%"]/.test(p)) return false;
      return true;
    }
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveAgyBinary(preferredPath = "") {
  const explicit = String(preferredPath || process.env.TRI_QUOTA_AGY_BIN || "").trim();
  if (explicit && isExecutableFile(explicit)) {
    return { cmd: explicit, bare: false };
  }

  const home = os.homedir();
  const candidates = [];

  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    const appData = process.env.APPDATA || path.join(home, "AppData", "Roaming");
    candidates.push(
      path.join(localAppData, "agy", "bin", "agy.exe"),
      path.join(localAppData, "agy", "bin", "agy.cmd"),
      path.join(localAppData, "Programs", "Antigravity", "bin", "agy.exe"),
      path.join(localAppData, "Programs", "Antigravity", "resources", "bin", "agy.exe"),
      path.join(home, ".local", "bin", "agy.exe"),
      path.join(appData, "npm", "agy.cmd")
    );
  } else {
    candidates.push(
      path.join(home, ".local", "bin", "agy"),
      "/opt/homebrew/bin/agy",
      "/usr/local/bin/agy",
      "/usr/bin/agy",
      path.join(home, ".npm-global", "bin", "agy"),
      path.join(home, ".bun", "bin", "agy")
    );
  }

  const pathEnv = String(process.env.PATH || process.env.Path || "");
  const sep = process.platform === "win32" ? ";" : ":";
  const names = process.platform === "win32" ? ["agy.exe", "agy.cmd", "agy.bat"] : ["agy"];
  for (const dir of pathEnv.split(sep)) {
    const d = dir.trim().replace(/^"+|"+$/g, "");
    if (!d) continue;
    for (const n of names) {
      candidates.push(path.join(d, n));
    }
  }

  for (const cand of candidates) {
    if (isExecutableFile(cand)) {
      return { cmd: cand, bare: false };
    }
  }

  return { cmd: process.platform === "win32" ? "agy.exe" : "agy", bare: true };
}

export function parseResetEpochSec(raw) {
  if (raw === null || raw === undefined || raw === "") return null;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) return null;
    const sec = raw > 1e12 ? Math.floor(raw / 1000) : Math.floor(raw);
    return sec <= 86400 ? null : sec;
  }
  const s = String(raw).trim();
  if (!s) return null;
  if (/^\d+(?:\.\d+)?$/.test(s)) {
    const num = Number(s);
    if (!Number.isFinite(num)) return null;
    const sec = num > 1e12 ? Math.floor(num / 1000) : Math.floor(num);
    return sec <= 86400 ? null : sec;
  }
  const ms = Date.parse(s);
  if (!Number.isFinite(ms)) return null;
  const sec = Math.floor(ms / 1000);
  // Antigravity emits 1970-01-01T00:00:00Z when a full bucket has not started its timer yet.
  if (sec <= 86400) return null;
  return sec;
}

function classifyPoolKey(groupName = "", description = "", buckets = []) {
  const bucketIds = Array.isArray(buckets)
    ? buckets.map((b) => `${b?.id || b?.bucketId || ""} ${b?.name || b?.displayName || ""}`).join(" ")
    : "";
  const combined = `${groupName} ${description} ${bucketIds}`.toLowerCase();
  if (combined.includes("claude") || combined.includes("3p-") || combined.includes("gpt")) return "Claude";
  if (combined.includes("argon") && !combined.includes("gemini")) return "Argon";
  if (combined.includes("gemini") || combined.includes("orchestrator")) return "Gemini";
  return String(groupName || "Other").trim() || "Other";
}

function normalizeWindow(rawWindow, rawId, rawName, rawDesc) {
  const s = `${rawWindow || ""} ${rawId || ""} ${rawName || ""} ${rawDesc || ""}`.toLowerCase();
  if (
    s.includes("5h") ||
    s.includes("5-hour") ||
    s.includes("5 hour") ||
    s.includes("five hour") ||
    s.includes("5小时") ||
    s.includes("5 小时")
  ) {
    return "5h";
  }
  if (s.includes("week") || s.includes("7d") || s.includes("每周")) {
    return "weekly";
  }
  return String(rawWindow || "other").trim().toLowerCase() || "other";
}

function tryParseJsonFromOutput(trimmed) {
  try {
    return JSON.parse(trimmed);
  } catch {}
  const lastBrace = trimmed.lastIndexOf("}");
  if (lastBrace < 0) return null;
  for (let idx = trimmed.indexOf("{"); idx >= 0 && idx < lastBrace; idx = trimmed.indexOf("{", idx + 1)) {
    try {
      return JSON.parse(trimmed.slice(idx, lastBrace + 1));
    } catch {}
  }
  return null;
}

function extractBucketRemaining(b) {
  const remFracRaw =
    b?.remaining_fraction !== undefined
      ? b.remaining_fraction
      : b?.remainingFraction !== undefined
        ? b.remainingFraction
        : null;
  if (remFracRaw !== null && remFracRaw !== "") {
    const n = Number(remFracRaw);
    if (Number.isFinite(n)) {
      const fraction = clamp(n, 0, 1);
      return {
        remainingFraction: fraction,
        remainingPercent: roundPercent(fraction * 100),
      };
    }
  }

  const remPctRaw =
    b?.remaining_percent !== undefined
      ? b.remaining_percent
      : b?.remainingPercent !== undefined
        ? b.remainingPercent
        : null;
  if (remPctRaw !== null && remPctRaw !== "") {
    const n = Number(remPctRaw);
    if (Number.isFinite(n)) {
      const pct = roundPercent(n);
      return {
        remainingFraction: clamp(pct / 100, 0, 1),
        remainingPercent: pct,
      };
    }
  }

  const usedPctRaw =
    b?.used_percent !== undefined
      ? b.used_percent
      : b?.usedPercent !== undefined
        ? b.usedPercent
        : null;
  if (usedPctRaw !== null && usedPctRaw !== "") {
    const n = Number(usedPctRaw);
    if (Number.isFinite(n)) {
      const pct = roundPercent(100 - n);
      return {
        remainingFraction: clamp(pct / 100, 0, 1),
        remainingPercent: pct,
      };
    }
  }

  return { remainingFraction: null, remainingPercent: null };
}

export function parseAgyUsagePayload(stdoutText) {
  const trimmed = String(stdoutText || "").trim();
  if (!trimmed) {
    throw Object.assign(new Error("agy usage 返回空内容"), { code: "cli_empty" });
  }
  const parsed = tryParseJsonFromOutput(trimmed);
  if (!parsed || typeof parsed !== "object") {
    throw Object.assign(new Error("agy usage 返回无效 JSON"), { code: "cli_parse_error" });
  }

  if (parsed?.status && String(parsed.status).toUpperCase() !== "SUCCESS") {
    const msg = parsed?.error || parsed?.response || `agy usage 返回状态 ${parsed.status}`;
    throw Object.assign(new Error(String(msg)), { code: "cli_status_error" });
  }

  const data = parsed?.command?.data || parsed?.data || parsed;
  const rawGroups = Array.isArray(data?.groups) ? data.groups : [];
  const groups = rawGroups.map((g) => {
    const rawBuckets = Array.isArray(g?.buckets) ? g.buckets : [];
    const poolKey = classifyPoolKey(g?.name || g?.displayName, g?.description, rawBuckets);
    const buckets = rawBuckets.map((b) => {
      const { remainingFraction, remainingPercent } = extractBucketRemaining(b);
      const win = normalizeWindow(
        b?.window,
        b?.id || b?.bucketId,
        b?.name || b?.displayName,
        b?.description
      );
      const resetRaw = b?.reset_time ?? b?.resetTime ?? b?.resets_at ?? b?.resetsAt ?? null;
      const resetsAt = parseResetEpochSec(resetRaw);
      return {
        id: String(b?.id || b?.bucketId || ""),
        name: String(b?.name || b?.displayName || ""),
        description: String(b?.description || ""),
        window: win,
        windowSec: win === "5h" ? 5 * 3600 : win === "weekly" ? 7 * 86400 : 0,
        remainingFraction,
        remainingPercent,
        resetsAt,
        resetTimeIso: resetsAt ? new Date(resetsAt * 1000).toISOString() : null,
      };
    });
    return {
      name: String(g?.name || g?.displayName || poolKey),
      poolKey,
      description: String(g?.description || ""),
      buckets,
    };
  });

  const rawBanked = data?.banked_resets || data?.bankedResets || [];
  const bankedResets = Array.isArray(rawBanked)
    ? rawBanked.map((r) => ({
        resetId: String(r?.reset_id || r?.resetId || ""),
        remainingCount: Number(r?.remaining_count ?? r?.remainingCount ?? 1) || 0,
        expiresSec: parseResetEpochSec(
          r?.expires_at || r?.expiresAt || r?.expiration_time || r?.expirationTime
        ),
      }))
    : [];

  return {
    description: String(data?.description || ""),
    groups,
    bankedResets,
  };
}

function toWindowView(bucket) {
  if (!bucket || bucket.remainingPercent === null) {
    return {
      available: false,
      remainingPercent: null,
      remainingFraction: null,
      resetsAt: bucket?.resetsAt ?? null,
      resetTimeIso: bucket?.resetTimeIso ?? null,
      bucketId: bucket?.id || "",
      bucketName: bucket?.name || "",
    };
  }
  return {
    available: true,
    remainingPercent: bucket.remainingPercent,
    remainingFraction: bucket.remainingFraction,
    resetsAt: bucket.resetsAt,
    resetTimeIso: bucket.resetTimeIso,
    bucketId: bucket.id,
    bucketName: bucket.name,
  };
}

function pickGroupSummary(groups, targetPoolKey) {
  const matched = groups.filter((g) => g.poolKey === targetPoolKey);
  if (matched.length === 0) {
    return {
      available: false,
      groupName: "",
      description: "",
      weekly: toWindowView(null),
      fiveHour: toWindowView(null),
    };
  }
  const allBuckets = matched.flatMap((g) => g.buckets || []);
  const weeklyBucket = allBuckets.find((b) => b.window === "weekly") || null;
  const fiveHourBucket = allBuckets.find((b) => b.window === "5h") || null;
  const primaryGroup = matched[0];
  return {
    available: Boolean(weeklyBucket || fiveHourBucket),
    groupName: primaryGroup.name,
    description: primaryGroup.description,
    weekly: toWindowView(weeklyBucket),
    fiveHour: toWindowView(fiveHourBucket),
  };
}

export function extractAgyQuotaCards(parsedPayload) {
  const groups = Array.isArray(parsedPayload?.groups) ? parsedPayload.groups : [];
  return {
    description: parsedPayload?.description || "",
    gemini: pickGroupSummary(groups, "Gemini"),
    claudeGpt: pickGroupSummary(groups, "Claude"),
    bankedResets: Array.isArray(parsedPayload?.bankedResets) ? parsedPayload.bankedResets : [],
    groups,
  };
}

function defaultRunAgyCommand({ binaryPath = "", timeoutMs = AGY_EXEC_TIMEOUT_MS } = {}) {
  const bin = resolveAgyBinary(binaryPath);
  return new Promise((resolve, reject) => {
    const isWinBatch = process.platform === "win32" && /\.(cmd|bat)$/i.test(bin.cmd);
    const execCmd = isWinBatch ? process.env.ComSpec || "cmd.exe" : bin.cmd;
    const execArgs = isWinBatch
      ? ["/d", "/s", "/c", `""${bin.cmd}" usage --json"`]
      : ["usage", "--json"];

    const env = { ...process.env, NO_COLOR: "1" };
    if (process.platform === "darwin" || process.platform === "linux") {
      const home = os.homedir();
      const extraPaths = [
        path.join(home, ".local", "bin"),
        "/opt/homebrew/bin",
        "/usr/local/bin",
        path.join(home, ".npm-global", "bin"),
        path.join(home, ".bun", "bin"),
      ];
      const existing = String(env.PATH || "");
      const missing = extraPaths.filter((p) => !existing.split(":").includes(p));
      if (missing.length > 0) {
        env.PATH = [...missing, existing].filter(Boolean).join(":");
      }
    }

    let timedOut = false;
    const child = execFile(
      execCmd,
      execArgs,
      {
        maxBuffer: 1024 * 1024,
        windowsHide: true,
        ...(isWinBatch ? { windowsVerbatimArguments: true } : {}),
        env,
      },
      (err, stdout, stderr) => {
        clearTimeout(killTimer);
        if (err) {
          const stderrStr = String(stderr || "").trim();
          const stdoutStr = String(stdout || "").trim();
          let stdoutIsJson = false;
          if (stdoutStr.startsWith("{") && stdoutStr.endsWith("}")) {
            try {
              const p = JSON.parse(stdoutStr);
              if (p && typeof p === "object") stdoutIsJson = true;
            } catch {}
          }
          const outputLower = (stdoutIsJson ? stderrStr : `${stderrStr} ${stdoutStr}`).toLowerCase();
          const combinedLower = `${err.message || ""} ${outputLower}`.toLowerCase();

          if (err.code === "ENOENT") {
            return reject(Object.assign(new Error("未找到 agy CLI 可执行文件"), { code: "cli_not_found" }));
          }
          if (timedOut || err.killed || err.signal === "SIGTERM" || combinedLower.includes("timed out")) {
            const timeoutSec = Math.max(1, Math.round(timeoutMs / 1000));
            return reject(
              Object.assign(new Error(`agy usage 查询超时（${timeoutSec}s）`), { code: "cli_timeout" })
            );
          }
          if (
            outputLower.includes("unknown command") ||
            outputLower.includes("unknown subcommand") ||
            outputLower.includes("unrecognized subcommand") ||
            outputLower.includes("unrecognized option") ||
            outputLower.includes("unknown flag") ||
            outputLower.includes("unexpected argument") ||
            outputLower.includes("flag provided but not defined")
          ) {
            return reject(
              Object.assign(new Error("当前 agy CLI 版本不支持 `agy usage --json`"), {
                code: "cli_outdated",
              })
            );
          }
          if (
            /not logged in|please (?:log ?in|sign in)|unauthenticated|not signed in|authentication required/i.test(
              outputLower
            )
          ) {
            return reject(Object.assign(new Error("Antigravity CLI 尚未登录"), { code: "cli_not_logged_in" }));
          }
          const exitHint = typeof err?.code === "number" ? ` (exit=${err.code})` : "";
          return reject(
            Object.assign(new Error(`Antigravity CLI 执行失败${exitHint}`), { code: "cli_error" })
          );
        }

        resolve({
          stdout: String(stdout || ""),
          binaryPath: bin.cmd,
        });
      }
    );

    const killTimer = setTimeout(() => {
      timedOut = true;
      if (process.platform === "win32" && child?.pid) {
        try {
          const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
            windowsHide: true,
            stdio: "ignore",
          });
          killer.unref();
        } catch {}
      }
      try {
        child.kill("SIGTERM");
      } catch {}
      if (process.platform !== "win32") {
        const hardKillTimer = setTimeout(() => {
          try {
            if (child.exitCode === null && !child.killed) child.kill("SIGKILL");
          } catch {}
        }, 1500);
        if (typeof hardKillTimer.unref === "function") hardKillTimer.unref();
      }
    }, timeoutMs);
    if (typeof killTimer.unref === "function") killTimer.unref();
  });
}

export function createAgyQuotaClient({
  binaryPath = "",
  timeoutMs = AGY_EXEC_TIMEOUT_MS,
  cacheTtlMs = AGY_CACHE_TTL_MS,
  forceDebounceMs = AGY_FORCE_DEBOUNCE_MS,
  failDebounceMs = AGY_FAIL_DEBOUNCE_MS,
  now = () => Date.now(),
  runCommand = null,
} = {}) {
  let cachedData = null;
  let cachedAtMs = 0;
  let lastSuccessAtMs = 0;
  let lastFailAtMs = 0;
  let lastFailCode = null;
  let lastFailMessage = "";
  let inFlightPromise = null;

  function computeCooldownSec(currentMs) {
    if (lastSuccessAtMs <= 0) return 0;
    return Math.max(0, Math.ceil((forceDebounceMs - (currentMs - lastSuccessAtMs)) / 1000));
  }

  function getCachedStatus() {
    const currentMs = now();
    if (!cachedData) {
      return {
        ok: false,
        hasData: false,
        fromCache: true,
        stale: false,
        source: "agy-cli",
        fetchedAtMs: 0,
        cooldownRemainingSec: 0,
        errorCode: lastFailCode,
        error: lastFailMessage || null,
        data: null,
      };
    }
    return {
      ok: true,
      hasData: true,
      fromCache: true,
      stale: currentMs - cachedAtMs > cacheTtlMs,
      source: "agy-cli",
      fetchedAtMs: cachedAtMs,
      cooldownRemainingSec: computeCooldownSec(currentMs),
      errorCode: null,
      error: null,
      data: cachedData,
    };
  }

  async function getQuota({ force = false } = {}) {
    if (inFlightPromise) {
      return inFlightPromise;
    }

    const currentMs = now();

    // Serve in-memory cache within 45s TTL when not forcing refresh
    if (cachedData && !force && currentMs - cachedAtMs < cacheTtlMs) {
      return {
        ok: true,
        hasData: true,
        fromCache: true,
        stale: false,
        throttled: false,
        source: "agy-cli",
        fetchedAtMs: cachedAtMs,
        cooldownRemainingSec: computeCooldownSec(currentMs),
        errorCode: null,
        error: null,
        data: cachedData,
      };
    }

    // 10s debounce for manual force refresh after a successful fetch
    if (cachedData && lastSuccessAtMs > 0 && currentMs - lastSuccessAtMs < forceDebounceMs) {
      return {
        ok: true,
        hasData: true,
        fromCache: true,
        stale: false,
        throttled: true,
        source: "agy-cli",
        fetchedAtMs: cachedAtMs,
        cooldownRemainingSec: Math.max(1, computeCooldownSec(currentMs)),
        errorCode: null,
        error: null,
        data: cachedData,
      };
    }

    // Short cooldown after consecutive failures
    if (lastFailAtMs > 0 && currentMs - lastFailAtMs < failDebounceMs) {
      return {
        ok: false,
        hasData: Boolean(cachedData),
        fromCache: Boolean(cachedData),
        stale: Boolean(cachedData),
        throttled: true,
        source: "agy-cli",
        fetchedAtMs: cachedAtMs,
        cooldownRemainingSec: Math.max(1, Math.ceil((failDebounceMs - (currentMs - lastFailAtMs)) / 1000)),
        errorCode: lastFailCode || "cli_error",
        error: lastFailMessage || "agy usage 查询失败",
        data: cachedData,
      };
    }

    const runner = runCommand || defaultRunAgyCommand;
    inFlightPromise = (async () => {
      try {
        const res = await runner({ binaryPath, timeoutMs });
        const stdout = typeof res === "string" ? res : res?.stdout || "";
        const parsed = parseAgyUsagePayload(stdout);
        const extracted = extractAgyQuotaCards(parsed);
        const finishedAt = now();
        cachedData = {
          ...extracted,
          binaryPath: typeof res === "object" && res?.binaryPath ? res.binaryPath : binaryPath || "agy",
        };
        cachedAtMs = finishedAt;
        lastSuccessAtMs = finishedAt;
        lastFailAtMs = 0;
        lastFailCode = null;
        lastFailMessage = "";
        return {
          ok: true,
          hasData: true,
          fromCache: false,
          stale: false,
          throttled: false,
          source: "agy-cli",
          fetchedAtMs: cachedAtMs,
          cooldownRemainingSec: Math.ceil(forceDebounceMs / 1000),
          errorCode: null,
          error: null,
          data: cachedData,
        };
      } catch (err) {
        lastFailAtMs = now();
        lastFailCode = err?.code || "cli_error";
        lastFailMessage = err?.message || "agy usage 执行失败";
        return {
          ok: false,
          hasData: Boolean(cachedData),
          fromCache: Boolean(cachedData),
          stale: Boolean(cachedData),
          throttled: false,
          source: "agy-cli",
          fetchedAtMs: cachedAtMs,
          cooldownRemainingSec: Math.ceil(failDebounceMs / 1000),
          errorCode: lastFailCode,
          error: lastFailMessage,
          data: cachedData,
        };
      } finally {
        inFlightPromise = null;
      }
    })();

    return inFlightPromise;
  }

  function resetCache() {
    cachedData = null;
    cachedAtMs = 0;
    lastSuccessAtMs = 0;
    lastFailAtMs = 0;
    lastFailCode = null;
    lastFailMessage = "";
  }

  return {
    getQuota,
    getCachedStatus,
    resetCache,
  };
}

const defaultClient = createAgyQuotaClient();

export function getAgyQuota(opts) {
  return defaultClient.getQuota(opts);
}

export function getAgyCachedStatus() {
  return defaultClient.getCachedStatus();
}

export function resetAgyQuotaCache() {
  defaultClient.resetCache();
}
