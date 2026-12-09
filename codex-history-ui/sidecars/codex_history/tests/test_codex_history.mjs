import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { Readable } from "node:stream";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { discoverJobDirs, filterJobs, getJob, getModelsInfo, listJobs, saveModelPrefs } from "../jobs_reader.mjs";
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
const reportFixture = {
  status: "completed",
  summary: "## 执行结论\n\n已完成 **回放修复**。",
  changed_files: ["app.js", "styles.css"],
  commands_run: ["node --test"],
  test_passed: true,
  blockers: [],
  questions_for_user: [],
};
const agentMessage = (text) => ({ type: "agent_message", text });

async function renderJob(fields) {
  const job = {
    summary: { job_id: initial, title: "回放测试", token_usage: { input_tokens: 0, output_tokens: 0 } },
    prompt: "检查报告",
    events: [],
    related_jobs: [],
    ...fields,
  };
  const elements = new Map();
  function getElementById(id) {
    if (!elements.has(id)) {
      elements.set(id, {
        contains: () => false,
        querySelectorAll: () => [],
        addEventListener(type, listener) { this[type] = listener; },
        setAttribute() {},
      });
    }
    return elements.get(id);
  }
  runInNewContext(await readFile(new URL("../app.js", import.meta.url), "utf8"), {
    document: { getElementById, body: { dataset: {} }, addEventListener() {} },
    window: { addEventListener() {} },
    location: { search: `?id=${initial}` },
    URLSearchParams,
    clearTimeout,
    fetch: async (route) => ({ json: async () => route.startsWith("/api/job?")
      ? job : { jobs: [job.summary], has_running: false } }),
  });
  await new Promise(setImmediate);
  const detail = getElementById("detail");
  assert.match(detail.innerHTML, /Codex 最终交付/);
  return detail;
}

const timeline = (html) => html.split('<div class="timeline">')[1].split('<article class="bubble codex report">')[0];

test("deduplicates only the last equivalent agent report and keeps raw JSON collapsed", async () => {
  const reordered = Object.fromEntries(Object.entries(reportFixture).reverse());
  const detail = await renderJob({
    report: reportFixture,
    report_raw: JSON.stringify(reportFixture, null, 2),
    events: [agentMessage(JSON.stringify(reordered)), agentMessage(JSON.stringify(reordered)), completion],
  });
  assert.equal(timeline(detail.innerHTML).match(/<article class="bubble codex">/g)?.length, 1);
  assert.match(detail.innerHTML, /<h2>执行结论<\/h2>/);
  assert.match(detail.innerHTML, /<strong>回放修复<\/strong>/);
  assert.match(detail.innerHTML, /<details data-disclosure="report-raw"><summary>查看原始 JSON<\/summary><pre>\{\n  &quot;status&quot;: &quot;completed&quot;/);
  assert.match(timeline(detail.innerHTML), /&quot;questions_for_user&quot;:\[\]/);

  const onlyReport = await renderJob({ report: reportFixture, events: [agentMessage(JSON.stringify(reordered)), completion] });
  assert.match(timeline(onlyReport.innerHTML), /最终回复已合并.*勾选右上角/);
  assert.doesNotMatch(timeline(onlyReport.innerHTML), /暂无对话|<article/);
  onlyReport.change({ target: { id: "tools", checked: true } });
  assert.match(timeline(onlyReport.innerHTML), /轮次结束/);
  assert.doesNotMatch(timeline(onlyReport.innerHTML), /<article/);
});

test("recovers a structured card from the last agent message when the report file is missing or invalid", async () => {
  for (const fields of [{}, { report: null, report_raw: '{"status":' }, { report: { status: "completed" } }]) {
    const detail = await renderJob({
      events: [{ type: "agent_message", message: JSON.stringify(reportFixture) }, completion],
      ...fields,
    });
    assert.doesNotMatch(timeline(detail.innerHTML), /<article/);
    assert.match(detail.innerHTML, /<h2>执行结论<\/h2>/);
    assert.match(detail.innerHTML, /<li>node --test<\/li>/);
    assert.match(detail.innerHTML, /验收测试 · 已通过/);
    const raw = detail.innerHTML.split('data-disclosure="report-raw"')[1];
    assert.match(raw, fields.report_raw ? /<pre>\{&quot;status&quot;:<\/pre>/ : /<pre>\{\n  &quot;status&quot;: &quot;completed&quot;/);
  }
});

test("preserves different reports, non-schema JSON, malformed JSON and ordinary messages", async () => {
  const missingField = { ...reportFixture };
  delete missingField.questions_for_user;
  const cases = [
    [JSON.stringify({ ...reportFixture, changed_files: [...reportFixture.changed_files].reverse() }), /&quot;styles\.css&quot;,&quot;app\.js&quot;/, true],
    [JSON.stringify({ ...reportFixture, test_passed: false }), /&quot;test_passed&quot;:false/, true],
    [JSON.stringify({ ...reportFixture, status: "running" }), /&quot;status&quot;:&quot;running&quot;/],
    [JSON.stringify({ ...reportFixture, summary: null }), /&quot;summary&quot;:null/],
    [JSON.stringify({ ...reportFixture, test_passed: "true" }), /&quot;test_passed&quot;:&quot;true&quot;/],
    [JSON.stringify({ ...reportFixture, commands_run: "node --test" }), /&quot;commands_run&quot;:&quot;node --test&quot;/],
    [JSON.stringify({ ...reportFixture, blockers: [1] }), /&quot;blockers&quot;:\[1\]/],
    [JSON.stringify({ ...reportFixture, extra: "保持原文" }), /&quot;extra&quot;:&quot;保持原文&quot;/],
    [JSON.stringify(missingField), /&quot;test_passed&quot;:true/],
    ['{"status":', /\{&quot;status&quot;:/],
    ["普通回复 **保留**", /普通回复 <strong>保留<\/strong>/],
  ];
  for (const [text, expected, validReport] of cases) {
    const detail = await renderJob({ report: reportFixture, events: [agentMessage(text)] });
    assert.match(timeline(detail.innerHTML), expected, text);
    assert.match(detail.innerHTML, /<h2>执行结论<\/h2>/);
    const withoutReport = await renderJob({ events: [agentMessage(text)] });
    assert.match(withoutReport.innerHTML, validReport ? /<h2>执行结论<\/h2>/ : /暂无最终报告/);
  }

  const laterReply = await renderJob({ events: [agentMessage(JSON.stringify(reportFixture)), agentMessage("最新解释"), completion] });
  assert.equal(timeline(laterReply.innerHTML).match(/<article class="bubble codex">/g)?.length, 2);
  assert.match(laterReply.innerHTML, /暂无最终报告/);
});

test("renders Markdown blocks and inline formatting in Codex conversation bubbles", async () => {
  const message = [
    "# 标题", "", "第一段含 **加粗**、*斜体* 和 `a < b`。", "", "第二段", "",
    "- 一", "- 二", "", "3. 三", "4. 四", "", "> 引用", "",
    "```js", "if (a < b) f();", "```", "", "| 名称 | 值 |", "| --- | --- |", "| a | `b` |", "",
    "[文档](https://example.test/path?a=1&b=2)",
  ].join("\n");
  const { innerHTML } = await renderJob({ events: [agentMessage(message)] });
  const output = timeline(innerHTML);
  for (const expected of [
    "<h1>标题</h1>", "<p>第一段含 <strong>加粗</strong>、<em>斜体</em> 和 <code>a &lt; b</code>。</p>",
    "<p>第二段</p>", "<ul><li>一</li><li>二</li></ul>", '<ol start="3"><li>三</li><li>四</li></ol>',
    "<blockquote><p>引用</p></blockquote>", '<pre class="md-code"><code>if (a &lt; b) f();</code></pre>',
    '<table><thead><tr><th scope="col">名称</th><th scope="col">值</th></tr></thead>',
    "<tbody><tr><td>a</td><td><code>b</code></td></tr></tbody>",
    '<a href="https://example.test/path?a=1&amp;b=2" target="_blank" rel="noopener noreferrer">文档</a>',
  ]) assert.ok(output.includes(expected), expected);
});

test("escapes raw HTML and only creates anchors for HTTP(S) in messages and report summaries", async () => {
  const message = [
    "<script>alert(1)</script>", '<img src=x onerror="alert(1)">', "",
    "[js](javascript:alert(1)) [mixed](JaVaScRiPt:alert(1)) [data](data:text/html;base64,AAAA)",
    "[vb](vbscript:msgbox(1)) [file](file:///tmp/x) [relative](//example.test/)",
    '[safe](HTTP://example.test/"onclick="x) [entity](javascript&colon;alert(1))',
  ].join("\n");
  const { innerHTML } = await renderJob({
    report: { ...reportFixture, summary: message }, events: [agentMessage(message)],
  });
  for (const output of [timeline(innerHTML), innerHTML.split('<article class="bubble codex report">')[1]]) {
    assert.doesNotMatch(output, /<\/?(?:script|img)\b|href="(?:javascript|data|vbscript|file):|\sonclick=/i);
    assert.match(output, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.match(output, /&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;/);
    assert.match(output, /\[js\]\(javascript:alert\(1\)\) \[mixed\]\(JaVaScRiPt:alert\(1\)\) \[data\]\(data:/);
    assert.equal(output.match(/<a href=/g)?.length, 1);
    assert.match(output, /href="HTTP:\/\/example\.test\/&quot;onclick=&quot;x"/);
  }
});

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
      status: "completed", mode: "exec", cwd: "/work/chat", model: "gpt-direct", reasoning_effort: "high",
      command: ["codex", "exec", "-m", "gpt-legacy", "-c", 'model_reasoning_effort="low"', "-"] }),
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
      session_id: session, cwd: "X:\\work\\chat",
      command: ["codex", "exec", "resume", "-m", "gpt-legacy", "-c", 'model_reasoning_effort="low"', session, "-"] }),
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

test("uses the latest session title in lists and details while keeping prompts searchable", async () => {
  const home = path.join(fixture, "title-home");
  const jobs = path.join(home, "orchestrator_jobs");
  const titleEnv = { CODEX_HOME: home, CODEX_HISTORY_JOB_DIRS: jobs };
  const file = path.join(home, "session_index.jsonl");
  const prompt = "## 任务目标\n\n1. **排查** `项目报错`\n\n定位特定日志字段";
  await writeJob(jobs, "native-title", {
    "prompt.txt": prompt,
    "events.jsonl": jsonLines({ type: "thread.started", thread_id: "native-session" }),
  });
  const row = (thread_name, updated_at) => ({ id: "native-session", thread_name, updated_at });
  const nativeTitle = "查询 Gemini 指挥 GPT 的方法";
  await writeFile(file, jsonLines(row("旧标题", "2026-12-09"), row(nativeTitle, "2026-12-08")), "utf8");

  const summaries = await listJobs({}, titleEnv);
  assert.deepEqual(summaries.map(({ title }) => title), [nativeTitle]);
  assert.equal((await getJob("native-title", titleEnv)).summary.title, nativeTitle);
  assert.deepEqual(filterJobs(summaries, { q: "gemini" }), summaries);
  assert.deepEqual(filterJobs(summaries, { q: "特定日志字段" }), summaries);
  assert.equal(Object.hasOwn(summaries[0], "prompt"), false);

  await writeFile(file, jsonLines(row(nativeTitle), row(" Guardian review ")), "utf8");
  assert.equal((await getJob("native-title", titleEnv)).summary.title, "排查 项目报错");
  await writeFile(file, "{incomplete json", "utf8");
  assert.equal((await listJobs({}, titleEnv))[0].title, "排查 项目报错");
  await rm(file);
  assert.equal((await listJobs({}, titleEnv))[0].title, "排查 项目报错");
});

test("extracts prompt titles from parenthetical context or substantive lines and truncates them", async () => {
  const home = path.join(fixture, "prompt-title-home");
  const jobs = path.join(home, "orchestrator_jobs");
  const titleEnv = { CODEX_HOME: home, CODEX_HISTORY_JOB_DIRS: jobs };
  const cases = [
    ["section-title", "## 任务目标（并行后端 A：核对任务回放）\n另一条描述", "并行后端 A：核对任务回放"],
    ["body-title", "# Task\n## Goal:\n## Objective\n**背景**\n- `检查回放事件`", "检查回放事件"],
    ["long-title", `## 目标\n${"查".repeat(39)}🚀详细说明`, `${"查".repeat(39)}🚀…`],
    ["no-title", "## 任务目标\n---\n## 上下文\n## 约束", "no-title"],
  ];
  await Promise.all(cases.map(([id, prompt]) => writeJob(jobs, id, { "prompt.txt": prompt })));
  const titles = new Map((await listJobs({}, titleEnv)).map(({ job_id, title }) => [job_id, title]));
  for (const [id, , title] of cases) assert.equal(titles.get(id), title);
  assert.deepEqual((await listJobs({ q: "详细说明" }, titleEnv)).map(({ job_id }) => job_id), ["long-title"]);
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

async function modelFixture(name) {
  const directory = path.join(fixture, name);
  await mkdir(directory);
  const model = (slug, visibility, ...efforts) => ({
    slug, visibility, display_name: slug.toUpperCase(), default_reasoning_level: efforts[0],
    supported_reasoning_levels: efforts.map((effort) => ({ effort })),
  });
  const config = [
    "model = 'gpt-wide' # default", '"model_reasoning_effort" = "medium"', 'providers = ["a", # inline comment',
    '  "b", ]', 'note = """', "model = 'not-a-key'", '"""', "[profiles.other]", 'model = "ignored"',
    'nested = { enabled = true }',
  ].join("\n");
  await writeFile(path.join(directory, "config.toml"), config, "utf8");
  await writeFile(path.join(directory, "models_cache.json"), JSON.stringify({ models: [
    model("gpt-wide", "list", "medium", "high"), model("gpt-hidden", "hide", "low"),
    model("gpt-small", "list", "low"),
  ] }), "utf8");
  return { CODEX_HOME: directory };
}

test("reads the model catalog, top-level Codex defaults and historical job selections", async () => {
  const modelEnv = await modelFixture("models");
  const info = getModelsInfo(modelEnv);
  assert.deepEqual(info, {
    models: [
      { slug: "gpt-wide", display_name: "GPT-WIDE", default_reasoning_level: "medium", efforts: ["medium", "high"] },
      { slug: "gpt-small", display_name: "GPT-SMALL", default_reasoning_level: "low", efforts: ["low"] },
    ],
    config_defaults: { model: "gpt-wide", reasoning_effort: "medium" },
    prefs: { model: "", reasoning_effort: "", updated_at: "" },
    effective: { model: "gpt-wide", reasoning_effort: "medium" },
    cache_available: true,
  });
  const direct = (await getJob(initial, env)).summary;
  assert.deepEqual([direct.model, direct.reasoning_effort], ["gpt-direct", "high"]);
  const legacy = (await getJob(followup, env)).summary;
  assert.deepEqual([legacy.model, legacy.reasoning_effort], ["gpt-legacy", "low"]);
  const old = (await getJob(ongoing, env)).summary;
  assert.deepEqual([old.model, old.reasoning_effort], [null, null]);
});

test("atomically saves model preferences, validates changes and resets to Codex defaults", async () => {
  const modelEnv = await modelFixture("save-models");
  const file = path.join(modelEnv.CODEX_HOME, "orchestrator_prefs.json");
  const configFile = path.join(modelEnv.CODEX_HOME, "config.toml");
  const config = await readFile(configFile);
  const result = saveModelPrefs({ model: "gpt-wide", reasoning_effort: "high" }, modelEnv);
  assert.deepEqual(result.effective, { model: "gpt-wide", reasoning_effort: "high" });
  assert.match(result.prefs.updated_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+00:00$/);
  const saved = await readFile(file, "utf8");
  assert.equal(saved, JSON.stringify(result.prefs, null, 2) + "\n");
  for (const invalid of [{ model: "../fake" }, { model: "unknown" }, { model: null },
    { model: "gpt-small", reasoning_effort: "high" }, { reasoning_effort: null }]) {
    assert.throws(() => saveModelPrefs(invalid, modelEnv), /model|reasoning_effort/);
    assert.equal(await readFile(file, "utf8"), saved);
  }
  const switched = saveModelPrefs({ model: "gpt-small" }, modelEnv);
  assert.equal(switched.prefs.reasoning_effort, "");
  assert.equal(switched.effective.reasoning_effort, "medium");
  assert.equal(saveModelPrefs({ model: "gpt-hidden", reasoning_effort: "low" }, modelEnv).prefs.model, "gpt-hidden");
  const reset = saveModelPrefs({ model: "", reasoning_effort: "" }, modelEnv);
  assert.deepEqual(reset.effective, reset.config_defaults);
  assert.deepEqual(await readFile(configFile), config);
});

test("degrades with missing or malformed sources and refuses a linked preferences file", async () => {
  const missing = { CODEX_HOME: path.join(fixture, "missing-models", "nested") };
  assert.deepEqual(getModelsInfo(missing).models, []);
  assert.equal(getModelsInfo(missing).cache_available, false);
  assert.deepEqual(saveModelPrefs({ model: "custom:v1", reasoning_effort: "ultra" }, missing).effective,
    { model: "custom:v1", reasoning_effort: "ultra" });
  assert.throws(() => saveModelPrefs({ reasoning_effort: "unsupported" }, missing), /reasoning_effort/);

  const modelEnv = await modelFixture("bad-models");
  const config = path.join(modelEnv.CODEX_HOME, "config.toml");
  const cache = path.join(modelEnv.CODEX_HOME, "models_cache.json");
  const configText = await readFile(config);
  await writeFile(config, '[profiles.broken\n', "utf8");
  assert.deepEqual(getModelsInfo(modelEnv).models, []);
  assert.equal(getModelsInfo(modelEnv).cache_available, false);
  await writeFile(config, configText);
  await writeFile(cache, '{"models":', "utf8");
  assert.equal(getModelsInfo(modelEnv).cache_available, false);
  assert.equal(getModelsInfo(modelEnv).config_defaults.model, "gpt-wide");
  await symlink(missing.CODEX_HOME, path.join(modelEnv.CODEX_HOME, "orchestrator_prefs.json"),
    process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => saveModelPrefs({ model: "" }, modelEnv), /symbolic link/);
  assert.equal(getModelsInfo(missing).prefs.model, "custom:v1");
});

test("serves standalone model preferences with origin, method and body limits", async (t) => {
  const modelEnv = await modelFixture("prefs-api");
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = modelEnv.CODEX_HOME;
  t.after(() => {
    if (previous === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
  });
  const server = createStandaloneServer();
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (body, options) => fetch(base + "/api/prefs", { method: "POST", body, ...options });
  const response = await fetch(base + "/api/models");
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), getModelsInfo(modelEnv));
  const saved = await post(JSON.stringify({ model: "gpt-small", reasoning_effort: "low" }),
    { headers: { Origin: base, "Content-Type": "application/json" } });
  assert.equal(saved.status, 200);
  assert.equal((await saved.json()).effective.model, "gpt-small");
  for (const body of ['{', 'null', '{"reasoning_effort":"high"}']) {
    const rejected = await post(body);
    assert.equal(rejected.status, 400);
    assert.equal(typeof (await rejected.json()).error, "string");
  }
  assert.equal((await post('{"model":""}', { headers: { Origin: "https://example.test" } })).status, 403);
  assert.equal((await fetch(base + "/api/jobs", { method: "POST" })).status, 405);
  assert.equal((await post("x".repeat(16385))).status, 413);
  const chunks = Readable.from([Buffer.alloc(8192), Buffer.alloc(8192), Buffer.alloc(1)]);
  assert.equal((await post(chunks, { duplex: "half" })).status, 413);
  assert.equal(getModelsInfo(modelEnv).prefs.model, "gpt-small");
});

test("registers native model routes and accepts the SDK body formats", async () => {
  const modelEnv = await modelFixture("native-prefs");
  const directory = path.join(fixture, "native-runtime");
  const sdk = path.join(directory, "node_modules", "sidecar_sdk");
  await mkdir(sdk, { recursive: true });
  await Promise.all(["main.mjs", "jobs_reader.mjs"].map((file) =>
    copyFile(fileURLToPath(new URL(`../${file}`, import.meta.url)), path.join(directory, file))));
  await writeFile(path.join(sdk, "package.json"), '{"type":"module","exports":"./index.mjs"}', "utf8");
  await writeFile(path.join(sdk, "index.mjs"), `
    import assert from "node:assert/strict";
    export class Response {}
    export class SidecarApp {
      routes = new Map();
      page() {}
      api(route, handler, method) { this.routes.set(method + " " + route, handler); }
      async run() {
        const models = this.routes.get("GET /api/models");
        const save = this.routes.get("POST /api/prefs");
        assert.equal((await models()).effective.model, "gpt-wide");
        assert.equal((await save({ model: "gpt-small" })).effective.model, "gpt-small");
        assert.equal((await save('{"reasoning_effort":"low"}')).effective.reasoning_effort, "low");
        assert.equal((await save({ body: '{"model":""}' })).prefs.model, "");
        assert.equal((await save({ body: { reasoning_effort: "high" } })).prefs.reasoning_effort, "high");
        assert.match((await save({ model: "missing" })).error, /Unknown model/);
      }
    }`, "utf8");
  const result = spawnSync(process.execPath, [path.join(directory, "main.mjs")], {
    env: { ...process.env, ...modelEnv, CODEX_HISTORY_NO_LISTEN: "0", ANTIGRAVITY_SIDECAR_WEB_PORT: "12345" },
    encoding: "utf8", timeout: 5000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(getModelsInfo(modelEnv).prefs.reasoning_effort, "high");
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

test("renders topbar model/effort selectors, persists changes via /api/prefs, and shows job model badge", async () => {
  const modelsFixture = {
    models: [
      { slug: "gpt-wide", display_name: "GPT Wide", default_reasoning_level: "medium", efforts: ["low", "medium", "high", "ultra"] },
      { slug: "gpt-small", display_name: "GPT Small", default_reasoning_level: "low", efforts: ["low", "medium"] },
    ],
    config_defaults: { model: "gpt-wide", reasoning_effort: "medium" },
    prefs: { model: "", reasoning_effort: "", updated_at: "" },
    effective: { model: "gpt-wide", reasoning_effort: "medium" },
    cache_available: true,
  };
  let state = structuredClone(modelsFixture);
  const posts = [];
  const jobWithModel = {
    summary: {
      job_id: initial, title: "模型回放", status: "completed", mode: "exec", source: "全局",
      model: "gpt-wide", reasoning_effort: "high", token_usage: { input_tokens: 10, output_tokens: 5 },
    },
    prompt: "检查模型",
    events: [agentMessage("完成")],
    related_jobs: [],
  };
  const elements = new Map();
  function getElementById(id) {
    if (!elements.has(id)) {
      elements.set(id, {
        value: "",
        disabled: false,
        hidden: false,
        textContent: "",
        innerHTML: "",
        contains: () => false,
        querySelectorAll: () => [],
        addEventListener(type, listener) { this[type] = listener; },
        setAttribute() {},
      });
    }
    return elements.get(id);
  }
  runInNewContext(await readFile(new URL("../app.js", import.meta.url), "utf8"), {
    document: { getElementById, body: { dataset: {} }, addEventListener() {} },
    window: { addEventListener() {} },
    location: { search: `?id=${initial}` },
    URLSearchParams,
    clearTimeout,
    setTimeout: () => 1,
    fetch: async (route, init) => {
      if (route === "/api/models") return { ok: true, json: async () => structuredClone(state) };
      if (route === "/api/prefs" && init?.method === "POST") {
        const body = JSON.parse(init.body);
        posts.push(body);
        if (body.model === "bad-model") return { ok: false, json: async () => ({ error: "Unknown model" }) };
        const nextModel = Object.hasOwn(body, "model") ? body.model : state.prefs.model;
        let nextEffort = Object.hasOwn(body, "reasoning_effort") ? body.reasoning_effort : state.prefs.reasoning_effort;
        const entry = state.models.find((m) => m.slug === (nextModel || state.config_defaults.model));
        if (nextEffort && entry && !entry.efforts.includes(nextEffort) && !Object.hasOwn(body, "reasoning_effort")) {
          nextEffort = "";
        }
        state = {
          ...state,
          prefs: { model: nextModel, reasoning_effort: nextEffort, updated_at: "2026-12-09T06:40:00+00:00" },
          effective: {
            model: nextModel || state.config_defaults.model,
            reasoning_effort: nextEffort || state.config_defaults.reasoning_effort,
          },
        };
        return { ok: true, json: async () => structuredClone(state) };
      }
      if (route.startsWith("/api/job?")) return { ok: true, json: async () => jobWithModel };
      return { ok: true, json: async () => ({ jobs: [jobWithModel.summary], has_running: false }) };
    },
  });
  await new Promise(setImmediate);
  await new Promise(setImmediate);

  const modelSelect = getElementById("model-select");
  const effortSelect = getElementById("effort-select");
  const notice = getElementById("notice");
  const detail = getElementById("detail");
  const list = getElementById("job-list");

  assert.equal(modelSelect.disabled, false);
  assert.equal(effortSelect.disabled, false);
  assert.match(modelSelect.innerHTML, /跟随默认 \(GPT Wide\)/);
  assert.match(modelSelect.innerHTML, /value="gpt-small"/);
  assert.match(effortSelect.innerHTML, /value="ultra"/);
  assert.match(detail.innerHTML, /<span class="meta-model">模型 gpt-wide · high<\/span>/);
  assert.match(list.innerHTML, /gpt-wide/);

  // Pick high effort then switch to gpt-small (which does not support ultra/high).
  effortSelect.value = "ultra";
  await effortSelect.change();
  await new Promise(setImmediate);
  assert.deepEqual(posts.at(-1), { reasoning_effort: "ultra" });
  assert.equal(effortSelect.value, "ultra");
  assert.match(notice.textContent, /GPT Wide · ultra/);

  modelSelect.value = "gpt-small";
  await modelSelect.change();
  await new Promise(setImmediate);
  assert.deepEqual(posts.at(-1), { model: "gpt-small" });
  assert.equal(modelSelect.value, "gpt-small");
  assert.equal(effortSelect.value, "");
  assert.doesNotMatch(effortSelect.innerHTML, /value="ultra"/);
  assert.match(effortSelect.innerHTML, /value="low"/);

  // Error response restores previous selection and shows error notice.
  modelSelect.value = "bad-model";
  await modelSelect.change();
  await new Promise(setImmediate);
  assert.equal(modelSelect.value, "gpt-small");
  assert.match(notice.textContent, /保存模型偏好失败：Unknown model/);

  // Reset back to Codex default.
  modelSelect.value = "";
  await modelSelect.change();
  await new Promise(setImmediate);
  assert.equal(modelSelect.value, "");
  assert.match(notice.textContent, /已恢复跟随 Codex 默认配置/);
});

async function workspaceApi(t, name) {
  const root = path.join(fixture, name);
  const cwd = path.join(root, "repo");
  const jobs = path.join(root, "jobs");
  const home = path.join(root, "codex");
  await Promise.all([cwd, jobs, home].map((directory) => mkdir(directory, { recursive: true })));
  const git = (...args) => {
    const result = spawnSync("git", args, { cwd, encoding: "utf8" });
    assert.equal(result.status, 0, result.error?.message || result.stderr);
    return result.stdout.trim();
  };
  git("init", "--quiet");
  git("config", "user.name", "Sidecar Test");
  git("config", "user.email", "sidecar@example.test");
  git("config", "core.autocrlf", "false");
  await writeFile(path.join(cwd, "tracked.txt"), "before\n", "utf8");
  git("add", "tracked.txt");
  const head = git("commit-tree", git("write-tree"), "-m", "Fixture");
  git("update-ref", "HEAD", head);
  const replacements = { CODEX_HISTORY_JOB_DIRS: jobs, CODEX_HISTORY_EXTRA_DIRS: "", CODEX_HOME: home,
    CODEX_ORCHESTRATOR_SERVER: fileURLToPath(new URL("../../../../.agents/plugins/codex-orchestrator/server/codex_async_mcp.py", import.meta.url)) };
  const previous = Object.fromEntries(Object.keys(replacements).map((key) => [key, process.env[key]]));
  Object.assign(process.env, replacements);
  const server = createStandaloneServer();
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = async (route, body, status = 200) => {
    const response = await fetch(base + route, body === undefined ? {} : {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    const value = await response.json();
    assert.equal(response.status, status, JSON.stringify(value));
    return value;
  };
  return { root, cwd, jobs, home, git, head, request };
}

test("rework creates a saved diff and PR summary, and rollback rejects subsequent user edits", async (t) => {
  const { root, cwd, jobs, head, git, request } = await workspaceApi(t, "workbench");
  const seed = "workbench-seed";
  const report = { ...reportFixture, changed_files: ["tracked.txt", "new.txt"], commands_run: ["node --test"] };
  await writeJob(jobs, seed, {
    "meta.json": JSON.stringify({ status: "completed", cwd, base_head: head, exit_code: 0,
      session_id: "review-session", model: "gpt-review", reasoning_effort: "high" }),
    "prompt.txt": "Seed task",
    "report.json": JSON.stringify(report),
  });
  await request("/api/rework", { job_id: seed, note: "   " }, 400);
  const fake = path.join(root, "resume.py");
  const reportFile = path.join(root, "fixture-report.json");
  await writeFile(reportFile, JSON.stringify(report), "utf8");
  await writeFile(fake, [
    "import sys",
    "from pathlib import Path",
    "sys.stdin.buffer.read()",
    "Path('tracked.txt').write_bytes(b'after\\n')",
    "Path('new.txt').write_bytes(b'new\\n')",
    "Path(sys.argv[sys.argv.index('-o') + 1]).write_bytes(Path(__file__).with_name('fixture-report.json').read_bytes())",
    "",
  ].join("\n"), "utf8");
  const runner = process.env.CODEX_RUNNER_CMD;
  process.env.CODEX_RUNNER_CMD = JSON.stringify(["python", "-u", fake]);
  t.after(() => {
    if (runner === undefined) delete process.env.CODEX_RUNNER_CMD;
    else process.env.CODEX_RUNNER_CMD = runner;
  });
  const started = await request("/api/rework", { job_id: seed, note: "请修正边界条件" });
  assert.equal(started.session_id, "review-session");
  const id = started.job_id;
  let job;
  for (let attempt = 0; attempt < 80; attempt++) {
    job = await request(`/api/job?id=${id}`);
    if (job.meta?.status === "completed" && job.summary.status === "completed") break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(job.summary.status, "completed");
  assert.equal(job.summary.model, "gpt-review");
  assert.match(job.prompt, /请修正边界条件/);
  const diff = await request(`/api/diff?id=${id}`);
  assert.equal(diff.base_head, head);
  assert.match(diff.diff_text, /\+after/);
  assert.deepEqual(diff.untracked_files, ["new.txt"]);
  assert.deepEqual(diff.l1_checks, { exit_ok: true, report_valid: true, test_passed: true, has_commands: true });
  assert.equal(diff.can_rollback, true);
  const summary = await request(`/api/pr-summary?id=${id}`);
  for (const line of ["gpt-review", "tracked.txt", "node --test", "Diff 概览"]) {
    assert.ok(summary.markdown.includes(line), summary.markdown);
  }
  assert.equal((await request("/api/rollback", { job_id: id })).can_rollback, true);
  await request("/api/rollback", { job_id: id, dry_run: false }, 400);
  await writeFile(path.join(cwd, "tracked.txt"), "after\nuser hand edit\n", "utf8");
  const rejected = await request("/api/rollback", { job_id: id, dry_run: false, confirm: true }, 409);
  assert.deepEqual(rejected.conflicts, ["tracked.txt"]);
  assert.match(await readFile(path.join(cwd, "tracked.txt"), "utf8"), /user hand edit/);
  assert.equal(git("rev-parse", "HEAD"), head);
  await writeFile(path.join(cwd, "tracked.txt"), "after\n", "utf8");
  assert.equal((await request("/api/rollback", { job_id: id, dry_run: false, confirm: true })).ok, true);
  assert.equal(await readFile(path.join(cwd, "tracked.txt"), "utf8"), "before\n");
  await assert.rejects(readFile(path.join(cwd, "new.txt")), { code: "ENOENT" });
  assert.match(await readFile(path.join(jobs, id, "pre_rollback_backup.patch"), "utf8"), /\+after/);
  await writeFile(path.join(cwd, "tracked.txt"), "审".repeat(80000) + "\n", "utf8");
  const fallback = await request(`/api/diff?id=${seed}`);
  assert.equal(fallback.available, true);
  assert.equal(fallback.can_rollback, false);
  assert.equal(fallback.truncated, true);
  assert.ok(Buffer.byteLength(fallback.diff_text, "utf8") <= 200 * 1024);
  assert.ok(!fallback.diff_text.includes("\ufffd"));
});

test("lists Swarms, reads Worker metadata, and posts coordinator messages through the shared board", async (t) => {
  const { cwd, jobs, head, request } = await workspaceApi(t, "swarm-api");
  const swarm = "demo-swarm";
  const directory = path.join(jobs, "swarms", swarm);
  await mkdir(path.join(directory, "board"), { recursive: true });
  await writeFile(path.join(directory, "swarm.json"), JSON.stringify({
    swarm_id: swarm, cwd, base_head: head, goal: "检验协作", workers: [
      { name: "reviewer", job_id: "worker-job", branch: null, status: "running" },
    ],
  }), "utf8");
  await writeJob(jobs, "worker-job", {
    "meta.json": JSON.stringify({ status: "completed", cwd }),
    "events.jsonl": JSON.stringify({ type: "turn.completed", usage: { input_tokens: 23 } }) + "\n",
    "diff_stat.json": JSON.stringify({ diff_stat: "Worker diff", files: [{ path: "tracked.txt" }] }),
  });
  const listed = await request("/api/swarms");
  assert.deepEqual(listed.swarms.map(({ swarm_id, running_workers }) => [swarm_id, running_workers]), [[swarm, 0]]);
  await request("/api/rework", { job_id: "worker-job", note: "复查" }, 400);
  const posted = await request("/api/swarm/post", { swarm_id: swarm, text: "交接给 @reviewer", to: "reviewer" });
  assert.equal(posted.message.from, "coordinator");
  const state = await request(`/api/swarm?id=${swarm}`);
  assert.equal(state.workers[0].token_usage.input_tokens, 23);
  assert.equal(state.workers[0].diff_stat, "Worker diff");
  assert.deepEqual(state.board_messages, [posted.message]);
  assert.equal((await request("/api/swarm/merge", { swarm_id: swarm })).can_merge, true);
  await request("/api/swarm/merge", { swarm_id: swarm, dry_run: false }, 400);
  await writeFile(path.join(cwd, "tracked.txt"), "edited\n", "utf8");
  const conflict = await request("/api/swarm/merge", { swarm_id: swarm, dry_run: false, confirm: true }, 409);
  assert.deepEqual(conflict.conflicts, ["tracked.txt"]);
});

test("reads the quota snapshot and saves typed auto_downgrade preferences", async (t) => {
  const { home, request } = await workspaceApi(t, "quota-api");
  await writeFile(path.join(home, "quota_snapshot.json"), JSON.stringify({
    five_hour_remaining_percent: 14, weekly_remaining_percent: 35,
  }), "utf8");
  const modelInfo = await request("/api/models");
  assert.equal(modelInfo.prefs.auto_downgrade, false);
  assert.equal(modelInfo.quota_advisory.remaining_5h, 14);
  assert.equal((await request("/api/prefs", { auto_downgrade: true })).prefs.auto_downgrade, true);
  await request("/api/prefs", { auto_downgrade: "false" }, 400);
  assert.equal((await request("/api/models")).prefs.auto_downgrade, true);
  assert.equal((await request("/api/prefs", { auto_downgrade: false })).prefs.auto_downgrade, false);
});
