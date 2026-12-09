import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { link, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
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
