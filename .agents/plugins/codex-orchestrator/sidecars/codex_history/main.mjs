import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { filterJobs, getJob, listJobs } from "./jobs_reader.mjs";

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
const apiRoutes = new Map([["/api/health", health], ["/api/jobs", jobs], ["/api/job", job]]);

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
  for (const [route, handler] of apiRoutes) app.api(route, handler, "GET");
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
    if (req.method !== "GET") return send(405, "text/plain", "Method not allowed");
    try {
      const url = new URL(req.url, "http://127.0.0.1");
      const route = url.pathname;
      if (pages.includes(route)) return send(200, "text/html", readPage(route));
      if (route === "/preload.js") return send(200, "application/javascript", "");
      if (staticRoutes.has(route)) {
        const [file, type] = staticRoutes.get(route);
        return send(200, type, readAsset(file));
      }
      if (apiRoutes.has(route)) {
        const payload = await apiRoutes.get(route)(Object.fromEntries(url.searchParams));
        return send(payload.error ? 404 : 200, "application/json", JSON.stringify(payload));
      }
      return send(404, "text/plain", "Not found");
    } catch {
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
