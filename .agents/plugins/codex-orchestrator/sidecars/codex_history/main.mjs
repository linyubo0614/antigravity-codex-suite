import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  filterJobs, getDiff, getJob, getModelsInfo, getPrSummary, getSwarm, HistoryApiError, listJobs, listSwarms,
  mergeSwarm, ModelPrefsError, postSwarm, rework, rollback, saveModelPrefs,
} from "./jobs_reader.mjs";

const self = fileURLToPath(import.meta.url);
const directory = path.dirname(self);
const pages = ["/", "/pane", "/global"];
const staticRoutes = new Map([
  ["/app.js", ["app.js", "application/javascript"]],
  ["/styles.css", ["styles.css", "text/css"]],
  ["/logo.svg", ["../../assets/logo.svg", "image/svg+xml"]],
]);
const readAsset = (file) => fs.readFileSync(path.join(directory, file), "utf8");
const readPage = (route) => {
  const html = readAsset("index.html");
  return route === "/pane" ? html.replace('data-view="global"', 'data-view="pane"') : html;
};
const health = () => ({ ok: true, plugin: "codex-history-sidecar", version: "1.0.0" });
const jobs = async (params) => {
  const all = await listJobs();
  return { jobs: filterJobs(all, params ?? {}), has_running: all.some((job) => job.status === "running") };
};
const job = async (params) => await getJob(params?.id) ?? { error: "找不到该任务" };
const apiRoutes = new Map([
  ["/api/health", health], ["/api/jobs", jobs], ["/api/job", job], ["/api/models", () => getModelsInfo()],
  ["/api/diff", (input) => getDiff(input?.id)],
  ["/api/pr-summary", (input) => getPrSummary(input?.id, process.env, input?.lang)],
  ["/api/swarms", async () => ({ swarms: await listSwarms() })],
  ["/api/swarm", (input) => getSwarm(input?.id)],
]);
const mutationRoutes = new Map([
  ["/api/rollback", rollback], ["/api/rework", rework],
  ["/api/swarm/post", postSwarm], ["/api/swarm/merge", mergeSwarm],
]);
const maxPrefsBytes = 16 * 1024;

function parsePrefsBody(input) {
  const parse = (value) => {
    if (typeof value !== "string") return value;
    try {
      return JSON.parse(value);
    } catch {
      throw new ModelPrefsError("Invalid JSON body");
    }
  };
  const payload = parse(input);
  return payload && Object.hasOwn(payload, "body") ? parse(payload.body) : payload;
}

function updatePrefs(input) {
  try {
    return [200, saveModelPrefs(parsePrefsBody(input))];
  } catch (error) {
    if (error instanceof ModelPrefsError) return [400, { error: error.message }];
    return [500, { error: "无法保存模型偏好" }];
  }
}

async function readPrefsBody(req) {
  if (Number(req.headers["content-length"]) > maxPrefsBytes) return null;
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxPrefsBytes) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

async function handleMutation(route, input) {
  try {
    const result = await mutationRoutes.get(route)(parsePrefsBody(input));
    return [result.ok === false ? 409 : 200, result];
  } catch (error) {
    if (error instanceof HistoryApiError) return [error.status, { error: error.message }];
    if (error instanceof ModelPrefsError) return [400, { error: error.message }];
    return [500, { error: "Codex Orchestrator 操作失败" }];
  }
}

export function isMainEntryModule(argv1 = process.argv[1]) {
  if (!argv1) return false;
  const normalize = (p) => process.platform === "win32" ? p.toLowerCase() : p;
  try {
    return normalize(fs.realpathSync(self)) === normalize(fs.realpathSync(path.resolve(argv1)));
  } catch {
    return false;
  }
}

function watchBackend() {
  const files = ["main.mjs", "jobs_reader.mjs"].map((file) => path.join(directory, file));
  const snapshot = () => {
    try {
      return files.map((file) => {
        const info = fs.statSync(file);
        return `${info.mtimeMs}:${info.size}`;
      }).join("|");
    } catch {
      return null;
    }
  };
  const initial = snapshot();
  let previous = initial;
  setInterval(() => {
    const current = snapshot();
    // Wait for a stable save before exiting so Antigravity can safely restart.
    if (current && current !== initial && current === previous) process.exit(0);
    previous = current;
  }, 1000).unref();
}

async function runNative() {
  const { SidecarApp, Response } = await import("sidecar_sdk");
  const app = new SidecarApp();
  for (const route of pages) app.page(route, () => readPage(route));
  for (const [route, [file, type]] of staticRoutes) {
    app.api(route, () => new Response(readAsset(file), { contentType: `${type}; charset=utf-8` }), "GET");
  }
  const nativeJson = (status, payload) => status === 200 ? payload :
    new Response(JSON.stringify(payload), { status, statusCode: status, contentType: "application/json; charset=utf-8" });
  for (const [route, handler] of apiRoutes) app.api(route, async (input) => {
    try {
      return await handler(input);
    } catch (error) {
      if (error instanceof HistoryApiError) return nativeJson(error.status, { error: error.message });
      throw error;
    }
  }, "GET");
  app.api("/api/prefs", (input) => updatePrefs(input)[1], "POST");
  for (const route of mutationRoutes.keys()) {
    app.api(route, async (input) => nativeJson(...await handleMutation(route, input)), "POST");
  }
  watchBackend();
  await app.run();
}

export function createStandaloneServer() {
  return http.createServer(async (req, res) => {
    const send = (status, type, body) => {
      res.writeHead(status, {
        "Content-Type": `${type}; charset=utf-8`,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "X-Frame-Options": "DENY",
      });
      res.end(body);
    };
    const host = req.headers.host || "";
    const origin = req.headers.origin;
    if (!/^(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(host) ||
        (origin && origin !== `http://${host}`)) {
      return send(403, "text/plain", "Forbidden");
    }
    try {
      const url = new URL(req.url, "http://127.0.0.1");
      const route = url.pathname;
      const json = (status, payload) => send(status, "application/json", JSON.stringify(payload));
      if (req.method === "POST" && (route === "/api/prefs" || mutationRoutes.has(route))) {
        const body = await readPrefsBody(req);
        if (body === null) {
          req.resume();
          return json(413, { error: "Request body exceeds 16 KiB" });
        }
        let input;
        try {
          input = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body);
        } catch {
          return json(400, { error: "Invalid UTF-8 body" });
        }
        const [status, payload] = route === "/api/prefs" ? updatePrefs(input) : await handleMutation(route, input);
        return json(status, payload);
      }
      if (req.method !== "GET" || route === "/api/prefs" || mutationRoutes.has(route)) {
        return send(405, "text/plain", "Method not allowed");
      }
      if (pages.includes(route)) return send(200, "text/html", readPage(route));
      if (route === "/preload.js") return send(200, "application/javascript", "");
      if (staticRoutes.has(route)) {
        const [file, type] = staticRoutes.get(route);
        return send(200, type, readAsset(file));
      }
      if (apiRoutes.has(route)) {
        const payload = await apiRoutes.get(route)(Object.fromEntries(url.searchParams));
        return json(payload.error ? 404 : 200, payload);
      }
      return send(404, "text/plain", "Not found");
    } catch (error) {
      if (error instanceof HistoryApiError) {
        return send(error.status, "application/json", JSON.stringify({ error: error.message }));
      }
      return send(500, "application/json", JSON.stringify({ error: "无法加载回放" }));
    }
  });
}

if (process.env.CODEX_HISTORY_NO_LISTEN !== "1" && isMainEntryModule()) {
  if (process.argv.includes("--standalone") || !process.env.ANTIGRAVITY_SIDECAR_WEB_PORT) {
    const portArg = process.argv.indexOf("--port");
    const port = portArg === -1 ? 0 : Number(process.argv[portArg + 1]);
    const server = createStandaloneServer();
    server.listen(port, "127.0.0.1", () => {
      console.log(`Codex 对话 · http://127.0.0.1:${server.address().port}/global`);
    });
  } else {
    await runNative();
  }
}
