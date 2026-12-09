import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync,
  unlinkSync, writeFileSync } from "node:fs";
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

const validModel = (value) => /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value);
const standardEfforts = ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"];
const tomlInteger = /^(?:[+-]?(?:0|[1-9](?:_?\d)*)|0x[0-9a-fA-F](?:_?[0-9a-fA-F])*|0o[0-7](?:_?[0-7])*|0b[01](?:_?[01])*)$/;
const tomlFloat = /^[+-]?(?:inf|nan|(?:0|[1-9](?:_?\d)*)(?:\.\d(?:_?\d)*)?(?:[eE][+-]?\d(?:_?\d)*)?)$/;
const tomlDateTime = /^(?:(\d{4})-(\d{2})-(\d{2})(?:[Tt ](?=\d)|$))?(?:(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:[Zz]|[+-](\d{2}):(\d{2}))?)?$/;

function validTomlDateTime(value) {
  const match = tomlDateTime.exec(value);
  if (!match) return false;
  const [, year, month, day, hour, minute, second, offsetHours, offsetMinutes] = match;
  if (year) {
    const date = new Date(`${year}-${month}-${day}T00:00:00Z`);
    if (year === "0000" || date.getUTCMonth() + 1 !== Number(month) || date.getUTCDate() !== Number(day)) return false;
  }
  if (!hour) return Boolean(year);
  if (!year && /[Zz+-]/.test(value)) return false;
  return Number(hour) < 24 && Number(minute) < 60 && Number(second) < 60 &&
    (!offsetHours || (Number(offsetHours) < 24 && Number(offsetMinutes) < 60));
}

function codexHome(env) {
  const value = env.CODEX_HOME?.trim() || "~/.codex";
  const directory = path.resolve(/^~(?:$|[\\/])/.test(value) ? os.homedir() + value.slice(1) : value);
  return realpathSyncIfPresent(directory);
}

function realpathSyncIfPresent(directory) {
  try {
    return realpathSync(directory);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    const parent = path.dirname(directory);
    return parent === directory ? directory : path.join(realpathSyncIfPresent(parent), path.basename(directory));
  }
}

function readText(file, followLink = false) {
  try {
    if (followLink) {
      file = realpathSync(file);
      if (path.basename(file).toLowerCase() === "auth.json") return null;
    }
    const entry = lstatSync(file);
    if (!entry.isFile() || entry.nlink !== 1) return null;
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    const fd = openSync(file, flags);
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.nlink !== 1 || info.ino !== entry.ino || info.dev !== entry.dev) return null;
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(fd));
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

// Parse TOML syntax locally so the standalone sidecar only needs Node.
function parseConfig(text) {
  if (text === null) return null;
  text = text.replace(/\r\n/g, "\n");
  let position = 0;
  const defaults = { model: "", reasoning_effort: "" };
  const root = { kind: "table", children: new Map() };
  let section = root;
  const invalid = () => { throw new SyntaxError("Invalid Codex config.toml"); };
  const take = (pattern) => {
    pattern.lastIndex = position;
    const match = pattern.exec(text);
    if (!match) return null;
    position = pattern.lastIndex;
    return match[0];
  };
  const space = () => take(/[ \t]*/y);
  const comment = () => take(/#[^\n\r\x00-\x08\x0b-\x1f\x7f]*/y);
  function padding() {
    do {
      space();
      comment();
    } while (take(/\n/y));
  }

  function quoted(multiline) {
    const quote = text[position];
    const basic = quote === '"';
    const triple = multiline && text.startsWith(quote.repeat(3), position);
    const delimiter = quote.repeat(triple ? 3 : 1);
    position += delimiter.length;
    if (triple) take(/\n/y);
    let value = "";
    while (position < text.length) {
      if (text.startsWith(delimiter, position)) {
        position += delimiter.length;
        if (triple) {
          for (let n = 0; n < 2 && text[position] === quote; n++) value += text[position++];
        }
        return value;
      }
      const char = text[position++];
      if (basic && char === "\\") {
        if (triple && take(/[ \t]*\n[ \t\n]*/y)) continue;
        const escape = take(/[btnfr"\\]|u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}/y);
        if (!escape) invalid();
        if (escape.length === 1) {
          value += JSON.parse('"\\' + escape + '"');
        } else {
          const point = Number.parseInt(escape.slice(1), 16);
          if (point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff)) invalid();
          value += String.fromCodePoint(point);
        }
      } else {
        if ((char === "\n" && !triple) || /[\x00-\x08\x0b-\x1f\x7f]/.test(char)) invalid();
        value += char;
      }
    }
    invalid();
  }

  function keys() {
    const names = [];
    do {
      space();
      const name = ['"', "'"].includes(text[position]) ? quoted(false) : take(/[A-Za-z0-9_-]+/y);
      if (name === null) invalid();
      names.push(name);
      space();
    } while (take(/\./y));
    return names;
  }

  function parentFor(table, names, header) {
    for (const name of names) {
      if (!table.children.has(name)) {
        table.children.set(name, { kind: header ? "implicit" : "dotted", children: new Map() });
      }
      table = table.children.get(name);
      if (header && table.kind === "array") table = table.latest;
      if (!table.children) invalid();
      if (!header && table.kind === "table") invalid();
      if (!header && table.kind === "implicit") table.kind = "dotted";
    }
    return table;
  }

  function assignment(table) {
    const names = keys();
    const name = names.pop();
    const parent = parentFor(table, names, false);
    if (parent.children.has(name) || !take(/=/y)) invalid();
    space();
    const value = readValue();
    parent.children.set(name, { kind: "value" });
    if (parent === root && typeof value === "string") {
      if (name === "model") defaults.model = value;
      if (name === "model_reasoning_effort") defaults.reasoning_effort = value;
    }
  }

  function readValue() {
    if (['"', "'"].includes(text[position])) return quoted(true);
    if (take(/\[/y)) {
      padding();
      while (!take(/\]/y)) {
        readValue();
        padding();
        if (take(/\]/y)) break;
        if (!take(/,/y)) invalid();
        padding();
      }
      return;
    }
    if (take(/\{/y)) {
      const table = { children: new Map() };
      const start = position;
      space();
      if (!take(/\}/y)) {
        do {
          assignment(table);
          space();
        } while (take(/,/y));
        if (!take(/\}/y)) invalid();
      }
      if (text.slice(start, position).includes("\n")) invalid();
      return;
    }
    const scalar = take(/[^ \t\n,#\]}]+(?: (?=\d{2}:)[^ \t\n,#\]}]+)?/y);
    if (!scalar || !(scalar === "true" || scalar === "false" || tomlInteger.test(scalar) ||
      tomlFloat.test(scalar) || validTomlDateTime(scalar))) invalid();
  }

  try {
    for (padding(); position < text.length; padding()) {
      if (take(/\[/y)) {
        const array = Boolean(take(/\[/y));
        const names = keys();
        const name = names.pop();
        if (!(array ? take(/\]\]/y) : take(/\]/y))) invalid();
        const parent = parentFor(root, names, true);
        const previous = parent.children.get(name);
        section = { kind: "table", children: previous?.kind === "implicit" ? previous.children : new Map() };
        if (previous && previous.kind !== (array ? "array" : "implicit")) invalid();
        parent.children.set(name, array ? { kind: "array", latest: section } : section);
      } else {
        assignment(section);
      }
      space();
      comment();
      if (position < text.length && !take(/\n/y)) invalid();
    }
    return defaults;
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof RangeError)) throw error;
    return null;
  }
}

function modelState(env) {
  const directory = codexHome(env);
  const config = parseConfig(readText(path.join(directory, "config.toml"), true));
  const catalog = parseObject(readText(path.join(directory, "models_cache.json"), true))?.models;
  const catalogAvailable = Array.isArray(catalog) && catalog.length > 0 &&
    catalog.every((entry) => typeof entry?.slug === "string" && validModel(entry.slug));
  const cacheAvailable = config !== null && catalogAvailable;
  const known = new Map();
  const models = [];
  if (catalogAvailable) {
    for (const entry of catalog) {
      const levels = entry.supported_reasoning_levels;
      const model = {
        slug: entry.slug,
        display_name: str(entry.display_name) || entry.slug,
        default_reasoning_level: str(entry.default_reasoning_level),
        efforts: Array.isArray(levels) ? levels.map((level) => str(level?.effort)).filter(Boolean) : [],
      };
      known.set(model.slug, model.efforts);
      if (cacheAvailable && entry.visibility === "list") models.push(model);
    }
  }
  const file = path.join(directory, "orchestrator_prefs.json");
  const raw = parseObject(readText(file));
  const prefs = { model: str(raw?.model), reasoning_effort: str(raw?.reasoning_effort), updated_at: str(raw?.updated_at) };
  const configDefaults = config ?? { model: "", reasoning_effort: "" };
  return {
    file, known,
    info: {
      models, config_defaults: configDefaults, prefs,
      effective: {
        model: prefs.model || configDefaults.model,
        reasoning_effort: prefs.reasoning_effort || configDefaults.reasoning_effort,
      },
      cache_available: cacheAvailable,
    },
  };
}

export function getModelsInfo(env = process.env) {
  return modelState(env).info;
}

export class ModelPrefsError extends Error {}

function rejectPrefsLink(file) {
  try {
    if (lstatSync(file).isSymbolicLink()) throw new ModelPrefsError("orchestrator_prefs.json cannot be a symbolic link");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

export function saveModelPrefs(input, env = process.env) {
  if (!obj(input)) throw new ModelPrefsError("Preferences must be a JSON object");
  const { file, known, info } = modelState(env);
  const { prefs, config_defaults: defaults } = info;
  const model = Object.hasOwn(input, "model") ? input.model : prefs.model;
  const hasEffort = Object.hasOwn(input, "reasoning_effort");
  let effort = hasEffort ? input.reasoning_effort : prefs.reasoning_effort;
  if (typeof model !== "string" || (model && !validModel(model))) {
    throw new ModelPrefsError("Invalid model slug");
  }
  if (model && known.size && !known.has(model)) throw new ModelPrefsError(`Unknown model: ${model}`);
  const efforts = known.size ? known.get(model || defaults.model) ?? [] : standardEfforts;
  if (effort && !efforts.includes(effort) && !hasEffort && model !== prefs.model) effort = "";
  if (hasEffort && (typeof effort !== "string" || (effort && !efforts.includes(effort)))) {
    throw new ModelPrefsError("Unsupported reasoning_effort for the selected model");
  }
  const updated = { model, reasoning_effort: effort, updated_at: new Date().toISOString().replace(/\.\d+Z$/, "+00:00") };
  rejectPrefsLink(file);
  mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  const fd = openSync(temporary, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, JSON.stringify(updated, null, 2) + "\n", "utf8");
    } finally {
      closeSync(fd);
    }
    rejectPrefsLink(file);
    renameSync(temporary, file);
  } finally {
    try {
      unlinkSync(temporary);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  return getModelsInfo(env);
}

function commandModel(command) {
  let model = "";
  let effort = "";
  if (Array.isArray(command)) {
    for (let i = 0; i < command.length - 1; i++) {
      if (command[i] === "-m") model = str(command[++i]);
      else if (command[i] === "-c") {
        const match = /^model_reasoning_effort\s*=\s*"([^"]*)"$/.exec(str(command[++i]));
        if (match) effort = match[1];
      }
    }
  }
  return { model, effort };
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
  const legacy = commandModel(meta.command);
  const summary = {
    job_id: job.id,
    title: promptTitle(prompt, job.id),
    status,
    mode: meta.mode === "resume" ? "resume" : "exec",
    model: (str(meta.model) || legacy.model) || null,
    reasoning_effort: (str(meta.reasoning_effort) || legacy.effort) || null,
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
