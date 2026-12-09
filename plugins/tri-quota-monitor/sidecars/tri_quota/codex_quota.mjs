/**
 * OpenAI Codex official v2 JSON-RPC (`codex app-server --listen stdio://`) quota reader.
 *
 * Extracts:
 *   - Column 3: Codex / GPT models (local ChatGPT subscription weekly + 5-hour quota)
 *
 * Compliance & Reliability:
 *   - NEVER reads `~/.codex/auth.json` or any credential files.
 *   - Lazy-started singleton persistent subprocess (`windowsHide: true`), auto-reconnects on crash,
 *     cleans up child process on parent exit.
 *   - Strictly parses NDJSON on `stdout` ONLY; drains & ignores `stderr` (never parsed as RPC).
 *   - Handshake: `initialize` -> `initialized`, then serial `account/rateLimits/read` and `account/read`.
 *   - Graceful fallback: scans recent `~/.codex/sessions/*.jsonl` for latest non-null `token_count.rate_limits`
 *     marked as `stale: true` with snapshot timestamp.
 *   - Server-side 45s TTL in-memory cache + 10s manual refresh debounce + in-flight deduplication.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const CODEX_CACHE_TTL_MS = 45_000;
export const CODEX_FORCE_DEBOUNCE_MS = 10_000;
export const CODEX_FAIL_DEBOUNCE_MS = 3_000;
export const CODEX_RPC_TIMEOUT_MS = 12_000;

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
      return /\.(exe|cmd|bat)$/i.test(p);
    }
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveCodexBinary(preferredPath = "") {
  const explicit = String(preferredPath || process.env.TRI_QUOTA_CODEX_BIN || "").trim();
  if (explicit && isExecutableFile(explicit)) {
    return { cmd: explicit, bare: false };
  }

  const home = os.homedir();
  const candidates = [];

  if (process.platform === "win32") {
    const appData = process.env.APPDATA || path.join(home, "AppData", "Roaming");
    const localAppData = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    candidates.push(
      path.join(
        appData,
        "npm",
        "node_modules",
        "@openai",
        "codex",
        "node_modules",
        "@openai",
        "codex-win32-x64",
        "vendor",
        "x86_64-pc-windows-msvc",
        "bin",
        "codex.exe"
      ),
      path.join(
        appData,
        "npm",
        "node_modules",
        "@openai",
        "codex",
        "node_modules",
        "@openai",
        "codex-win32-arm64",
        "vendor",
        "aarch64-pc-windows-msvc",
        "bin",
        "codex.exe"
      ),
      path.join(localAppData, "Programs", "codex", "codex.exe"),
      path.join(appData, "npm", "codex.exe")
    );
  } else {
    candidates.push(
      "/opt/homebrew/bin/codex",
      "/usr/local/bin/codex",
      "/usr/bin/codex",
      path.join(home, ".local", "bin", "codex"),
      path.join(home, ".npm-global", "bin", "codex")
    );
  }

  const pathEnv = String(process.env.PATH || process.env.Path || "");
  const sep = process.platform === "win32" ? ";" : ":";
  // Prefer native .exe over .cmd so stdio NDJSON pipes stay direct without cmd wrapper interference.
  const names = process.platform === "win32" ? ["codex.exe", "codex.cmd"] : ["codex"];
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

  return { cmd: process.platform === "win32" ? "codex.exe" : "codex", bare: true };
}

export function parseEpochSec(raw) {
  if (raw === null || raw === undefined || raw === "") return null;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) return null;
    const sec = raw > 1e12 ? Math.floor(raw / 1000) : Math.floor(raw);
    return sec <= 86400 ? null : sec;
  }
  const s = String(raw).trim();
  if (!s) return null;
  if (/^\d+(?:\.\d+)?$/.test(s)) {
    const n = Number(s);
    if (!Number.isFinite(n)) return null;
    const sec = n > 1e12 ? Math.floor(n / 1000) : Math.floor(n);
    return sec <= 86400 ? null : sec;
  }
  const ms = Date.parse(s);
  if (!Number.isFinite(ms)) return null;
  const sec = Math.floor(ms / 1000);
  return sec <= 86400 ? null : sec;
}

export function formatCodexPlanLabel(planType) {
  const raw = String(planType || "").trim().toLowerCase();
  if (!raw) return "ChatGPT 订阅";
  const map = {
    plus: "Codex Plus",
    pro: "Codex Pro",
    team: "Codex Team",
    business: "Codex Business",
    enterprise: "Codex Enterprise",
    edu: "Codex Edu",
    go: "Codex Go",
    free: "Codex Free",
  };
  return map[raw] || `Codex ${raw.charAt(0).toUpperCase()}${raw.slice(1)}`;
}

function normalizeWindowEntry(rawWindow) {
  if (!rawWindow || typeof rawWindow !== "object") return null;

  const usedRaw =
    rawWindow.usedPercent !== undefined
      ? rawWindow.usedPercent
      : rawWindow.used_percent !== undefined
        ? rawWindow.used_percent
        : null;
  const remRaw =
    rawWindow.remainingPercent !== undefined
      ? rawWindow.remainingPercent
      : rawWindow.remaining_percent !== undefined
        ? rawWindow.remaining_percent
        : null;

  let remainingPercent = null;
  if (usedRaw !== null && usedRaw !== "") {
    const usedNum = Number(usedRaw);
    if (Number.isFinite(usedNum)) {
      remainingPercent = roundPercent(100 - usedNum);
    }
  } else if (remRaw !== null && remRaw !== "") {
    const remNum = Number(remRaw);
    if (Number.isFinite(remNum)) {
      remainingPercent = roundPercent(remNum);
    }
  }

  const minsRaw =
    rawWindow.windowDurationMins !== undefined
      ? rawWindow.windowDurationMins
      : rawWindow.window_duration_mins !== undefined
        ? rawWindow.window_duration_mins
        : rawWindow.windowMinutes !== undefined
          ? rawWindow.windowMinutes
          : rawWindow.window_minutes !== undefined
            ? rawWindow.window_minutes
            : null;
  const minsNum = minsRaw !== null && minsRaw !== "" ? Number(minsRaw) : NaN;
  const windowDurationMins = Number.isFinite(minsNum) && minsNum > 0 ? minsNum : null;

  const resetsAt = parseEpochSec(
    rawWindow.resetsAt ?? rawWindow.resets_at ?? rawWindow.resetAt ?? rawWindow.reset_at ?? null
  );

  if (remainingPercent === null && resetsAt === null && windowDurationMins === null) {
    return null;
  }

  return {
    available: remainingPercent !== null,
    remainingPercent,
    remainingFraction: remainingPercent !== null ? clamp(remainingPercent / 100, 0, 1) : null,
    usedPercent: remainingPercent !== null ? roundPercent(100 - remainingPercent) : null,
    windowDurationMins,
    resetsAt,
    resetTimeIso: resetsAt ? new Date(resetsAt * 1000).toISOString() : null,
  };
}

function emptyWindow() {
  return {
    available: false,
    remainingPercent: null,
    remainingFraction: null,
    usedPercent: null,
    windowDurationMins: null,
    resetsAt: null,
    resetTimeIso: null,
  };
}

function selectCodexBucket(rawPayload) {
  if (!rawPayload || typeof rawPayload !== "object") {
    return { limitId: null, bucket: null };
  }

  const byId = rawPayload.rateLimitsByLimitId || rawPayload.rate_limits_by_limit_id || null;
  if (byId && typeof byId === "object") {
    // Prefer exact "codex" key first, then case-insensitive "codex"
    if (byId.codex && typeof byId.codex === "object") {
      return { limitId: "codex", bucket: byId.codex };
    }
    for (const [k, v] of Object.entries(byId)) {
      if (k.toLowerCase() === "codex" && v && typeof v === "object") {
        return { limitId: k, bucket: v };
      }
    }
  }

  const direct = rawPayload.rateLimits || rawPayload.rate_limits || null;
  if (direct && typeof direct === "object") {
    return {
      limitId: String(direct.limitId || direct.limit_id || "codex"),
      bucket: direct,
    };
  }

  // Handle direct bucket objects (e.g. session JSONL `token_count.rate_limits`)
  if (rawPayload.primary || rawPayload.secondary || Array.isArray(rawPayload.windows)) {
    return {
      limitId: String(rawPayload.limitId || rawPayload.limit_id || "codex"),
      bucket: rawPayload,
    };
  }

  // Last resort: first non-null entry in rateLimitsByLimitId
  if (byId && typeof byId === "object") {
    for (const [k, v] of Object.entries(byId)) {
      if (v && typeof v === "object" && (v.primary || v.secondary)) {
        return { limitId: k, bucket: v };
      }
    }
  }

  return { limitId: null, bucket: null };
}

export function extractAccountInfo(accountResponse) {
  if (!accountResponse || typeof accountResponse !== "object") {
    return {
      authMode: null,
      planType: null,
      email: null,
      requiresOpenaiAuth: false,
    };
  }
  const acct = accountResponse.account && typeof accountResponse.account === "object"
    ? accountResponse.account
    : null;
  const rawMode =
    acct?.type ??
    acct?.authMode ??
    acct?.auth_mode ??
    accountResponse.authMode ??
    accountResponse.auth_mode ??
    null;
  const authMode = rawMode ? String(rawMode).trim() : null;
  const planType =
    acct?.planType ??
    acct?.plan_type ??
    accountResponse.planType ??
    accountResponse.plan_type ??
    null;
  const requiresOpenaiAuth = Boolean(
    accountResponse.requiresOpenaiAuth ?? accountResponse.requires_openai_auth ?? false
  );

  return {
    authMode,
    planType: planType ? String(planType).trim().toLowerCase() : null,
    requiresOpenaiAuth,
    hasAccount: acct !== null || Boolean(authMode),
  };
}

export function parseCodexRateLimits(rawPayload, accountInfo = null) {
  const { limitId, bucket } = selectCodexBucket(rawPayload);
  const planTypeRaw =
    bucket?.planType ??
    bucket?.plan_type ??
    rawPayload?.planType ??
    rawPayload?.plan_type ??
    accountInfo?.planType ??
    null;
  const planType = planTypeRaw ? String(planTypeRaw).trim().toLowerCase() : null;

  if (!bucket) {
    return {
      available: false,
      limitId,
      planType,
      planLabel: formatCodexPlanLabel(planType),
      weekly: emptyWindow(),
      fiveHour: emptyWindow(),
    };
  }

  const primary = normalizeWindowEntry(bucket.primary);
  const secondary = normalizeWindowEntry(bucket.secondary);
  const extraWindows = Array.isArray(bucket.windows)
    ? bucket.windows.map((w) => normalizeWindowEntry(w)).filter(Boolean)
    : [];

  let fiveHour = null;
  let weekly = null;

  const classifyByDuration = (entry) => {
    if (!entry || entry.windowDurationMins === null) return false;
    if (entry.windowDurationMins <= 360 && !fiveHour) {
      fiveHour = entry;
      return true;
    }
    if (entry.windowDurationMins >= 10000 && !weekly) {
      weekly = entry;
      return true;
    }
    return false;
  };

  const primaryUsed = classifyByDuration(primary);
  const secondaryUsed = classifyByDuration(secondary);
  for (const w of extraWindows) {
    classifyByDuration(w);
  }

  // Fallback when windowDurationMins is omitted: primary -> 5h, secondary -> weekly
  if (primary && !primaryUsed) {
    if (!fiveHour) fiveHour = primary;
    else if (!weekly) weekly = primary;
  }
  if (secondary && !secondaryUsed) {
    if (!weekly) weekly = secondary;
    else if (!fiveHour) fiveHour = secondary;
  }

  const weeklyView = weekly || emptyWindow();
  const fiveHourView = fiveHour || emptyWindow();

  return {
    available: Boolean(weeklyView.available || fiveHourView.available),
    limitId: limitId || "codex",
    planType,
    planLabel: formatCodexPlanLabel(planType),
    weekly: weeklyView,
    fiveHour: fiveHourView,
  };
}

function collectJsonlFiles(rootDir, maxDepth = 4) {
  const results = [];
  if (!rootDir || !fs.existsSync(rootDir)) return results;

  function walk(dir, depth) {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const fullPath = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(fullPath, depth + 1);
      } else if (ent.isFile() && ent.name.toLowerCase().endsWith(".jsonl")) {
        try {
          const st = fs.statSync(fullPath);
          if (st.size > 0) {
            results.push({ filePath: fullPath, mtimeMs: st.mtimeMs, size: st.size });
          }
        } catch {}
      }
    }
  }

  walk(rootDir, 0);
  results.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return results;
}

function readTailUtf8(filePath, fileSize, maxBytes) {
  if (fileSize <= maxBytes) {
    return fs.readFileSync(filePath, "utf8");
  }
  const fd = fs.openSync(filePath, "r");
  try {
    const start = Math.max(0, fileSize - maxBytes);
    const len = fileSize - start;
    const buf = Buffer.allocUnsafe(len);
    fs.readSync(fd, buf, 0, len, start);
    const text = buf.toString("utf8");
    // Drop the possibly truncated leading line
    const firstNewline = text.indexOf("\n");
    return firstNewline >= 0 ? text.slice(firstNewline + 1) : text;
  } finally {
    fs.closeSync(fd);
  }
}

function extractTokenCountRateLimitsFromLine(line) {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.startsWith("{")) return null;
  if (!trimmed.includes("token_count") || !trimmed.includes("rate_limit")) return null;
  let obj;
  try {
    obj = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== "object") return null;

  let payload = null;
  if (obj.type === "event_msg" && obj.payload?.type === "token_count") {
    payload = obj.payload;
  } else if (obj.type === "token_count") {
    payload = obj;
  } else if (obj.payload?.type === "token_count") {
    payload = obj.payload;
  }
  if (!payload) return null;

  const rateLimits = payload.rate_limits ?? payload.rateLimits ?? null;
  if (!rateLimits || typeof rateLimits !== "object") return null;

  const rawTs = obj.timestamp ?? payload.timestamp ?? null;
  let tsMs = null;
  if (typeof rawTs === "number" && Number.isFinite(rawTs)) {
    tsMs = rawTs > 1e12 ? rawTs : rawTs * 1000;
  } else if (typeof rawTs === "string" && rawTs.trim()) {
    const parsedMs = Date.parse(rawTs);
    if (Number.isFinite(parsedMs)) tsMs = parsedMs;
  }

  const limitId = String(rateLimits.limit_id || rateLimits.limitId || "").trim().toLowerCase();
  return {
    rateLimits,
    limitId,
    timestampMs: tsMs,
  };
}

export function defaultCodexSessionsDir(env = process.env) {
  const customHome = typeof env?.CODEX_HOME === "string" ? env.CODEX_HOME.trim() : "";
  if (customHome) {
    return path.join(path.resolve(customHome), "sessions");
  }
  return path.join(os.homedir(), ".codex", "sessions");
}

/**
 * Offline fallback: scans recent Codex session JSONL logs for the latest non-null
 * `token_count.rate_limits` snapshot without touching any credential files.
 */
export function scanCodexSessionsFallback(
  sessionsDir = defaultCodexSessionsDir(),
  { maxFiles = 25, maxBytesPerFile = 2 * 1024 * 1024 } = {}
) {
  const files = collectJsonlFiles(sessionsDir);
  if (files.length === 0) return null;

  let fallbackCandidate = null;

  for (const file of files.slice(0, maxFiles)) {
    let text = "";
    try {
      text = readTailUtf8(file.filePath, file.size, maxBytesPerFile);
    } catch {
      continue;
    }
    const lines = text.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const hit = extractTokenCountRateLimitsFromLine(lines[i]);
      if (!hit) continue;
      const parsed = parseCodexRateLimits(hit.rateLimits);
      if (!parsed.available) continue;

      const snapshot = {
        ...parsed,
        snapshotAtMs: hit.timestampMs || Math.floor(file.mtimeMs),
        sessionFile: path.basename(file.filePath),
      };

      // Prefer the primary "codex" limit_id (or unlabeled legacy snapshot) immediately
      if (!hit.limitId || hit.limitId === "codex") {
        return snapshot;
      }
      if (!fallbackCandidate) {
        fallbackCandidate = snapshot;
      }
    }
  }

  return fallbackCandidate;
}

function classifyCodexRpcError(err) {
  const msg = String(err?.message || "");
  const lower = msg.toLowerCase();
  if (err?.code === "ENOENT" || err?.code === "codex_not_found") {
    return { code: "codex_not_found", message: "未找到本机 codex.exe 可执行文件" };
  }
  if (err?.code === "rpc_timeout" || lower.includes("timed out")) {
    return { code: "rpc_timeout", message: "codex app-server 响应超时" };
  }
  if (/api[\s_-]?key/i.test(lower)) {
    return { code: "api_key_mode", message: "当前 Codex 为 API Key 模式，无 ChatGPT 订阅额度窗口" };
  }
  if (/not logged in|unauthenticated|auth required|sign in|login required/i.test(lower)) {
    return { code: "not_logged_in", message: "Codex 尚未登录 ChatGPT 账号，请先运行 codex login" };
  }
  return { code: err?.code || "rpc_error", message: msg || "codex app-server 查询失败" };
}

class CodexAppServerProcess {
  constructor({
    binaryPath = "",
    spawnArgs = ["app-server", "--listen", "stdio://"],
    rpcTimeoutMs = CODEX_RPC_TIMEOUT_MS,
  } = {}) {
    this.binaryPath = binaryPath;
    this.spawnArgs = spawnArgs;
    this.rpcTimeoutMs = rpcTimeoutMs;
    this.child = null;
    this.stdoutBuf = "";
    this.stderrTail = [];
    this.nextId = 1;
    this.pending = new Map();
    this.ready = false;
    this.initPromise = null;
    this.resolvedCmd = "";
    this.disposed = false;

    this._onParentExit = () => {
      this.killChild();
    };
    process.once("exit", this._onParentExit);
  }

  _rejectAllPending(err) {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this.pending.delete(id);
    }
  }

  _handleStdoutChunk(chunk) {
    this.stdoutBuf += chunk.toString("utf8");
    let newlineIdx = this.stdoutBuf.indexOf("\n");
    while (newlineIdx >= 0) {
      const line = this.stdoutBuf.slice(0, newlineIdx).replace(/\r$/, "").trim();
      this.stdoutBuf = this.stdoutBuf.slice(newlineIdx + 1);
      newlineIdx = this.stdoutBuf.indexOf("\n");
      if (!line) continue;

      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        // Ignore any non-JSON noise on stdout safely
        continue;
      }
      if (!msg || typeof msg !== "object") continue;

      if (msg.id !== undefined && msg.id !== null && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          const errMsg = msg.error?.message || JSON.stringify(msg.error);
          entry.reject(
            Object.assign(new Error(String(errMsg)), {
              code: "rpc_error",
              rpcCode: msg.error?.code,
              rpcData: msg.error?.data,
            })
          );
        } else {
          entry.resolve(msg.result);
        }
      }
    }
  }

  _spawn() {
    if (this.child && !this.child.killed && this.child.exitCode === null) {
      return this.child;
    }

    const resolved = this.binaryPath
      ? { cmd: this.binaryPath, bare: false }
      : resolveCodexBinary();
    this.resolvedCmd = resolved.cmd;
    this.stdoutBuf = "";
    this.stderrTail = [];
    this.ready = false;

    const isWinBatch = process.platform === "win32" && /\.(cmd|bat)$/i.test(resolved.cmd);
    const spawnCmd = isWinBatch ? process.env.ComSpec || "cmd.exe" : resolved.cmd;
    const spawnArgs = isWinBatch
      ? ["/d", "/s", "/c", resolved.cmd, ...this.spawnArgs]
      : this.spawnArgs;

    const child = spawn(spawnCmd, spawnArgs, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: { ...process.env, NO_COLOR: "1" },
    });

    this.child = child;

    child.stdout.on("data", (chunk) => this._handleStdoutChunk(chunk));
    // Strictly ignore stderr for JSON-RPC parsing, but drain it so the pipe never blocks.
    child.stderr.on("data", (chunk) => {
      const text = chunk.toString("utf8").trim();
      if (text) {
        this.stderrTail.push(text.slice(0, 300));
        if (this.stderrTail.length > 8) this.stderrTail.shift();
      }
    });

    child.stdin?.on("error", (err) => {
      if (this.child !== child) return;
      const wrapped = Object.assign(new Error(err?.message || "codex app-server stdin 管道错误"), {
        code: "stdin_error",
        recoverable: true,
      });
      this.killChild();
      this._rejectAllPending(wrapped);
    });

    child.on("error", (err) => {
      const wrapped =
        err?.code === "ENOENT"
          ? Object.assign(new Error("未找到本机 codex.exe 可执行文件"), { code: "codex_not_found" })
          : Object.assign(new Error(err?.message || "启动 codex app-server 失败"), { code: "spawn_error" });
      if (this.child === child) {
        this.child = null;
        this.ready = false;
        this.initPromise = null;
        this._rejectAllPending(wrapped);
      }
    });

    child.on("close", (code, signal) => {
      if (this.child === child) {
        this.child = null;
        this.ready = false;
        this.initPromise = null;
        const tail = this.stderrTail.length > 0 ? ` (${this.stderrTail[this.stderrTail.length - 1]})` : "";
        const err = Object.assign(
          new Error(`codex app-server 已退出 (code=${code ?? "null"}, signal=${signal ?? "none"})${tail}`),
          { code: "process_exited", recoverable: true }
        );
        this._rejectAllPending(err);
      }
    });

    return child;
  }

  _sendRaw(payloadObj) {
    if (!this.child || !this.child.stdin || this.child.stdin.destroyed) {
      throw Object.assign(new Error("codex app-server stdin 不可用"), {
        code: "stdin_unavailable",
        recoverable: true,
      });
    }
    const line = `${JSON.stringify(payloadObj)}\n`;
    this.child.stdin.write(line, "utf8");
  }

  _requestRaw(method, params) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          // Recycle a hung app-server child so future requests start cleanly
          this.killChild();
          reject(Object.assign(new Error(`RPC ${method} 响应超时`), { code: "rpc_timeout" }));
        }
      }, this.rpcTimeoutMs);
      if (typeof timer.unref === "function") timer.unref();

      this.pending.set(id, { resolve, reject, timer });
      try {
        this._sendRaw({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  async ensureReady() {
    if (this.disposed) {
      throw Object.assign(new Error("codex client 已关闭"), { code: "client_disposed" });
    }
    if (this.ready && this.child && this.child.exitCode === null && !this.child.killed) {
      return;
    }
    if (this.initPromise) {
      return this.initPromise;
    }

    this.initPromise = (async () => {
      try {
        this._spawn();
        await this._requestRaw("initialize", {
          clientInfo: {
            name: "tri-quota-monitor",
            title: "Tri-Quota Monitor",
            version: "1.0.0",
          },
          capabilities: {
            experimentalApi: false,
          },
        });
        this._sendRaw({
          jsonrpc: "2.0",
          method: "initialized",
          params: {},
        });
        this.ready = true;
      } catch (err) {
        this.killChild();
        throw err;
      } finally {
        this.initPromise = null;
      }
    })();

    return this.initPromise;
  }

  async request(method, params = {}) {
    await this.ensureReady();
    try {
      return await this._requestRaw(method, params);
    } catch (err) {
      // Auto-reconnect once if the persistent subprocess died mid-call
      if (err?.recoverable && !this.disposed) {
        this.killChild();
        await this.ensureReady();
        return await this._requestRaw(method, params);
      }
      throw err;
    }
  }

  killChild() {
    const child = this.child;
    this.child = null;
    this.ready = false;
    this.initPromise = null;
    if (child) {
      try {
        child.stdin?.end();
      } catch {}
      try {
        if (child.exitCode === null && !child.killed) {
          child.kill();
        }
      } catch {}
    }
  }

  dispose() {
    this.disposed = true;
    process.removeListener("exit", this._onParentExit);
    this._rejectAllPending(Object.assign(new Error("codex client 已关闭"), { code: "client_disposed" }));
    this.killChild();
  }
}

export function createCodexQuotaClient({
  binaryPath = "",
  spawnArgs = ["app-server", "--listen", "stdio://"],
  sessionsDir = defaultCodexSessionsDir(),
  rpcTimeoutMs = CODEX_RPC_TIMEOUT_MS,
  cacheTtlMs = CODEX_CACHE_TTL_MS,
  forceDebounceMs = CODEX_FORCE_DEBOUNCE_MS,
  failDebounceMs = CODEX_FAIL_DEBOUNCE_MS,
  now = () => Date.now(),
  rpcTransport = null,
} = {}) {
  const proc = rpcTransport || new CodexAppServerProcess({ binaryPath, spawnArgs, rpcTimeoutMs });

  let cachedResult = null;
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
    if (!cachedResult) {
      return {
        ok: false,
        hasData: false,
        fromCache: true,
        stale: false,
        source: "codex-app-server",
        fetchedAtMs: 0,
        snapshotAtMs: null,
        cooldownRemainingSec: 0,
        errorCode: lastFailCode,
        error: lastFailMessage || null,
        data: null,
      };
    }
    return {
      ...cachedResult,
      fromCache: true,
      stale: cachedResult.stale || currentMs - cachedAtMs > cacheTtlMs,
      cooldownRemainingSec: computeCooldownSec(currentMs),
    };
  }

  async function queryLiveAndFallback() {
    let rateLimitsRaw = null;
    let rateLimitsErr = null;
    let accountRaw = null;
    let accountErr = null;

    // Serial calls as required by the Codex app-server protocol flow
    try {
      rateLimitsRaw = await proc.request("account/rateLimits/read", {
        excludeResetCreditDetails: true,
      });
    } catch (err) {
      rateLimitsErr = err;
    }

    // Skip account/read when the subprocess failed to spawn, is missing, or timed out so fallback stays fast
    const skipAccountRead =
      rateLimitsErr && ["codex_not_found", "spawn_error", "rpc_timeout"].includes(rateLimitsErr.code);
    if (!skipAccountRead) {
      try {
        accountRaw = await proc.request("account/read", {
          refreshToken: false,
        });
      } catch (err) {
        accountErr = err;
      }
    }

    const accountInfo = extractAccountInfo(accountRaw);
    const modeLower = String(accountInfo.authMode || "").toLowerCase();

    // Explicit API key mode or not logged in detection
    if (modeLower === "apikey" || modeLower === "api_key" || modeLower === "api-key") {
      const parsed = rateLimitsRaw ? parseCodexRateLimits(rateLimitsRaw, accountInfo) : null;
      if (!parsed || !parsed.available) {
        throw Object.assign(
          new Error("当前 Codex 使用 API Key 模式，无 ChatGPT 订阅额度窗口"),
          { code: "api_key_mode", skipSessionFallback: true }
        );
      }
    }

    if (
      accountRaw &&
      !accountInfo.hasAccount &&
      accountInfo.requiresOpenaiAuth &&
      (!rateLimitsRaw || !parseCodexRateLimits(rateLimitsRaw, accountInfo).available)
    ) {
      throw Object.assign(
        new Error("Codex 尚未登录 ChatGPT 账号，请先执行 codex login"),
        { code: "not_logged_in", skipSessionFallback: true }
      );
    }

    if (rateLimitsRaw) {
      const parsed = parseCodexRateLimits(rateLimitsRaw, accountInfo);
      if (parsed.available) {
        return {
          ok: true,
          stale: false,
          source: "codex-app-server",
          snapshotAtMs: null,
          fallbackReason: null,
          data: {
            ...parsed,
            authMode: accountInfo.authMode || "chatgpt",
          },
        };
      }
    }

    // If live RPC failed or yielded no quota windows, classify the error first
    const primaryErr = rateLimitsErr || accountErr || new Error("未返回有效的 Codex 额度数据");
    const classified = classifyCodexRpcError(primaryErr);

    // Do not mask explicit auth mode states with stale offline files
    if (classified.code === "api_key_mode" || classified.code === "not_logged_in") {
      throw Object.assign(new Error(classified.message), {
        code: classified.code,
        skipSessionFallback: true,
      });
    }

    // Graceful fallback: scan recent ~/.codex/sessions/*.jsonl
    const offlineSnapshot = scanCodexSessionsFallback(sessionsDir);
    if (offlineSnapshot && offlineSnapshot.available) {
      return {
        ok: true,
        stale: true,
        source: "codex-session-cache",
        snapshotAtMs: offlineSnapshot.snapshotAtMs,
        fallbackReason: classified.message,
        data: {
          ...offlineSnapshot,
          authMode: accountInfo.authMode || "chatgpt",
        },
      };
    }

    throw Object.assign(new Error(classified.message), { code: classified.code });
  }

  async function getQuota({ force = false } = {}) {
    if (inFlightPromise) {
      return inFlightPromise;
    }

    const currentMs = now();

    // Serve in-memory cache within 45s TTL when not forcing refresh
    if (cachedResult && !force && currentMs - cachedAtMs < cacheTtlMs) {
      return {
        ...cachedResult,
        fromCache: true,
        throttled: false,
        cooldownRemainingSec: computeCooldownSec(currentMs),
      };
    }

    // 10s manual refresh debounce after a successful fetch
    if (cachedResult && lastSuccessAtMs > 0 && currentMs - lastSuccessAtMs < forceDebounceMs) {
      return {
        ...cachedResult,
        fromCache: true,
        throttled: true,
        cooldownRemainingSec: Math.max(1, computeCooldownSec(currentMs)),
      };
    }

    // Short debounce after failure
    if (lastFailAtMs > 0 && currentMs - lastFailAtMs < failDebounceMs) {
      return {
        ok: false,
        hasData: Boolean(cachedResult),
        fromCache: Boolean(cachedResult),
        stale: Boolean(cachedResult),
        throttled: true,
        source: "codex-app-server",
        fetchedAtMs: cachedAtMs,
        snapshotAtMs: cachedResult?.snapshotAtMs ?? null,
        cooldownRemainingSec: Math.max(1, Math.ceil((failDebounceMs - (currentMs - lastFailAtMs)) / 1000)),
        errorCode: lastFailCode || "rpc_error",
        error: lastFailMessage || "Codex 额度查询失败",
        data: cachedResult?.data ?? null,
      };
    }

    inFlightPromise = (async () => {
      try {
        const res = await queryLiveAndFallback();
        const finishedAt = now();
        cachedResult = {
          ok: true,
          hasData: true,
          fromCache: false,
          stale: res.stale,
          throttled: false,
          source: res.source,
          fetchedAtMs: finishedAt,
          snapshotAtMs: res.snapshotAtMs,
          fallbackReason: res.fallbackReason,
          cooldownRemainingSec: Math.ceil(forceDebounceMs / 1000),
          errorCode: null,
          error: null,
          data: res.data,
        };
        cachedAtMs = finishedAt;
        lastSuccessAtMs = finishedAt;
        lastFailAtMs = 0;
        lastFailCode = null;
        lastFailMessage = "";
        return cachedResult;
      } catch (err) {
        const classified = err?.skipSessionFallback
          ? { code: err.code, message: err.message }
          : classifyCodexRpcError(err);
        lastFailAtMs = now();
        lastFailCode = classified.code;
        lastFailMessage = classified.message;
        return {
          ok: false,
          hasData: Boolean(cachedResult),
          fromCache: Boolean(cachedResult),
          stale: Boolean(cachedResult),
          throttled: false,
          source: "codex-app-server",
          fetchedAtMs: cachedAtMs,
          snapshotAtMs: cachedResult?.snapshotAtMs ?? null,
          fallbackReason: null,
          cooldownRemainingSec: Math.ceil(failDebounceMs / 1000),
          errorCode: lastFailCode,
          error: lastFailMessage,
          data: cachedResult?.data ?? null,
        };
      } finally {
        inFlightPromise = null;
      }
    })();

    return inFlightPromise;
  }

  function resetCache() {
    cachedResult = null;
    cachedAtMs = 0;
    lastSuccessAtMs = 0;
    lastFailAtMs = 0;
    lastFailCode = null;
    lastFailMessage = "";
  }

  function dispose() {
    if (typeof proc.dispose === "function") {
      proc.dispose();
    }
  }

  return {
    getQuota,
    getCachedStatus,
    resetCache,
    dispose,
  };
}

const defaultClient = createCodexQuotaClient();

export function getCodexQuota(opts) {
  return defaultClient.getQuota(opts);
}

export function getCodexCachedStatus() {
  return defaultClient.getCachedStatus();
}

export function disposeCodexQuotaClient() {
  defaultClient.dispose();
}
