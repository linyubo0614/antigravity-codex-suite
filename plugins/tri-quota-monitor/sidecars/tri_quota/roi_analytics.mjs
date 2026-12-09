import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const DAY_MS = 86_400_000;
const pathKey = (value) => process.platform === "win32" ? value.toLowerCase() : value;
const string = (value) => typeof value === "string" ? value.trim() : "";
const nonnegative = (value) => Number.isFinite(value) && value >= 0;
const round = (value, digits = 2) => Number(value.toFixed(digits));

function parseObject(text) {
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function jobRoots(env) {
  const override = (env.CODEX_HISTORY_JOB_DIRS || "").split(path.delimiter)
    .map((entry) => entry.trim().replace(/^[^=\\/]+=(?=.+)/, "").trim())
    .filter(Boolean);
  const codexHome = string(env.CODEX_HOME) || path.join(os.homedir(), ".codex");
  return [...new Map((override.length ? override : [path.join(codexHome, "orchestrator_jobs")])
    .map((entry) => path.resolve(entry))
    .map((entry) => [pathKey(entry), entry])).values()];
}

async function isDirectPath(file) {
  return pathKey(await realpath(file)) === pathKey(file);
}

async function readJobFile(directory, name) {
  const file = path.join(directory, name);
  let handle;
  try {
    const entry = await lstat(file, { bigint: true });
    if (!entry.isFile() || entry.nlink !== 1n || !await isDirectPath(file)) return "";
    handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) |
      (constants.O_NONBLOCK ?? 0));
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n || opened.dev !== entry.dev ||
        opened.ino !== entry.ino || !await isDirectPath(file)) return "";
    return await handle.readFile("utf8");
  } catch {
    return "";
  } finally {
    if (handle) await handle.close();
  }
}

function readUsage(events, meta, report) {
  const usage = {};
  const keys = ["input_tokens", "output_tokens"];
  let session = "";
  for (const line of events.split("\n")) {
    const event = parseObject(line);
    if (event?.type === "thread.started") {
      session = string(event.thread_id) || string(event.session_id) || string(event.threadId) ||
        string(event.sessionId) || string(event.thread?.id) || session;
    }
    if (event?.type !== "turn.completed") continue;
    const turn = event.usage ?? event;
    for (const key of keys) {
      if (nonnegative(turn[key])) usage[key] = (usage[key] ?? 0) + turn[key];
    }
  }
  for (const key of keys) {
    usage[key] ??= [meta.token_usage?.[key], meta.usage?.[key], meta[key],
      report.token_usage?.[key], report.usage?.[key], report[key]].find(nonnegative) ?? 0;
  }
  return { session, input: usage.input_tokens, output: usage.output_tokens };
}

function legacyModel(command) {
  if (!Array.isArray(command)) return "";
  for (let i = 0; i < command.length - 1; i++) {
    if (command[i] === "-m" || command[i] === "--model") return string(command[i + 1]);
    if (command[i] === "-c" || command[i] === "--config") {
      const model = /^model\s*=\s*"([^"]*)"$/.exec(string(command[i + 1]));
      if (model) return model[1];
    }
  }
  return "";
}

async function readJob(directory, now, cutoff) {
  const info = await lstat(directory).catch(() => null);
  if (!info?.isDirectory() || !await isDirectPath(directory).catch(() => false)) return null;
  const meta = parseObject(await readJobFile(directory, "meta.json"));
  const report = parseObject(await readJobFile(directory, "report.json"));
  if (!meta && !report) return null;
  const fields = { ...report, ...meta };
  const recordedStart = Date.parse(fields.started_at);
  const start = Number.isFinite(recordedStart) ? recordedStart : info.birthtimeMs || info.mtimeMs;
  if (start < cutoff || start > now) return null;
  const finish = Date.parse(fields.finished_at);
  const status = string(meta?.status) || string(report?.status) ||
    (Number.isFinite(finish) ? (fields.exit_code === 0 ? "completed" : "failed") : "running");
  const explicitDuration = [meta?.duration_seconds, meta?.elapsed_seconds, report?.duration_seconds,
    report?.elapsed_seconds].find(nonnegative);
  const stats = readUsage(await readJobFile(directory, "events.jsonl"), meta ?? {}, report ?? {});
  return {
    session: string(meta?.session_id) || string(report?.session_id) || stats.session || Symbol(),
    model: string(meta?.model) || string(report?.model) || legacyModel(fields.command) || "default",
    project: string(fields.cwd_name) || path.win32.basename(string(fields.cwd)) || "unknown",
    date: new Date(start).toISOString().slice(0, 10),
    status,
    duration: explicitDuration ?? Math.max(0, ((Number.isFinite(finish) ? finish : now) - start) / 1000),
    input: stats.input,
    output: stats.output,
  };
}

function groupBy(jobs, field) {
  const groups = new Map();
  for (const job of jobs) {
    const key = job[field];
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(job);
  }
  return groups;
}

function summarize(jobs) {
  const totals = { completed: 0, failed: 0, duration: 0, input: 0, output: 0 };
  for (const job of jobs) {
    totals.completed += Number(job.status === "completed");
    totals.failed += Number(job.status === "failed");
    totals.duration += job.duration;
    totals.input += job.input;
    totals.output += job.output;
  }
  return totals;
}

function firstPassRate(sessionIds, allSessions) {
  let passed = 0;
  for (const id of sessionIds) {
    const rounds = allSessions.get(id);
    if (rounds.length === 1 && rounds[0].status === "completed") passed++;
  }
  return round(100 * passed / sessionIds.size, 1);
}

export async function getRoiAnalytics({ days = "7" } = {}, env = process.env) {
  if (!["7", "30", "all"].includes(days)) days = "7";
  const now = Date.now();
  const cutoff = days === "all" ? -Infinity : now - Number(days) * DAY_MS;
  const jobs = [];
  for (const root of jobRoots(env)) {
    if (!await isDirectPath(root).catch(() => false)) continue;
    const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const job = await readJob(path.join(root, entry.name), now, cutoff);
      if (job) jobs.push(job);
    }
  }

  if (!jobs.length) {
    return {
      available: false, days, total_jobs: 0, total_sessions: 0, first_pass_rate: null,
      avg_rework_rounds: 0, total_duration_seconds: 0, avg_duration_seconds: 0,
      total_input_tokens: 0, total_output_tokens: 0, by_model: [], by_project: [], recent_days: [],
    };
  }

  const sessions = groupBy(jobs, "session");
  const totals = summarize(jobs);
  const by_model = [...groupBy(jobs, "model")].map(([model, group]) => {
    const stats = summarize(group);
    return {
      model, jobs: group.length, completed: stats.completed,
      first_pass_rate: firstPassRate(new Set(group.map((job) => job.session)), sessions),
      avg_duration_seconds: round(stats.duration / group.length),
      input_tokens: stats.input, output_tokens: stats.output,
    };
  }).sort((a, b) => b.jobs - a.jobs || a.model.localeCompare(b.model));
  const by_project = [...groupBy(jobs, "project")].map(([project, group]) => {
    const stats = summarize(group);
    return { project, jobs: group.length, completed: stats.completed, total_tokens: stats.input + stats.output };
  }).sort((a, b) => b.jobs - a.jobs || a.project.localeCompare(b.project)).slice(0, 10);
  const recent_days = [...groupBy(jobs, "date")].map(([date, group]) => {
    const stats = summarize(group);
    return { date, jobs: group.length, tokens: stats.input + stats.output };
  }).sort((a, b) => a.date.localeCompare(b.date));

  return {
    available: true, days, total_jobs: jobs.length, completed_jobs: totals.completed,
    failed_jobs: totals.failed, total_sessions: sessions.size,
    first_pass_rate: firstPassRate(new Set(sessions.keys()), sessions),
    avg_rework_rounds: round(jobs.length / sessions.size - 1),
    total_duration_seconds: round(totals.duration), avg_duration_seconds: round(totals.duration / jobs.length),
    total_input_tokens: totals.input, total_output_tokens: totals.output, by_model, by_project, recent_days,
  };
}
