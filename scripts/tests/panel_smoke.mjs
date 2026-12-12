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
  URLSearchParams, clearTimeout, setTimeout: () => 1
};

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
// A fresh panel must never send prompts without both opt-in and a click.
const sent = [];
context.window.sidecar = {
  conversationId: "active",
  agent: { async sendMessage(text, id) { sent.push({text, id}); } },
};
const toggle = get("review-enable");
toggle.addEventListener = (type, handler) => { toggle[type] = handler; };
const dialog = get("review-dialog");
dialog.showModal = () => { dialog.open = true; };
dialog.close = () => { dialog.open = false; };
const initReview = () => panel("codex-history-ui/sidecars/codex_history/app.js",
  "  if (selected) screen(", "bindReviewActions");
initReview();
assert.equal(toggle.checked, false);
assert.equal(get("review-actions").hidden, true);
await get("review-start").onclick();
assert.equal(sent.length, 0);
toggle.checked = true;
toggle.change();
initReview();
assert.equal(get("review-actions").hidden, false);
assert.equal(sent.length, 0);
await get("review-start").onclick();
assert.equal(sent[0].id, "active");
assert.match(sent[0].text, /codex_review_diff/);
get("review-fix").onclick();
const submit = () => get("review-form").onsubmit({ preventDefault() {} });
get("review-ids").value = "0,1";
await submit();
assert.equal(sent.length, 1);
get("review-ids").value = "1，3,1";
await submit();
assert.match(sent[1].text, /#1, 3 /);
await get("review-again").onclick();
assert.match(sent[2].text, /Review again/);
toggle.checked = false;
toggle.change();
initReview();
assert.equal(get("review-actions").hidden, true);
console.log("Review toolbar opt-in and dispatch checks passed.");
console.log("Draft recovery, quota threshold and report privacy checks passed.");
