import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { link, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { discoverJobDirs, getJob, listJobs } from "../jobs_reader.mjs";
import { createStandaloneServer, isMainEntryModule } from "../main.mjs";

const initial = "20261209-003146-d855d4";
const followup = "20261209-033146-ad854d";
const ongoing = "20261209-043146-a4cd11";
const incomplete = "20261209-043147-b4cd11";
const session = "thread-1";
const previousEnv = process.env.CODEX_HISTORY_JOB_DIRS;
const previousExtra = process.env.CODEX_HISTORY_EXTRA_DIRS;
let fixture;
let globalDir;
let workspaceDir;
let extraDir;
let env;

async function writeJob(root, id, files) {
  const job = path.join(root, id);
  await mkdir(job, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    await writeFile(path.join(job, name), content, "utf8");
  }
  return job;
}

const jsonLines = (...events) => events.map((event) => JSON.stringify(event)).join("\n");
const completion = { type: "turn.completed", usage: { input_tokens: 30, output_tokens: 18 } };

before(async () => {
  fixture = await mkdtemp(path.join(os.tmpdir(), "codex-history-"));
  globalDir = path.join(fixture, "global");
  workspaceDir = path.join(fixture, "workspace");
  extraDir = path.join(fixture, "extra");
  env = {
    CODEX_HISTORY_JOB_DIRS: `全局=${globalDir}${path.delimiter}工作区=${workspaceDir}`,
    CODEX_HISTORY_EXTRA_DIRS: extraDir,
  };
  await writeJob(workspaceDir, initial, {
    "meta.json": JSON.stringify({ started_at: "2026-12-09T00:31:46+08:00", finished_at: "2026-12-09T00:32:03+08:00",
      status: "completed", mode: "exec", cwd: "/work/chat" }),
    "prompt.txt": "\n## 搜索 回放\n完整任务书",
    "events.jsonl": jsonLines(
      { type: "thread.started", thread_id: session },
      { type: "item.started", item: { id: "c1", type: "command_execution", command: "node --test", exit_code: null } },
      { type: "item.completed", item: { id: "a1", type: "agent_message", text: "<script>example</script>" } },
      { type: "item.completed", item: { id: "c1", type: "command_execution", exit_code: 0 } },
      { type: "item.completed", item: { type: "web_search", query: "test" } },
      { type: "item.completed", item: { type: "mcp_tool_call", server: "example", tool: "read" } },
      { type: "item.completed", item: { type: "file_change", changes: [{ kind: "add", path: "x" }] } },
      { type: "error", message: "Reconnecting" },
      completion,
    ),
    "report.json": '{"status":"completed","test_passed":true}',
  });
  await writeJob(globalDir, followup, {
    "meta.json": JSON.stringify({ started_at: "2026-12-09T03:31:46+08:00", status: "failed", mode: "resume",
      session_id: session, cwd: "X:\\work\\chat" }),
    "prompt.txt": "# 接续检查",
    "report.json": '{"status":',
  });
  const runningDir = await writeJob(workspaceDir, ongoing, {
    "meta.json": JSON.stringify({ started_at: "2026-12-09T04:31:46+08:00", status: "running" }),
    "events.jsonl": jsonLines({ type: 1 }, completion) + '\n{"type":"item.completed","item":',
    "progress.md": "# Running",
    "stderr.log": "old line\n" + "x".repeat(8192),
    "auth.json": '{"secret":"never read"}',
  });
  // Even a whitelisted name must never expose a hard link to a credentials file.
  await link(path.join(runningDir, "auth.json"), path.join(runningDir, "prompt.txt"));
  await writeJob(extraDir, incomplete, {
    "meta.json": '{"job_id":',
    "events.jsonl": jsonLines({ type: "thread.started", thread_id: "independent" }),
    "prompt.txt": "启动中",
  });
});

after(async () => {
  if (previousEnv === undefined) delete process.env.CODEX_HISTORY_JOB_DIRS;
  else process.env.CODEX_HISTORY_JOB_DIRS = previousEnv;
  if (previousExtra === undefined) delete process.env.CODEX_HISTORY_EXTRA_DIRS;
  else process.env.CODEX_HISTORY_EXTRA_DIRS = previousExtra;
  if (fixture) await rm(fixture, { recursive: true, force: true });
});

test("scans overrides and extra directories, labels sources and sorts by start time", async () => {
  const dirs = await discoverJobDirs(env);
  assert.deepEqual(dirs.map(({ source }) => source), ["全局", "工作区", "自定义"]);
  const defaults = await discoverJobDirs({});
  assert.ok(defaults.some(({ dir, source }) => source === "全局" && dir === path.join(os.homedir(), ".codex", "orchestrator_jobs")));
  const jobs = await listJobs({}, env);
  const dated = jobs.filter((job) => job.job_id !== incomplete);
  assert.deepEqual(dated.map((job) => job.job_id), [ongoing, followup, initial]);
  assert.deepEqual(dated.map((job) => job.source), ["工作区", "全局", "工作区"]);
  assert.equal(dated[1].cwd_name, "chat");
  assert.equal(dated[2].duration_seconds, 17);
  assert.equal(dated[2].title, "搜索 回放");
});

test("reads live jobs with incomplete JSONL or metadata and bounds stderr", async () => {
  const job = await getJob(ongoing, env);
  assert.equal(job.report, null);
  assert.equal(job.summary.event_count, 1);
  assert.deepEqual(job.summary.token_usage, completion.usage);
  assert.equal(job.stderr_tail, "x".repeat(8192));
  assert.equal(job.progress_md, "# Running");
  assert.equal(job.prompt, "");
  assert.equal(job.summary.status, "running");
  const partial = await getJob(incomplete, env);
  assert.deepEqual(partial.meta, {});
  assert.equal(partial.summary.session_id, "independent");
  assert.equal(partial.summary.status, "running");
});

test("connects exec and resume via session and normalizes timeline item updates", async () => {
  const job = await getJob(initial, env);
  assert.equal(job.summary.session_id, session);
  assert.equal(job.summary.session_turn_count, 2);
  assert.deepEqual(job.related_jobs.map(({ job_id, mode }) => [job_id, mode]), [[initial, "exec"], [followup, "resume"]]);
  assert.deepEqual(job.events.map(({ type }) => type), [
    "thread.started", "command_execution", "agent_message", "web_search",
    "mcp_tool_call", "file_change", "error", "turn.completed",
  ]);
  assert.equal(job.events[1].command, "node --test");
  assert.equal(job.events[1].exit_code, 0);
  assert.equal(job.events[2].text, "<script>example</script>");
  assert.equal(job.report.test_passed, true);
  const resumed = await getJob(followup, env);
  assert.equal(resumed.report, null);
  assert.equal(resumed.report_raw, '{"status":');
});

test("rejects traversal, credential paths, and unindexed ids", async () => {
  for (const id of ["../" + initial, "..", initial + "/auth.json", "a\\b", "auth.json", "bad\n", "missing"]) {
    assert.equal(await getJob(id, env), null, id);
  }
});

test("filters by title, working directory, session and status", async () => {
  assert.deepEqual((await listJobs({ q: "回放", status: "completed" }, env)).map((job) => job.job_id), [initial]);
  assert.deepEqual((await listJobs({ q: "CHAT", status: "failed" }, env)).map((job) => job.job_id), [followup]);
  assert.deepEqual((await listJobs({ q: session }, env)).map((job) => job.job_id), [followup, initial]);
  assert.deepEqual(await listJobs({ q: "回放", status: "failed" }, env), []);
});

test("serves all standalone routes and rejects invalid requests", async (t) => {
  Object.assign(process.env, env);
  const server = createStandaloneServer();
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  for (const [route, type, marker] of [
    ["/", "text/html", "/preload.js"], ["/pane", "text/html", 'data-view="pane"'],
    ["/global", "text/html", 'data-view="global"'], ["/app.js", "application/javascript", "X-Sidecar-Background-Poll"],
    ["/styles.css", "text/css", ".timeline"], ["/logo.svg", "image/svg+xml", "<svg"],
    ["/preload.js", "application/javascript", ""],
  ]) {
    const response = await fetch(base + route);
    assert.equal(response.status, 200, route);
    assert.ok(response.headers.get("content-type").startsWith(type), route);
    assert.ok((await response.text()).includes(marker), route);
  }
  const get = async (route) => (await fetch(base + route)).json();
  assert.equal((await get("/api/health")).ok, true);
  const result = await get("/api/jobs?q=" + encodeURIComponent("回放") + "&status=completed");
  assert.deepEqual(result.jobs.map((job) => job.job_id), [initial]);
  assert.equal(result.has_running, true);
  assert.equal((await get("/api/job?id=" + initial)).summary.job_id, initial);
  assert.equal((await fetch(base + "/api/job?id=..%2Fauth.json")).status, 404);
  assert.equal((await fetch(base + "/auth.json")).status, 404);
  assert.equal((await fetch(base + "/api/jobs", { method: "POST" })).status, 405);
  assert.equal((await fetch(base + "/api/jobs", { headers: { Origin: "http://localhost:9999" } })).status, 403);
});

test("recognizes the executable entry and exits when imported or guarded", () => {
  const url = new URL("../main.mjs", import.meta.url);
  const filename = fileURLToPath(url);
  assert.equal(isMainEntryModule(), false);
  assert.equal(isMainEntryModule(filename), true);
  if (process.platform === "win32") assert.equal(isMainEntryModule(filename.toUpperCase()), true);
  for (const [args, guard] of [
    [["--input-type=module", "-e", `await import(${JSON.stringify(url.href)})`], "0"],
    [[filename, "--standalone"], "1"],
  ]) {
    const result = spawnSync(process.execPath, args, {
      encoding: "utf8", timeout: 5000, env: { ...process.env, CODEX_HISTORY_NO_LISTEN: guard },
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "");
  }
});

test("validates the native sidecar manifest, package metadata, and icon", async () => {
  const manifest = JSON.parse(await readFile(new URL("../sidecar.json", import.meta.url), "utf8"));
  assert.ok(["node", "node.exe"].includes(manifest.command), `Unexpected command: ${manifest.command}`);
  assert.deepEqual(manifest.args, ["main.mjs"]);
  assert.equal(manifest.restart_policy, "always");
  assert.equal(manifest.has_web_ui, true);
  assert.equal(manifest.agent_permissions.allows_user_interactions, false);
  assert.deepEqual(manifest.ui_config.views, [
    { path: "/pane", entrypoint: "SIDECAR_UI_ENTRYPOINT_AUX_PANE", title: "Codex 对话" },
    { path: "/global", entrypoint: "SIDECAR_UI_ENTRYPOINT_SIDEBAR", title: "Codex 对话" },
  ]);
  const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.deepEqual(pkg, { name: "codex-history-sidecar", version: "1.0.0", private: true, type: "module" });
  const logo = await readFile(new URL("../../../assets/logo.svg", import.meta.url), "utf8");
  assert.match(logo, /<svg [^>]*viewBox="0 0 24 24"[^>]*fill="none"/);
  assert.match(logo, /stroke: #262522; stroke-width: 1\.85; stroke-linecap: round; stroke-linejoin: round/);
  assert.match(logo, /prefers-color-scheme: dark\) \{[^}]*stroke: #e6e4e0/);
  assert.match(logo, /<path [^>]*\/>[\s\S]*<\/svg>\s*$/);
  assert.doesNotMatch(logo, /<(?:rect|script|image)\b/);
});
