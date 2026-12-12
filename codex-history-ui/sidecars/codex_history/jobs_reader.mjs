import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync,
  unlinkSync, writeFileSync } from "node:fs";
import { lstat, open, readdir, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const allowedFiles = new Set([
  "meta.json", "prompt.txt", "events.jsonl", "progress.md", "report.json", "stderr.log",
  "diff.patch", "diff_stat.json", "swarm.json", "board.jsonl",
]);
const diffLimit = 200 * 1024;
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
  const dirs = override.length ? override : [{ source: "全局", dir: path.join(codexHome(env), "orchestrator_jobs") }];
  if (!override.length) {
    if (env.CODEX_JOBS_ROOT?.trim()) dirs.push({ source: "MCP", dir: path.resolve(env.CODEX_JOBS_ROOT.trim()) });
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
      if (!entry.isDirectory() || id === "swarms" || !validId(id) || index.has(id)) continue;
      const directory = path.join(root, id);
      const resolved = await realpath(directory).catch(() => null);
      if (resolved && pathKey(resolved) === pathKey(directory)) {
        index.set(id, { directory, source, id });
      }
    }
  }
  return index;
}

async function readJobFile(job, filename, tailBytes, headBytes) {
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
      if (!tailBytes && !headBytes) return await handle.readFile({ encoding: "utf8" });
      const length = Math.min(info.size, tailBytes ?? headBytes);
      const data = Buffer.alloc(length);
      const { bytesRead } = await handle.read(data, 0, length, tailBytes ? info.size - length : 0);
      if (headBytes) return { data: data.subarray(0, bytesRead), truncated: info.size > bytesRead };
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
  if (raw) prefs.auto_downgrade = raw.auto_downgrade === true;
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
  const { info } = modelState(env);
  const snapshot = parseObject(readText(path.join(codexHome(env), "quota_snapshot.json")));
  if (snapshot) info.prefs.auto_downgrade ??= false;
  const percent = (value) => Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;
  const remaining5h = percent(snapshot?.five_hour_remaining_percent ?? snapshot?.remaining_5h);
  const remainingWeek = percent(snapshot?.weekly_remaining_percent ?? snapshot?.remaining_week);
  if ((remaining5h ?? 100) < 15 || (remainingWeek ?? 100) < 10) {
    info.quota_advisory = {
      remaining_5h: remaining5h, remaining_week: remainingWeek, recommended_reasoning_effort: "medium",
    };
  }
  return info;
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
  const autoDowngrade = Object.hasOwn(input, "auto_downgrade") ? input.auto_downgrade : prefs.auto_downgrade;
  if (Object.hasOwn(input, "auto_downgrade") && typeof autoDowngrade !== "boolean") {
    throw new ModelPrefsError("auto_downgrade must be a boolean");
  }
  updated.auto_downgrade = autoDowngrade ?? false;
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

const genericTitle = /^(?:任务目标|任务概述|任务|目标|背景|任务背景|项目背景|上下文|实现要求|要求|约束|验收(?:标准|命令)?|交付(?:物|要求)?|task(?: objective| goal)?|goal|objective|background|context|requirements|constraints|acceptance criteria|deliverables)(?:\s*[（(](.*)[）)])?\s*[:：]?$/i;
const systemTitle = /^(?:guardian review|new (?:chat|thread|session|conversation)|untitled(?: (?:thread|session|conversation))?|新对话|未命名(?:会话|对话)?)$/i;
// Keep prompts searchable without adding them to serialized summaries.
const jobPrompts = new WeakMap();
let sessionTitleCache;

function sessionTitles(env) {
  try {
    const file = path.join(codexHome(env), "session_index.jsonl");
    const entry = lstatSync(file);
    if (!entry.isFile() || entry.nlink !== 1) return new Map();
    const { mtimeMs, size } = entry;
    if (sessionTitleCache?.file === file && sessionTitleCache.mtimeMs === mtimeMs && sessionTitleCache.size === size) {
      return sessionTitleCache.titles;
    }
    const titles = new Map();
    const text = readText(file);
    if (text === null) return titles;
    for (const line of text.split("\n")) {
      const row = parseObject(line);
      const id = str(row?.id);
      if (!id) continue;
      const title = str(row.thread_name).trim();
      const generic = genericTitle.exec(title);
      if (title && !systemTitle.test(title) && (!generic || generic[1]?.trim())) titles.set(id, title);
      else titles.delete(id);
    }
    sessionTitleCache = { file, mtimeMs, size, titles };
    return titles;
  } catch {
    sessionTitleCache = undefined;
    return new Map();
  }
}

function promptTitle(prompt, fallback) {
  for (const line of prompt.split("\n")) {
    const heading = line.trim().replace(/^#{1,6}\s*/, "").replace(/\s+#+$/, "");
    if (/^(?:`{3,}|~{3,}|<!--)/.test(heading)) continue;
    const candidate = heading.replace(/^(?:[-+*>]\s+|\d+[.)]\s+|\d+[、．）]\s*)+/, "")
      .replace(/\*\*|`/g, "").trim();
    const generic = genericTitle.exec(candidate);
    const title = (generic ? generic[1] ?? "" : candidate).trim();
    if (!/[\p{L}\p{N}]/u.test(title)) continue;
    const characters = Array.from(title);
    return characters.length > 40 ? `${characters.slice(0, 40).join("").trimEnd()}…` : title;
  }
  return fallback;
}

async function readJob(job, details = false, titles) {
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
  const sessionId = str(meta.session_id) || events.sessionId || null;
  const summary = {
    job_id: job.id,
    title: titles?.get(sessionId) || promptTitle(prompt, job.id),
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
    session_id: sessionId,
    event_count: events.count,
    token_usage: events.tokenUsage,
  };
  jobPrompts.set(summary, prompt);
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

async function readIndex(index, titles, detailId) {
  const jobs = [];
  const entries = [...index.values()];
  // Bound concurrent file handles when scanning large archives.
  for (let i = 0; i < entries.length; i += 16) {
    jobs.push(...await Promise.all(entries.slice(i, i + 16).map((job) => readJob(job, job.id === detailId, titles))));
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
    [job.job_id, job.title, job.cwd, job.source, job.session_id, jobPrompts.get(job)].some((value) =>
      str(value).toLowerCase().includes(query))
  );
}

export async function listJobs(filters, env = process.env) {
  const jobs = await readIndex(await indexJobs(env), sessionTitles(env));
  const summaries = jobs.map(({ summary }) => summary).sort((a, b) => chronological(b, a));
  return filterJobs(summaries, filters);
}

export async function getJob(id, env = process.env) {
  if (!validId(id)) return null;
  const index = await indexJobs(env);
  if (!index.has(id)) return null;
  const jobs = await readIndex(index, sessionTitles(env), id);
  const detail = jobs.find(({ summary }) => summary.job_id === id);
  const sid = detail.summary.session_id;
  const relatedJobs = sid
    ? jobs.map(({ summary }) => summary).filter((summary) => summary.session_id === sid).sort(chronological)
    : [detail.summary];
  return { ...detail, related_jobs: relatedJobs };
}

export class HistoryApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function jobEntry(id, env) {
  const job = validId(id) ? (await indexJobs(env)).get(id) : null;
  if (!job) throw new HistoryApiError(404, "找不到该任务");
  return job;
}

async function plainDirectory(directory) {
  const entry = await lstat(directory).catch(() => null);
  return entry?.isDirectory() && pathKey(await realpath(directory).catch(() => "")) === pathKey(directory);
}

async function orchestratorScript(env) {
  if (str(env.CODEX_ORCHESTRATOR_SERVER).trim()) return path.resolve(env.CODEX_ORCHESTRATOR_SERVER.trim());
  for (let directory = here; ; directory = path.dirname(directory)) {
    const candidates = [
      path.join(directory, "server", "codex_async_mcp.py"),
      path.join(directory, ".agents", "plugins", "codex-orchestrator", "server", "codex_async_mcp.py"),
    ];
    for (const file of candidates) {
      if ((await stat(path.join(path.dirname(file), "swarm_board.py")).catch(() => null))?.isFile() &&
          (await stat(file).catch(() => null))?.isFile()) return file;
    }
    if (directory === path.dirname(directory)) break;
  }
  throw new HistoryApiError(503, "找不到支持安全操作的 Codex Orchestrator 后端");
}

async function runOrchestrator(operation, input, env) {
  const script = await orchestratorScript(env);
  return new Promise((resolve, reject) => {
    const detached = operation === "rework";
    const child = spawn(env.CODEX_ORCHESTRATOR_PYTHON || "python",
      ["-u", script, "--sidecar", operation], {
        env, detached, windowsHide: true, stdio: ["pipe", "pipe", "ignore"],
      });
    const lines = [];
    let bytes = 0;
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (detached && !error) {
        child.stdout.destroy();
        child.unref();
      }
      if (error) reject(error);
      else resolve(value);
    };
    const timer = detached ? setTimeout(() => {
      child.kill();
      finish(new HistoryApiError(504, "Codex Orchestrator 操作超时"));
    }, 120000) : null;
    child.on("error", (error) => finish(new HistoryApiError(503, error.message)));
    child.on("close", () => finish(new HistoryApiError(503, "Codex Orchestrator 未返回操作结果")));
    child.stdin.on("error", () => {}); // The close event reports early child exit.
    child.stdout.on("data", (chunk) => {
      const newline = chunk.indexOf(10);
      const part = newline < 0 ? chunk : chunk.subarray(0, newline);
      bytes += part.length;
      if (bytes > 8 * 1024 * 1024) {
        child.kill();
        finish(new HistoryApiError(502, "Codex Orchestrator 返回内容过大"));
        return;
      }
      lines.push(part);
      if (newline < 0) return;
      const result = parseObject(Buffer.concat(lines, bytes).toString("utf8"));
      finish(result ? null : new HistoryApiError(502, "Codex Orchestrator 返回的 JSON 无效"), result);
    });
    child.stdin.end(JSON.stringify(input), "utf8");
  }).then((result) => {
    if (result.error) throw new HistoryApiError(result.status || 500, result.error);
    return result;
  });
}

function gitRead(cwd, args, env, limit = diffLimit) {
  if (!cwd || !path.isAbsolute(cwd)) return Promise.resolve(null);
  return new Promise((resolve) => {
    const child = spawn("git", ["-c", "core.quotePath=false", ...args], {
      cwd, env: { ...env, GIT_OPTIONAL_LOCKS: "0" }, windowsHide: true, stdio: ["ignore", "pipe", "ignore"],
    });
    const chunks = [];
    let size = 0;
    let truncated = false;
    const timer = setTimeout(() => child.kill(), 10000);
    child.stdout.on("data", (chunk) => {
      const part = chunk.subarray(0, Math.max(0, limit - size));
      size += part.length;
      if (part.length) chunks.push(part);
      truncated ||= part.length !== chunk.length;
    });
    child.on("error", () => {
      clearTimeout(timer);
      resolve(null);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve(code === 0 ? { data: Buffer.concat(chunks, size), truncated } : null);
    });
  });
}

const diffText = (value) => value ? new TextDecoder().decode(value.data, { stream: value.truncated }) : "";
const strings = (value) => Array.isArray(value) && value.every((item) => typeof item === "string");
const oid = (value) => typeof value === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);

function reportChecks(meta, report) {
  const arrayKeys = ["changed_files", "commands_run", "blockers", "questions_for_user"];
  return {
    exit_ok: meta.exit_code === 0,
    report_valid: !!report && Object.keys(report).length === 7 &&
      ["completed", "blocked", "needs_clarification"].includes(report.status) &&
      typeof report.summary === "string" && typeof report.test_passed === "boolean" &&
      arrayKeys.every((key) => strings(report[key])),
    test_passed: report?.test_passed === true,
    has_commands: strings(report?.commands_run) && report.commands_run.some((command) => command.trim()),
  };
}

async function readDiff(job, meta, report, env, preflight) {
  const [statsRaw, saved] = await Promise.all([
    readJobFile(job, "diff_stat.json"), readJobFile(job, "diff.patch", undefined, diffLimit),
  ]);
  const snapshot = parseObject(statsRaw);
  let base = snapshot?.base_head ?? meta.base_head;
  let diff = saved || null;
  let statText = str(snapshot?.diff_stat);
  let untracked = strings(snapshot?.untracked_files) ? snapshot.untracked_files : [];
  if (!diff) {
    if (!oid(base)) base = diffText(await gitRead(meta.cwd, ["rev-parse", "--verify", "HEAD"], env)).trim();
    if (oid(base)) {
      const settings = ["diff", "--no-color", "--no-ext-diff", "--no-textconv"];
      const [working, stats, files] = await Promise.all([
        gitRead(meta.cwd, [...settings, base, "--"], env),
        gitRead(meta.cwd, [...settings, "--stat", base, "--"], env),
        gitRead(meta.cwd, ["ls-files", "--others", "--exclude-standard", "-z"], env),
      ]);
      diff = working;
      statText = diffText(stats).trim();
      untracked = diffText(files).split("\0").filter(Boolean);
    }
  }
  let canRollback = false;
  let note = str(meta.snapshot_error) ||
    (saved ? "任务未完成或没有可回滚的差异" : "未保存任务快照，当前差异仅供查看");
  if (preflight && saved?.data?.length && meta.status !== "running") {
    try {
      const check = await runOrchestrator("rollback", { directory: job.directory, dry_run: true }, env);
      canRollback = check.can_rollback === true;
      note = check.message;
    } catch (error) {
      note = error.message;
    }
  }
  const display = Buffer.from(diffText(diff), "utf8");
  const truncated = !!diff?.truncated || display.length > diffLimit;
  return {
    available: !!diff, base_head: oid(base) ? base : null, diff_stat: statText,
    diff_text: diffText({ data: display.subarray(0, diffLimit), truncated }),
    truncated, untracked_files: untracked, can_rollback: canRollback,
    rollback_note: note, l1_checks: reportChecks(meta, report),
  };
}

export async function getDiff(id, env = process.env) {
  const job = await jobEntry(id, env);
  const [meta, report] = await Promise.all([readJobFile(job, "meta.json"), readJobFile(job, "report.json")]);
  return readDiff(job, parseObject(meta) ?? {}, parseObject(report), env, true);
}

function mutationOptions(input) {
  if (!obj(input)) throw new HistoryApiError(400, "请求体必须是 JSON 对象");
  const { dry_run: dryRun = true, confirm = false } = input;
  if (typeof dryRun !== "boolean" || typeof confirm !== "boolean") {
    throw new HistoryApiError(400, "dry_run 与 confirm 必须为布尔值");
  }
  if (!dryRun && !confirm) throw new HistoryApiError(400, "执行操作需要 confirm: true");
  return dryRun;
}

export async function rollback(input, env = process.env) {
  const dryRun = mutationOptions(input);
  const job = await jobEntry(input.job_id, env);
  return runOrchestrator("rollback", { directory: job.directory, dry_run: dryRun }, env);
}

export async function rework(input, env = process.env) {
  if (!obj(input) || !str(input.note).trim()) throw new HistoryApiError(400, "返工批注不能为空");
  const job = await jobEntry(input.job_id, env);
  const meta = parseObject(await readJobFile(job, "meta.json"));
  if (!str(meta?.session_id).trim()) throw new HistoryApiError(400, "该任务缺少 session_id");
  return runOrchestrator("rework", { directory: job.directory, note: input.note.trim() }, env);
}

export async function getPrSummary(id, env = process.env, lang = "zh") {
  const label = (zh, en) => lang === "en" ? en : zh;
  const job = await jobEntry(id, env);
  const [{ summary, meta, report }, stats] = await Promise.all([
    readJob(job, true), readJobFile(job, "diff_stat.json"),
  ]);
  const diff = await readDiff(job, meta, report, env, false);
  const lines = (items) => strings(items) && items.length ? items.map((item) => `- ${item}`).join("\n") : label("无", "None");
  const snapshotFiles = parseObject(stats)?.files;
  const changedFiles = strings(report?.changed_files) ? report.changed_files :
    Array.isArray(snapshotFiles) ? snapshotFiles.map((entry) => str(entry?.path)).filter(Boolean) : [];
  return { markdown: [
    `# ${summary.title}`, str(report?.summary) || label("任务没有结构化摘要。", "No structured summary."),
    `${label("模型 / 推理强度：", "Model / effort: ")}${summary.model || label("未知", "Unknown")} / ${summary.reasoning_effort || label("未知", "Unknown")}`,
    `## ${label("改动文件", "Changed files")}\n\n${lines(changedFiles)}`,
    `## ${label("已执行的验收命令", "Verification commands")}\n\n${lines(report?.commands_run)}`,
    `## ${label("Diff 概览", "Diff overview")}\n\n${diff.diff_stat ? diff.diff_stat.split("\n").map((line) => `    ${line}`).join("\n") : label("无统计", "No stats")}`,
  ].join("\n\n") + "\n" };
}

async function swarmEntries(env, id) {
  const swarms = new Map();
  for (const { dir } of await discoverJobDirs(env)) {
    const jobsRoot = await realpath(dir).catch(() => null);
    if (!jobsRoot) continue;
    const root = path.join(jobsRoot, "swarms");
    if (!await plainDirectory(root)) continue;
    const entries = id ? [id] : await readdir(root).catch(() => []);
    for (const name of entries) {
      if (!validId(name) || swarms.has(name)) continue;
      const directory = path.join(root, name);
      if (!await plainDirectory(directory)) continue;
      const state = parseObject(await readJobFile({ directory }, "swarm.json"));
      if (state?.swarm_id === name && Array.isArray(state.workers)) swarms.set(name, { directory, jobsRoot, state });
    }
  }
  return swarms;
}

async function swarmEntry(id, env) {
  const swarm = validId(id) ? (await swarmEntries(env, id)).get(id) : null;
  if (!swarm) throw new HistoryApiError(404, "找不到该 Swarm");
  return swarm;
}

async function swarmWorkers(swarm, details) {
  return Promise.all(swarm.state.workers.filter(obj).map(async (worker) => {
    if (!validId(worker.job_id)) return worker;
    const directory = path.join(swarm.jobsRoot, worker.job_id);
    if (!await plainDirectory(directory)) return worker;
    const entry = { directory, id: worker.job_id, source: "Swarm" };
    if (!details) {
      const meta = parseObject(await readJobFile(entry, "meta.json"));
      return { ...worker, status: str(meta?.status) || worker.status };
    }
    const [{ summary }, stats] = await Promise.all([
      readJob(entry), readJobFile(entry, "diff_stat.json"),
    ]);
    const diff = parseObject(stats);
    return {
      ...worker, ...summary, diff_stat: str(diff?.diff_stat), diff_files: diff?.files ?? [],
      model: summary.model ?? worker.model, reasoning_effort: summary.reasoning_effort ?? worker.reasoning_effort,
    };
  }));
}

export async function listSwarms(env = process.env) {
  const swarms = await swarmEntries(env);
  const summaries = await Promise.all([...swarms.values()].map(async (swarm) => {
    const workers = await swarmWorkers(swarm, false);
    const { swarm_id, goal, cwd, base_head, created_at } = swarm.state;
    return { swarm_id, goal, cwd, base_head, created_at, worker_count: workers.length,
      running_workers: workers.filter((worker) => worker.status === "running").length };
  }));
  return summaries.sort((a, b) => timestamp(b.created_at) - timestamp(a.created_at));
}

export async function getSwarm(id, env = process.env) {
  const swarm = await swarmEntry(id, env);
  const board = path.join(swarm.directory, "board");
  const input = await plainDirectory(board) ? await readJobFile({ directory: board }, "board.jsonl") : "";
  return { ...swarm.state, workers: await swarmWorkers(swarm, true),
    board_messages: input.split("\n").map(parseObject).filter(Boolean) };
}

export async function postSwarm(input, env = process.env) {
  if (!obj(input) || !str(input.text).trim()) throw new HistoryApiError(400, "留言不能为空");
  const swarm = await swarmEntry(input.swarm_id, env);
  const { text, to = "all", kind = "update" } = input;
  return runOrchestrator("swarm-post", { directory: swarm.directory, text, to, kind }, env);
}

export async function mergeSwarm(input, env = process.env) {
  const dryRun = mutationOptions(input);
  const swarm = await swarmEntry(input.swarm_id, env);
  return runOrchestrator("swarm-merge", { directory: swarm.directory, dry_run: dryRun, workers: input.workers }, env);
}
