import { constants } from "node:fs";
import { lstat, open, readdir, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const allowedFiles = new Set([
  "meta.json", "prompt.txt", "events.jsonl", "progress.md", "report.json", "stderr.log",
]);
const eventTypes = new Set([
  "thread.started", "agent_message", "web_search", "mcp_tool_call",
  "command_execution", "file_change", "error", "turn.completed",
]);
const validId = (id) => typeof id === "string" && /^[a-zA-Z0-9]/.test(id) && !/[^a-zA-Z0-9_-]/.test(id);
const pathKey = (p) => process.platform === "win32" ? p.toLowerCase() : p;
const str = (value) => typeof value === "string" ? value : "";
const obj = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const timestamp = (value) => Date.parse(value) || 0;

async function findWorkspace(start) {
  for (let dir = path.resolve(start); ; dir = path.dirname(dir)) {
    const [jobs, git] = await Promise.all([
      stat(path.join(dir, ".codex", "jobs")).catch(() => null),
      stat(path.join(dir, ".git")).catch(() => null),
    ]);
    if (jobs?.isDirectory() || git) return dir;
    if (dir === path.dirname(dir)) return null;
  }
}

function configuredDirs(value) {
  return (value || "").split(path.delimiter).flatMap((entry) => {
    entry = entry.trim();
    if (!entry) return [];
    const pair = /^([^=\\/]+)=(.+)$/.exec(entry);
    const dir = (pair ? pair[2] : entry).trim();
    return dir ? [{ source: pair?.[1].trim() || "自定义", dir: path.resolve(dir) }] : [];
  });
}

export async function discoverJobDirs(env = process.env) {
  const override = configuredDirs(env.CODEX_HISTORY_JOB_DIRS);
  const dirs = override.length ? override : [{ source: "全局", dir: path.join(os.homedir(), ".codex", "orchestrator_jobs") }];
  if (!override.length) {
    const workspace = await findWorkspace(here) || await findWorkspace(process.cwd());
    if (workspace) dirs.push({ source: "工作区", dir: path.join(workspace, ".codex", "jobs") });
  }
  return dirs.concat(configuredDirs(env.CODEX_HISTORY_EXTRA_DIRS));
}

async function indexJobs(env) {
  const index = new Map();
  const visited = new Set();
  for (const { dir, source } of await discoverJobDirs(env)) {
    const root = await realpath(dir).catch(() => null);
    if (!root || visited.has(pathKey(root))) continue;
    visited.add(pathKey(root));
    const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const id = entry.name;
      if (!entry.isDirectory() || !validId(id) || index.has(id)) continue;
      const directory = path.join(root, id);
      const resolved = await realpath(directory).catch(() => null);
      if (resolved && pathKey(resolved) === pathKey(directory)) {
        index.set(id, { directory, source, id });
      }
    }
  }
  return index;
}

async function readJobFile(job, filename, tailBytes) {
  if (!allowedFiles.has(filename)) return "";
  const file = path.join(job.directory, filename);
  try {
    const entry = await lstat(file);
    if (!entry.isFile() || entry.nlink !== 1 || pathKey(await realpath(file)) !== pathKey(file)) return "";
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    const handle = await open(file, flags);
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.nlink !== 1 || info.ino !== entry.ino || info.dev !== entry.dev) return "";
      if (!tailBytes) return await handle.readFile({ encoding: "utf8" });
      const length = Math.min(info.size, tailBytes);
      const data = Buffer.alloc(length);
      const { bytesRead } = await handle.read(data, 0, length, info.size - length);
      return data.subarray(0, bytesRead).toString("utf8");
    } finally {
      await handle.close();
    }
  } catch {
    // A running job can still be creating or replacing this file.
    return "";
  }
}

function parseObject(text) {
  try {
    const value = JSON.parse(text);
    return obj(value) ? value : null;
  } catch {
    return null;
  }
}

function parseEvents(text, collectTimeline) {
  const timeline = [];
  const itemPositions = new Map();
  const tokenUsage = { input_tokens: 0, output_tokens: 0 };
  let count = 0;
  let sessionId = "";

  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const raw = parseObject(line);
    if (typeof raw?.type !== "string" || !raw.type) continue;
    count++;
    if (raw.type === "thread.started") {
      sessionId = str(raw.thread_id) || str(raw.session_id) || str(raw.threadId)
        || str(raw.sessionId) || str(raw.thread?.id) || sessionId;
    }
    if (raw.type === "turn.completed") {
      const usage = obj(raw.usage) ? raw.usage : raw;
      for (const key of Object.keys(tokenUsage)) {
        if (Number.isFinite(usage[key])) tokenUsage[key] += usage[key];
      }
    }
    if (!collectTimeline) continue;
    const item = raw.type.startsWith("item.") && obj(raw.item) ? raw.item : null;
    const data = item ?? raw;
    const type = raw.type === "turn.failed" ? "error" : data.type;
    if (!eventTypes.has(type)) continue;
    const event = { ...data, type, timestamp: raw.timestamp ?? data.timestamp ?? null };
    if (item && typeof item.id === "string") {
      const position = itemPositions.get(item.id);
      if (position !== undefined) {
        const prior = timeline[position];
        timeline[position] = { ...prior, ...event, timestamp: event.timestamp ?? prior.timestamp };
        continue;
      }
      itemPositions.set(item.id, timeline.length);
    }
    timeline.push(event);
  }
  return { timeline, tokenUsage, count, sessionId };
}

function promptTitle(prompt, fallback) {
  for (const line of prompt.split("\n")) {
    const title = line.trim().replace(/^#{1,6}\s+/, "").trim();
    if (title && !/^(?:[`~]{3}|<!--|[-*_]{3,}$)/.test(title)) return title;
  }
  return fallback;
}

async function readJob(job, details = false) {
  const [metaRaw, prompt, eventsRaw] = await Promise.all([
    readJobFile(job, "meta.json"),
    readJobFile(job, "prompt.txt"),
    readJobFile(job, "events.jsonl"),
  ]);
  const meta = parseObject(metaRaw) ?? {};
  const events = parseEvents(eventsRaw, details);
  const reportRaw = details || !meta.status ? await readJobFile(job, "report.json") : "";
  const report = parseObject(reportRaw);
  const startedAt = str(meta.started_at) ||
    (await stat(job.directory).catch(() => null))?.birthtime.toISOString() || null;
  const finishedAt = str(meta.finished_at) || null;
  const status = str(meta.status) || str(report?.status) ||
    (finishedAt ? (meta.exit_code === 0 ? "completed" : "failed") : "running");
  const start = timestamp(startedAt);
  const duration = start ? Math.max(0, ((timestamp(finishedAt) || Date.now()) - start) / 1000) : null;
  const cwd = str(meta.cwd);
  const summary = {
    job_id: job.id,
    title: promptTitle(prompt, job.id),
    status,
    mode: meta.mode === "resume" ? "resume" : "exec",
    started_at: startedAt,
    finished_at: finishedAt,
    duration_seconds: duration,
    cwd,
    cwd_name: path.win32.basename(cwd) || cwd,
    source: job.source,
    session_id: str(meta.session_id) || events.sessionId || null,
    event_count: events.count,
    token_usage: events.tokenUsage,
  };
  if (!details) return { summary };

  const [progress, stderr] = await Promise.all([
    readJobFile(job, "progress.md"),
    readJobFile(job, "stderr.log", 8192),
  ]);
  return { summary, meta, prompt, events: events.timeline, report, report_raw: reportRaw,
    progress_md: progress, stderr_tail: stderr };
}

function chronological(a, b) {
  return timestamp(a.started_at) - timestamp(b.started_at) || a.job_id.localeCompare(b.job_id);
}

async function readIndex(index, detailId) {
  const jobs = [];
  const entries = [...index.values()];
  // Bound concurrent file handles when scanning large archives.
  for (let i = 0; i < entries.length; i += 16) {
    jobs.push(...await Promise.all(entries.slice(i, i + 16).map((job) => readJob(job, job.id === detailId))));
  }
  const counts = new Map();
  for (const { summary: { session_id: sid } } of jobs) {
    if (sid) counts.set(sid, (counts.get(sid) ?? 0) + 1);
  }
  for (const { summary } of jobs) {
    summary.session_turn_count = counts.get(summary.session_id) ?? 1;
  }
  return jobs;
}

export function filterJobs(jobs, { q = "", status = "" } = {}) {
  const query = str(q).trim().toLowerCase();
  return jobs.filter((job) =>
    (!status || job.status === status) &&
    [job.job_id, job.title, job.cwd, job.source, job.session_id].some((value) =>
      str(value).toLowerCase().includes(query))
  );
}

export async function listJobs(filters, env = process.env) {
  const jobs = await readIndex(await indexJobs(env));
  const summaries = jobs.map(({ summary }) => summary).sort((a, b) => chronological(b, a));
  return filterJobs(summaries, filters);
}

export async function getJob(id, env = process.env) {
  if (!validId(id)) return null;
  const index = await indexJobs(env);
  if (!index.has(id)) return null;
  const jobs = await readIndex(index, id);
  const detail = jobs.find(({ summary }) => summary.job_id === id);
  const sid = detail.summary.session_id;
  const relatedJobs = sid
    ? jobs.map(({ summary }) => summary).filter((summary) => summary.session_id === sid).sort(chronological)
    : [detail.summary];
  return { ...detail, related_jobs: relatedJobs };
}
