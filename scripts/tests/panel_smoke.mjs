// Offline smoke checks. Do not start a CLI or a local server.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const read = file => readFileSync(new URL("../../" + file, import.meta.url), "utf8");
const elements = new Map();
function get(id) {
  if (!elements.has(id)) elements.set(id, {
    dataset: {}, setAttribute() {}, focus() {}, showModal() {}, close() {}, addEventListener() {}, querySelector: get,
    replaceChildren(...children) { this.children = children; },
  });
  return elements.get(id);
}
const storage = new Map();
const context = {
  document: { addEventListener() {}, getElementById: get, querySelector: get, createElement: () => ({ setAttribute() {} }),
              body: get("body"), documentElement: get("html") },
  location: { search: "" }, navigator: { language: "en" }, window: { addEventListener() {} },
  localStorage: { getItem: k => storage.get(k), setItem: (k,v) => storage.set(k,v), removeItem: k => storage.delete(k) },
  URLSearchParams
};

const demo = read("docs/demo.html").split("<script>")[1].split("</script>")[0];
get("#count").value = "20";
get("#editor").hidden = true;
runInNewContext(demo, {...context});
assert.match(get("#score").textContent, /2\/4/);
get("#next").onclick();
assert.match(get("#score").textContent, /4\/4/);
get("#rollback").onclick();
assert.match(get("#title").textContent, /Ready/);
get("#editBtn").onclick();
get("#example").onclick();
get("#save").onclick();
assert.match(get("#score").textContent, /3\/4/);
get("#rollback").onclick();
assert.match(get("#title").textContent, /blocked/);
get("#close").onclick();
get("#lang").onclick();
get("#rollback").onclick();
assert.match(get("#title").textContent, /拦截/);

// Expose the private functions in the test VM only, before network initialization.
function panel(file, before, bindings) {
  const source = read(file);
  const index = source.lastIndexOf(before);
  assert.ok(index > 0);
  return runInNewContext(source.slice(0,index) + "return {" + bindings + "}; })()", {...context});
}
const quota = () => panel("plugins/tri-quota-monitor/sidecars/tri_quota/app.js",
  "  initThemeSync();", "checkDraft");
quota();
get("draft-text").value = "private";
get("draft-save").onclick();
get("draft-text").value = "";
const restored = quota();
assert.equal(get("draft-text").value, "private");
const card = { id: "codex_gpt", ok: true, fiveHour: {available:true,remainingPercent:5},
  weekly: {available:true,remainingPercent:12} };
restored.checkDraft({cards:[card]});
assert.equal(get("draft-panel").dataset.ready, "false");
card.fiveHour.remainingPercent = 20;
restored.checkDraft({cards:[{...card,stale:true}]});
assert.equal(get("draft-panel").dataset.ready, "false");
restored.checkDraft({cards:[card]});
assert.equal(get("draft-panel").dataset.ready, "true");
get("draft-clear").onclick();
assert.equal(storage.size, 0);

const history = panel("codex-history-ui/sidecars/codex_history/app.js",
  "  if (selected) screen(", "shareReport");
const report = history.shareReport({events:[], prompt:"private", report:{
  status:"completed",summary:"private",changed_files:["/private/a.js"],commands_run:["private"],
  blockers:[],questions_for_user:[],test_passed:true,
}});
assert.doesNotMatch(report, /private/);
assert.match(report, /js × 1/);
assert.match(report, /Passed/);
console.log("Demo, language, draft recovery, quota threshold and report privacy checks passed.");
