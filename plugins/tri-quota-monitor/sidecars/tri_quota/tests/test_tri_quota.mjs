/**
 * Pure Node.js offline unit tests for tri-quota-monitor sidecar backend.
 *
 * Run with:
 *   node tests/test_tri_quota.mjs
 *
 * Zero external dependencies, zero network calls, zero credential file reads.
 */

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { getRoiAnalytics } from "../roi_analytics.mjs";

import {
  createAgyQuotaClient,
  extractAgyQuotaCards,
  parseAgyUsagePayload,
} from "../agy_quota.mjs";
import {
  createCodexQuotaClient,
  formatCodexPlanLabel,
  parseCodexRateLimits,
  scanCodexSessionsFallback,
} from "../codex_quota.mjs";

process.env.TRI_QUOTA_NO_LISTEN = "1";
const { buildQuotaOverview, handleQuotas } = await import("../main.mjs");

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeMockCodexServer(dir, scriptBody) {
  const scriptPath = path.join(dir, "mock_codex_app_server.mjs");
  fs.writeFileSync(scriptPath, scriptBody, "utf8");
  return scriptPath;
}

// -----------------------------------------------------------------------------
// 1. agy_quota.mjs unit tests
// -----------------------------------------------------------------------------

test("agy: parses command.data.groups for Gemini and Claude & GPT with weekly + 5h buckets", () => {
  const sample = JSON.stringify({
    status: "SUCCESS",
    command: {
      data: {
        description: "Antigravity Usage",
        groups: [
          {
            name: "Gemini models",
            description: "Gemini 2.5 Pro / Flash",
            buckets: [
              {
                id: "gemini-weekly",
                name: "Weekly",
                window: "weekly",
                remaining_fraction: 0.84,
                reset_time: "2026-12-15T00:00:00Z",
              },
              {
                id: "gemini-5h",
                name: "5-hour",
                window: "5h",
                remaining_fraction: 1.0,
                reset_time: "1970-01-01T00:00:00Z",
              },
            ],
          },
          {
            name: "Claude and GPT models",
            description: "Claude Sonnet / Opus / GPT-OSS",
            buckets: [
              {
                id: "3p-weekly",
                name: "Weekly",
                window: "week",
                remainingFraction: 0.32,
                resetTime: "2026-12-12T12:30:00Z",
              },
              {
                id: "3p-5h",
                name: "Five hour window",
                window: "five hour",
                remainingFraction: 0.12,
                resetTime: "2026-12-08T20:00:00Z",
              },
            ],
          },
        ],
        banked_resets: [
          { reset_id: "br-1", remaining_count: 2, expires_at: "2026-12-31T00:00:00Z" },
        ],
      },
    },
  });

  const parsed = parseAgyUsagePayload(`INFO booting cli...\n${sample}\n`);
  const cards = extractAgyQuotaCards(parsed);

  assert.equal(cards.gemini.available, true);
  assert.equal(cards.gemini.weekly.remainingPercent, 84);
  assert.equal(cards.gemini.weekly.resetsAt, Math.floor(Date.parse("2026-12-15T00:00:00Z") / 1000));
  assert.equal(cards.gemini.fiveHour.remainingPercent, 100);
  // Epoch 1970-01-01 must normalize to null
  assert.equal(cards.gemini.fiveHour.resetsAt, null);

  assert.equal(cards.claudeGpt.available, true);
  assert.equal(cards.claudeGpt.weekly.remainingPercent, 32);
  assert.equal(cards.claudeGpt.fiveHour.remainingPercent, 12);
  assert.equal(cards.bankedResets.length, 1);
  assert.equal(cards.bankedResets[0].remainingCount, 2);
});

test("agy: rejects non-SUCCESS status and malformed JSON", () => {
  assert.throws(
    () => parseAgyUsagePayload(JSON.stringify({ status: "ERROR", error: "unauthenticated" })),
    /unauthenticated/
  );
  assert.throws(() => parseAgyUsagePayload("not json at all"), /无效 JSON/);
  assert.throws(() => parseAgyUsagePayload("   "), /空内容/);
});

test("agy: enforces 45s TTL cache, 10s manual refresh debounce, and in-flight deduplication", async () => {
  let fakeNow = 1_700_000_000_000;
  let calls = 0;

  const client = createAgyQuotaClient({
    cacheTtlMs: 45_000,
    forceDebounceMs: 10_000,
    now: () => fakeNow,
    runCommand: async () => {
      calls += 1;
      await new Promise((r) => setTimeout(r, 20));
      return {
        stdout: JSON.stringify({
          status: "SUCCESS",
          data: {
            groups: [
              {
                name: "Gemini",
                buckets: [{ id: "g-5h", window: "5h", remaining_fraction: 0.9 }],
              },
            ],
          },
        }),
      };
    },
  });

  // In-flight deduplication: two concurrent calls execute only one subprocess
  const [r1, r2] = await Promise.all([client.getQuota(), client.getQuota()]);
  assert.equal(calls, 1);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);

  // Within 45s TTL (t + 20s): non-forced call serves cache
  fakeNow += 20_000;
  const r3 = await client.getQuota({ force: false });
  assert.equal(calls, 1);
  assert.equal(r3.fromCache, true);
  assert.equal(r3.throttled, false);

  // Forced call within 10s of last fetch -> throttled
  fakeNow = 1_700_000_005_000;
  const r4 = await client.getQuota({ force: true });
  assert.equal(calls, 1);
  assert.equal(r4.throttled, true);
  assert.ok(r4.cooldownRemainingSec >= 1);

  // Forced call after 10s debounce -> executes fresh command
  fakeNow = 1_700_000_012_000;
  const r5 = await client.getQuota({ force: true });
  assert.equal(calls, 2);
  assert.equal(r5.fromCache, false);
  assert.equal(r5.throttled, false);

  // After 45s TTL -> non-forced call refreshes automatically
  fakeNow += 46_000;
  const r6 = await client.getQuota({ force: false });
  assert.equal(calls, 3);
  assert.equal(r6.fromCache, false);
});

// -----------------------------------------------------------------------------
// 2. codex_quota.mjs parser & multi-bucket fallback tests
// -----------------------------------------------------------------------------

test("codex: prefers rateLimitsByLimitId['codex'], identifies swapped windows, clamps remainingPercent", () => {
  const raw = {
    rateLimits: {
      limitId: "generic",
      primary: { usedPercent: 50, windowDurationMins: 300, resetsAt: 1765000000 },
      secondary: { usedPercent: 60, windowDurationMins: 10080, resetsAt: 1765500000 },
    },
    rateLimitsByLimitId: {
      codex_other: {
        limitId: "codex_other",
        primary: { usedPercent: 99, windowDurationMins: 300, resetsAt: 1765000001 },
      },
      codex: {
        limitId: "codex",
        planType: "pro",
        // Intentionally swapped: primary is weekly (>=10000), secondary is 5h (<=360)
        primary: { usedPercent: 120, windowDurationMins: 10080, resetsAt: 1765600000 },
        secondary: { usedPercent: -5, windowDurationMins: 300, resetsAt: 1765010000 },
      },
    },
  };

  const parsed = parseCodexRateLimits(raw, { planType: "plus" });
  assert.equal(parsed.available, true);
  assert.equal(parsed.limitId, "codex");
  assert.equal(parsed.planType, "pro");
  assert.equal(parsed.planLabel, "Codex Pro");
  assert.equal(parsed.weekly.remainingPercent, 0);
  assert.equal(parsed.weekly.resetsAt, 1765600000);
  assert.equal(parsed.fiveHour.remainingPercent, 100);
  assert.equal(parsed.fiveHour.resetsAt, 1765010000);
});

test("codex: falls back to top-level rateLimits and primary/secondary defaults when windowDurationMins omitted", () => {
  const raw = {
    rateLimitsByLimitId: {
      other_bucket: {
        primary: { usedPercent: 90, windowDurationMins: 300 },
      },
    },
    rateLimits: {
      primary: { usedPercent: 25, resetsAt: 1765020000 },
      secondary: { usedPercent: 40, resetsAt: 1765620000 },
    },
  };

  const parsed = parseCodexRateLimits(raw, { planType: "team" });
  assert.equal(parsed.available, true);
  assert.equal(parsed.planLabel, "Codex Team");
  assert.equal(parsed.fiveHour.remainingPercent, 75);
  assert.equal(parsed.weekly.remainingPercent, 60);
  assert.equal(formatCodexPlanLabel("plus"), "Codex Plus");
  assert.equal(formatCodexPlanLabel(""), "ChatGPT 订阅");
});

// -----------------------------------------------------------------------------
// 3. codex_quota.mjs real stdio mock subprocess tests (handshake, stderr ignore, reconnect, auth modes)
// -----------------------------------------------------------------------------

test("codex: stdio JSON-RPC handshake, stderr noise ignored, serial RPCs, cache & debounce", async () => {
  const tmpDir = makeTempDir("tri-quota-codex-ok-");
  try {
    const mockScript = writeMockCodexServer(
      tmpDir,
      `
import readline from "node:readline";
let initializedSeen = false;
let rateReadCount = 0;

process.stderr.write("WARN codex app-server starting up (noise on stderr)\\n");
process.stderr.write('{"jsonrpc":"2.0","id":1,"error":{"message":"must never parse stderr"}}\\n');

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write("non-json banner line ignored\\n");
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { serverInfo: { name: "mock-codex", version: "2.0.0" } }
    }) + "\\n");
    return;
  }
  if (msg.method === "initialized") {
    initializedSeen = true;
    return;
  }
  if (msg.method === "account/rateLimits/read") {
    if (!initializedSeen) {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32000, message: "initialized not received" }
      }) + "\\n");
      return;
    }
    rateReadCount += 1;
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        rateLimitsByLimitId: {
          codex: {
            limitId: "codex",
            primary: { usedPercent: 18 + rateReadCount, windowDurationMins: 300, resetsAt: 1766000000 },
            secondary: { usedPercent: 35, windowDurationMins: 10080, resetsAt: 1766500000 }
          }
        }
      }
    }) + "\\n");
    return;
  }
  if (msg.method === "account/read") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        account: { type: "chatgpt", planType: "plus" },
        requiresOpenaiAuth: false
      }
    }) + "\\n");
  }
});
`
    );

    let fakeNow = 1_765_000_000_000;
    const client = createCodexQuotaClient({
      binaryPath: process.execPath,
      spawnArgs: [mockScript],
      sessionsDir: path.join(tmpDir, "empty-sessions"),
      cacheTtlMs: 45_000,
      forceDebounceMs: 10_000,
      now: () => fakeNow,
    });

    try {
      const r1 = await client.getQuota();
      assert.equal(r1.ok, true);
      assert.equal(r1.stale, false);
      assert.equal(r1.source, "codex-app-server");
      assert.equal(r1.data.planType, "plus");
      assert.equal(r1.data.planLabel, "Codex Plus");
      assert.equal(r1.data.fiveHour.remainingPercent, 81);
      assert.equal(r1.data.weekly.remainingPercent, 65);

      // Within 45s TTL -> cached
      fakeNow += 5_000;
      const r2 = await client.getQuota({ force: false });
      assert.equal(r2.fromCache, true);
      assert.equal(r2.data.fiveHour.remainingPercent, 81);

      // Force within 10s -> throttled
      const r3 = await client.getQuota({ force: true });
      assert.equal(r3.throttled, true);
      assert.equal(r3.data.fiveHour.remainingPercent, 81);

      // Force after 10s -> hits live persistent process (rateReadCount becomes 2 -> remaining 80)
      fakeNow += 12_000;
      const r4 = await client.getQuota({ force: true });
      assert.equal(r4.fromCache, false);
      assert.equal(r4.data.fiveHour.remainingPercent, 80);
    } finally {
      client.dispose();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("codex: auto-reconnects persistent subprocess after unexpected crash", async () => {
  const tmpDir = makeTempDir("tri-quota-codex-crash-");
  try {
    const markerFile = path.join(tmpDir, "spawn_count.txt");
    const mockScript = writeMockCodexServer(
      tmpDir,
      `
import fs from "node:fs";
import readline from "node:readline";
const marker = ${JSON.stringify(markerFile)};
const count = fs.existsSync(marker) ? Number(fs.readFileSync(marker, "utf8")) + 1 : 1;
fs.writeFileSync(marker, String(count), "utf8");

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
    return;
  }
  if (msg.method === "account/rateLimits/read") {
    // Crash on first spawn after returning rateLimits on query 1, or crash immediately on second call
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        rateLimits: {
          primary: { usedPercent: count === 1 ? 10 : 20, windowDurationMins: 300, resetsAt: 1766000000 },
          secondary: { usedPercent: 30, windowDurationMins: 10080, resetsAt: 1766500000 }
        }
      }
    }) + "\\n");
    return;
  }
  if (msg.method === "account/read") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { account: { type: "chatgpt", planType: "pro" } }
    }) + "\\n");
    if (count === 1) {
      // Simulate unexpected crash right after first round
      setTimeout(() => process.exit(1), 15);
    }
  }
});
`
    );

    let fakeNow = 1_765_000_000_000;
    const client = createCodexQuotaClient({
      binaryPath: process.execPath,
      spawnArgs: [mockScript],
      sessionsDir: path.join(tmpDir, "empty-sessions"),
      cacheTtlMs: 45_000,
      forceDebounceMs: 10_000,
      now: () => fakeNow,
    });

    try {
      const r1 = await client.getQuota();
      assert.equal(r1.ok, true);
      assert.equal(r1.data.fiveHour.remainingPercent, 90);

      // Wait for first subprocess to crash
      await new Promise((r) => setTimeout(r, 80));

      // Advance past debounce and refresh -> must auto-respawn and return count===2 data (80%)
      fakeNow += 15_000;
      const r2 = await client.getQuota({ force: true });
      assert.equal(r2.ok, true);
      assert.equal(r2.data.fiveHour.remainingPercent, 80);
      assert.equal(Number(fs.readFileSync(markerFile, "utf8")), 2);
    } finally {
      client.dispose();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("codex: reports friendly api_key_mode error without masking with offline cache", async () => {
  const tmpDir = makeTempDir("tri-quota-codex-apikey-");
  try {
    const mockScript = writeMockCodexServer(
      tmpDir,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
  } else if (msg.method === "account/rateLimits/read") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      error: { code: -32001, message: "Rate limits unavailable for apiKey auth" }
    }) + "\\n");
  } else if (msg.method === "account/read") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { account: { type: "apiKey" }, requiresOpenaiAuth: false }
    }) + "\\n");
  }
});
`
    );

    const client = createCodexQuotaClient({
      binaryPath: process.execPath,
      spawnArgs: [mockScript],
      sessionsDir: path.join(tmpDir, "sessions"),
    });

    try {
      const res = await client.getQuota();
      assert.equal(res.ok, false);
      assert.equal(res.errorCode, "api_key_mode");
      assert.match(res.error, /API Key/);
    } finally {
      client.dispose();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// -----------------------------------------------------------------------------
// 4. Offline JSONL session fallback tests
// -----------------------------------------------------------------------------

test("codex: scans nested ~/.codex/sessions/*.jsonl, skips null rate_limits, marks stale:true", async () => {
  const tmpDir = makeTempDir("tri-quota-sessions-");
  try {
    const nestedDir = path.join(tmpDir, "2026", "12", "08");
    fs.mkdirSync(nestedDir, { recursive: true });
    const sessionFile = path.join(nestedDir, "rollout-2026-12-08.jsonl");

    const lines = [
      JSON.stringify({
        timestamp: "2026-12-08T10:00:00.000Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          rate_limits: {
            limit_id: "codex",
            plan_type: "plus",
            primary: { used_percent: 22.5, window_minutes: 300, resets_at: 1765200000 },
            secondary: { used_percent: 48.0, window_minutes: 10080, resets_at: 1765700000 },
          },
        },
      }),
      // Newer line with different limit_id
      JSON.stringify({
        timestamp: "2026-12-08T10:05:00.000Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          rate_limits: {
            limit_id: "codex_secondary",
            primary: { used_percent: 99, window_minutes: 300, resets_at: 1765200999 },
          },
        },
      }),
      // Newest line with null rate_limits (must be skipped)
      JSON.stringify({
        timestamp: "2026-12-08T10:10:00.000Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          rate_limits: null,
        },
      }),
    ];
    fs.writeFileSync(sessionFile, lines.join("\n") + "\n", "utf8");

    const direct = scanCodexSessionsFallback(tmpDir);
    assert.ok(direct);
    assert.equal(direct.limitId, "codex");
    assert.equal(direct.planLabel, "Codex Plus");
    assert.equal(direct.fiveHour.remainingPercent, 77.5);
    assert.equal(direct.weekly.remainingPercent, 52);
    assert.equal(direct.snapshotAtMs, Date.parse("2026-12-08T10:00:00.000Z"));

    // End-to-end fallback when codex app-server fails
    const failingClient = createCodexQuotaClient({
      binaryPath: path.join(tmpDir, "nonexistent-codex.exe"),
      sessionsDir: tmpDir,
    });
    try {
      const res = await failingClient.getQuota();
      assert.equal(res.ok, true);
      assert.equal(res.stale, true);
      assert.equal(res.source, "codex-session-cache");
      assert.equal(res.snapshotAtMs, Date.parse("2026-12-08T10:00:00.000Z"));
      assert.equal(res.data.fiveHour.remainingPercent, 77.5);
      assert.equal(res.data.weekly.remainingPercent, 52);
    } finally {
      failingClient.dispose();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// -----------------------------------------------------------------------------
// 5. Aggregation & single-card fault isolation tests (main.mjs)
// -----------------------------------------------------------------------------

test("main: isolates single-source failures without affecting other cards", async () => {
  const overview = await handleQuotas(
    { force: "0" },
    {
      now: () => 1_765_000_000_000,
      getAgyQuota: async () => ({
        ok: true,
        hasData: true,
        fromCache: false,
        stale: false,
        source: "agy-cli",
        fetchedAtMs: 1_765_000_000_000,
        data: {
          gemini: {
            available: true,
            groupName: "Gemini",
            weekly: { available: true, remainingPercent: 85, resetsAt: 1765500000 },
            fiveHour: { available: true, remainingPercent: 95, resetsAt: 1765010000 },
          },
          claudeGpt: {
            available: true,
            groupName: "Claude & GPT",
            weekly: { available: true, remainingPercent: 40, resetsAt: 1765500000 },
            fiveHour: { available: true, remainingPercent: 10, resetsAt: 1765010000 },
          },
          bankedResets: [],
        },
      }),
      getCodexQuota: async () => ({
        ok: false,
        hasData: false,
        source: "codex-app-server",
        fetchedAtMs: 0,
        errorCode: "not_logged_in",
        error: "Codex 尚未登录 ChatGPT 账号",
        data: null,
      }),
    }
  );

  assert.equal(overview.ok, true);
  assert.equal(overview.cards.length, 3);
  assert.equal(overview.cards[0].id, "gemini");
  assert.equal(overview.cards[0].ok, true);
  assert.equal(overview.cards[1].id, "agy_claude_gpt");
  assert.equal(overview.cards[1].ok, true);
  assert.equal(overview.cards[2].id, "codex_gpt");
  assert.equal(overview.cards[2].ok, false);
  assert.equal(overview.cards[2].errorCode, "not_logged_in");

  // Reverse fault: agy rejects, codex succeeds
  const overview2 = await handleQuotas(
    {},
    {
      getAgyQuota: async () => {
        throw new Error("boom");
      },
      getCodexQuota: async () => ({
        ok: true,
        hasData: true,
        stale: false,
        source: "codex-app-server",
        fetchedAtMs: 1_765_000_000_000,
        data: {
          available: true,
          planType: "plus",
          planLabel: "Codex Plus",
          weekly: { available: true, remainingPercent: 72, resetsAt: 1765500000 },
          fiveHour: { available: true, remainingPercent: 88, resetsAt: 1765010000 },
        },
      }),
    }
  );
  assert.equal(overview2.cards[0].ok, false);
  assert.equal(overview2.cards[1].ok, false);
  assert.equal(overview2.cards[2].ok, true);
  assert.equal(overview2.cards[2].badge, "Codex Plus");

  // Direct buildQuotaOverview smoke check
  const direct = buildQuotaOverview(null, null, 123);
  assert.equal(direct.cards.length, 3);
  assert.equal(direct.fetchedAtMs, 123);
});

test("ROI and quota snapshot: aggregates safe job files and serves both runtime APIs", async () => {
  const home = fs.realpathSync(makeTempDir("tri-quota-roi-"));
  const root = path.join(home, "orchestrator_jobs");
  const env = { CODEX_HOME: home };
  let child;
  try {
    assert.equal((await getRoiAnalytics({}, env)).available, false);
    const date = new Date(Date.now() - 60_000).toISOString();
    const makeJob = (id, metadata, events = []) => {
      const directory = path.join(root, id);
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(path.join(directory, "meta.json"), JSON.stringify({
        started_at: date, duration_seconds: 5, status: "completed", ...metadata,
      }), "utf8");
      fs.writeFileSync(path.join(directory, "events.jsonl"), events.map((event) =>
        JSON.stringify(event)).join("\n"), "utf8");
      return directory;
    };
    makeJob("first", { model: "gpt-first", cwd: "D:\\work\\alpha" }, [
      { type: "turn.completed", usage: { input_tokens: 10, output_tokens: 2 } },
    ]);
    makeJob("retry", { model: "gpt-first", cwd_name: "alpha", status: "failed", session_id: "retry" });
    makeJob("resumed", { cwd_name: "beta", session_id: "retry" }, [
      { type: "turn.completed", usage: { input_tokens: 8, output_tokens: 3 } },
    ]);
    makeJob("older", { started_at: new Date(Date.now() - 10 * 86_400_000).toISOString() });
    const auth = path.join(home, "auth.json");
    fs.writeFileSync(auth, JSON.stringify({ status: "completed", started_at: date }), "utf8");
    const linked = path.join(root, "hardlinked");
    fs.mkdirSync(linked);
    fs.linkSync(auth, path.join(linked, "meta.json"));

    const stats = await getRoiAnalytics({}, { CODEX_HISTORY_JOB_DIRS: `fixtures=${root}` });
    assert.equal(stats.total_jobs, 3);
    assert.equal(stats.total_sessions, 2);
    assert.equal(stats.first_pass_rate, 50);
    assert.equal(stats.avg_rework_rounds, 0.5);
    assert.equal(stats.by_model.find((row) => row.model === "default").first_pass_rate, 0);
    assert.deepEqual(stats.by_project[0], { project: "alpha", jobs: 2, completed: 1, total_tokens: 12 });
    assert.deepEqual(stats.recent_days, [{ date: date.slice(0, 10), jobs: 3, tokens: 23 }]);

    const appEnv = { ...process.env, ...env, CODEX_HISTORY_JOB_DIRS: "", TRI_QUOTA_NO_LISTEN: "0" };
    const entry = fileURLToPath(new URL("../main.mjs", import.meta.url));
    child = spawn(process.execPath, [entry, "--standalone"], {
      env: appEnv, stdio: ["ignore", "pipe", "inherit"],
    });
    const childExited = once(child, "exit");
    const lines = createInterface({ input: child.stdout });
    const listing = await Promise.race([once(lines, "line", { signal: AbortSignal.timeout(5_000) }), childExited]);
    const url = new URL("/api/roi?days=30", listing[0]?.match(/http:\/\/\S+/)?.[0]);
    const response = await fetch(url, { signal: AbortSignal.timeout(5_000) });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).total_jobs, 4);
    child.kill();
    await childExited;

    const runtime = path.join(home, "native");
    const sdk = path.join(runtime, "node_modules", "sidecar_sdk");
    fs.mkdirSync(sdk, { recursive: true });
    for (const file of ["main.mjs", "agy_quota.mjs", "codex_quota.mjs", "roi_analytics.mjs"]) {
      fs.copyFileSync(path.join(path.dirname(entry), file), path.join(runtime, file));
    }
    fs.writeFileSync(path.join(sdk, "package.json"), '{"exports":"./index.mjs"}', "utf8");
    fs.writeFileSync(path.join(sdk, "index.mjs"), `
      import assert from "node:assert/strict";
      export class Response {}
      export class SidecarApp {
        page() {}
        api(route, handler, method) {
          if (route === "/api/roi") {
            assert.equal(method, "GET");
            this.roi = handler;
          }
        }
        async run() {
          assert.equal((await this.roi({ days: "all" })).total_jobs, 4);
          assert.equal((await this.roi()).total_jobs, 3);
        }
      }`, "utf8");
    const native = spawnSync(process.execPath, [path.join(runtime, "main.mjs")], {
      env: { ...appEnv, ANTIGRAVITY_SIDECAR_WEB_PORT: "12345" }, encoding: "utf8", timeout: 5_000,
    });
    assert.ifError(native.error);
    assert.equal(native.status, 0, native.stderr);

    const snapshot = path.join(home, "quota_snapshot.json");
    const deps = {
      env, now: () => Date.parse(date), getAgyQuota: async () => ({ ok: false }),
      getCodexQuota: async () => ({
        ok: true, stale: true, email: "private@example.com",
        data: { available: true, fiveHour: { remainingPercent: 0, resetsAt: 1_800_000_000 },
          weekly: { remainingPercent: 72 }, token: "private" },
      }),
    };
    await handleQuotas({}, deps);
    const exported = fs.readFileSync(snapshot, "utf8");
    assert.deepEqual(JSON.parse(exported), {
      five_hour_remaining_percent: 0, weekly_remaining_percent: 72, five_hour_resets_at: 1_800_000_000,
      weekly_resets_at: null, stale: true, updated_at: date,
    });
    await handleQuotas({}, { ...deps, getCodexQuota: async () => ({ ok: false }) });
    assert.equal(fs.readFileSync(snapshot, "utf8"), exported);
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exit = once(child, "exit");
      child.kill();
      await exit;
    }
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// -----------------------------------------------------------------------------
// Runner
// -----------------------------------------------------------------------------

let passed = 0;
let failed = 0;

for (const t of tests) {
  try {
    await t.fn();
    passed += 1;
    console.log(`PASS  ${t.name}`);
  } catch (err) {
    failed += 1;
    console.error(`FAIL  ${t.name}`);
    console.error(err?.stack || err);
  }
}

console.log(`\nTotal: ${tests.length}, Passed: ${passed}, Failed: ${failed}`);
if (failed > 0) {
  process.exit(1);
}
