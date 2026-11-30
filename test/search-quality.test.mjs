// Search-quality pack: private tags, concepts/files, file-aware recall, token cost, kinds.
// Run: node --test
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(ROOT, "server", "memory.mjs");

function sandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-drive-sq-"));
  fs.mkdirSync(path.join(dir, "data"));
  return {
    dir,
    env: { ...process.env, AGENT_MEMORY_DIR: path.join(dir, "data"), AGENT_DRIVE_HOME: path.join(dir, "home"), AGENT_DRIVE_SUMMARIZER: "none", AGENT_MEMORY_DEVICE: "laptop", AGENT_DRIVE_DISABLE: "" },
  };
}
function cli(env, args, input) {
  const r = spawnSync(process.execPath, [CLI, ...args], { env, input, encoding: "utf8" });
  return { out: r.stdout, err: r.stderr, code: r.status };
}
function mcp(env, calls) {
  const lines = [
    { jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } },
    ...calls.map((c, i) => ({ jsonrpc: "2.0", id: i + 1, method: "tools/call", params: { name: c[0], arguments: c[1] } })),
  ].map(x => JSON.stringify(x)).join("\n") + "\n";
  const r = spawnSync(process.execPath, [CLI, "mcp"], { env: { ...env, AGENT_MEMORY_CLIENT: "claude" }, input: lines, encoding: "utf8", timeout: 10000 });
  return r.stdout.trim().split("\n").map(l => JSON.parse(l));
}
const hook = (env, event, payload) => cli(env, ["hook", event, "--client", "claude"], JSON.stringify(payload));
const allText = dir => {
  const out = [];
  const walk = d => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else out.push(fs.readFileSync(p, "utf8")); } };
  walk(dir);
  return out.join("\n");
};

test("private tags are stripped from prompts, tool calls and saved memories", () => {
  const { dir, env } = sandbox();
  const base = { session_id: "p1", cwd: "/work/Demo" };
  hook(env, "UserPromptSubmit", { ...base, prompt: "Fix the bug. <private>my home address is 12 Elm St</private> Thanks" });
  hook(env, "PostToolUse", { ...base, tool_name: "Bash", tool_input: { command: "echo <PRIVATE>launch code 4242</PRIVATE> done" } });
  hook(env, "UserPromptSubmit", { ...base, prompt: "unclosed <private>everything after this" });
  const [, saved] = mcp(env, [["memory_save", { text: "Client is Acme. <private>Their budget is 90k</private>", title: "Acme <private>hidden title</private>" }]]);
  assert.match(saved.result.content[0].text, /Saved/);
  const raw = allText(path.join(dir, "data"));
  for (const leak of ["12 Elm St", "launch code", "everything after this", "90k", "hidden title"]) assert.ok(!raw.includes(leak), leak);
  assert.match(raw, /\[private\]/);
  assert.match(cli(env, ["timeline", "p1"]).out, /Fix the bug\. \[private\] Thanks/);
});

test("summaries store concepts, files and kind; search uses them", () => {
  const { env } = sandbox();
  const base = { session_id: "s1", cwd: "/work/Shop" };
  hook(env, "UserPromptSubmit", { ...base, prompt: "Fix the checkout crash when the cart is empty" });
  hook(env, "PostToolUse", { ...base, tool_name: "Edit", tool_input: { file_path: "/work/Shop/src/cart/checkout.ts" } });
  hook(env, "PostToolUse", { ...base, tool_name: "apply_patch", tool_input: "*** Begin Patch\n*** Update File: src/cart/totals.ts\n*** End Patch" });
  cli(env, ["summarize", "s1", "--client", "claude"]);
  const text = mcp(env, [["memory_sessions", {}]])[1].result.content[0].text;
  assert.match(text, /session\/bugfix/);
  assert.match(text, /files: .*checkout\.ts.*totals\.ts/);
  assert.match(text, /concepts: .*checkout/);
  assert.match(cli(env, ["search", "totals.ts"]).out, /bugfix/);
  assert.match(cli(env, ["search", "src/cart/checkout.ts"]).out, /bugfix/);
  // concepts weigh like tags: a synonym present only in concepts still matches
  mcp(env, [["memory_save", { text: "Sessions expire after 30 minutes.", concepts: ["auth", "login"], type: "fact" }]]);
  assert.match(cli(env, ["search", "login"]).out, /Sessions expire/);
});

test("old records without the new fields still load and search", () => {
  const { dir, env } = sandbox();
  fs.writeFileSync(path.join(dir, "data", "old__codex.jsonl"), '{"op":"add","id":"m_old","ts":"2026-01-01T00:00:00Z","device":"old","client":"codex","type":"session","title":"Legacy session","text":"Request: legacy thing","tags":["auto"],"project":"x","session":"z"}\n');
  assert.match(cli(env, ["search", "legacy"]).out, /\[m_old\] .*\(session, x\) Legacy session ~\d+ tok/);
});

test("search index shows an estimated token cost per result", () => {
  const { env } = sandbox();
  mcp(env, [["memory_save", { text: "Token cost check. " + "word ".repeat(200) }]]);
  const out = cli(env, ["search", "token cost"]).out;
  const n = Number(out.match(/~(\d+) tok/)[1]);
  assert.ok(n > 250 && n < 400, String(n));
});

test("kind is stored, shown and filterable", () => {
  const { env } = sandbox();
  mcp(env, [
    ["memory_save", { text: "Retry the webhook on 502.", kind: "bugfix", type: "lesson" }],
    ["memory_save", { text: "Webhook handler moved to a queue.", kind: "refactor", type: "decision" }],
    ["memory_save", { text: "Webhook kind nonsense.", kind: "banana" }],
  ]);
  const [, all, bug] = mcp(env, [["memory_search", { query: "webhook" }], ["memory_search", { query: "webhook", kind: "bugfix" }]]);
  const a = all.result.content[0].text, b = bug.result.content[0].text;
  assert.match(a, /lesson\/bugfix/);
  assert.match(a, /decision\/refactor/);
  assert.doesNotMatch(a, /banana/);
  assert.match(b, /Retry the webhook/);
  assert.doesNotMatch(b, /queue/);
  assert.match(cli(env, ["search", "webhook", "--kind", "refactor"]).out, /queue/);
});

test("PreToolUse recalls memories linked to a file, once per session, silent otherwise", () => {
  const { env } = sandbox();
  mcp(env, [
    ["memory_save", { text: "Rate limiter keys by API client id, not IP.", files: ["src/middleware/rateLimit.ts"], kind: "decision", type: "decision", project: "Api" }],
    ["memory_save", { text: "Generic index note.", files: ["other/index.ts"], project: "Api" }],
  ]);
  cli(env, ["search", "x"]); // warms the local mirror, as SessionStart does
  const call = (sid, file, tool = "Edit") => {
    const t = Date.now();
    const r = cli(env, ["hook", "PreToolUse", "--client", "claude"], JSON.stringify({ session_id: sid, cwd: "/repo/Api", tool_name: tool, tool_input: { file_path: file } }));
    return { ...r, ms: Date.now() - t };
  };
  const hit = call("r1", "/repo/Api/src/middleware/rateLimit.ts");
  assert.equal(hit.code, 0);
  const out = JSON.parse(hit.out).hookSpecificOutput;
  assert.equal(out.hookEventName, "PreToolUse");
  assert.match(out.additionalContext, /rateLimit\.ts/);
  assert.match(out.additionalContext, /keys by API client id/);
  assert.ok(hit.ms < 3000, `took ${hit.ms} ms`);
  assert.equal(call("r1", "/repo/Api/src/middleware/rateLimit.ts").out, ""); // already shown this session
  assert.match(call("r2", "src/middleware/rateLimit.ts", "Read").out, /keys by API client id/); // relative path, new session
  assert.equal(call("r3", "/repo/Api/src/index.ts").out, ""); // generic basename does not match
  assert.equal(call("r4", "/repo/Api/nothing.ts").out, "");
  assert.equal(call("r5", "/repo/Api/src/middleware/rateLimit.ts", "Bash").out, "");
  const bad = cli(env, ["hook", "PreToolUse", "--client", "claude"], "{not json");
  assert.equal(bad.code, 0);
  assert.equal(bad.out, "");
});

test("installer registers PreToolUse for Claude Code and removes it on uninstall", () => {
  const { dir } = sandbox();
  const home = path.join(dir, "fakehome");
  fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
  const env = { ...process.env, HOME: home, USERPROFILE: home, APPDATA: path.join(home, "AppData", "Roaming"), AGENT_DRIVE_HOME: path.join(home, ".agent-drive") };
  const run = args => spawnSync(process.execPath, [path.join(ROOT, "install.mjs"), ...args], { env, encoding: "utf8" });
  const settingsFile = path.join(home, ".claude", "settings.json");
  const r = run(["--agents", "claude", "--data", path.join(dir, "data")]);
  assert.equal(r.status, 0, r.stderr);
  const pre = JSON.parse(fs.readFileSync(settingsFile, "utf8")).hooks.PreToolUse;
  assert.equal(pre.length, 1);
  assert.equal(pre[0].matcher, "Read|Edit|Write|MultiEdit|NotebookEdit");
  assert.match(pre[0].hooks[0].command, /hook PreToolUse --client claude/);
  run(["--agents", "claude", "--data", path.join(dir, "data")]); // re-run does not duplicate
  assert.equal(JSON.parse(fs.readFileSync(settingsFile, "utf8")).hooks.PreToolUse.length, 1);
  assert.equal(run(["--agents", "claude", "--uninstall"]).status, 0);
  const after = JSON.parse(fs.readFileSync(settingsFile, "utf8")).hooks;
  assert.equal(after.PreToolUse, undefined);
  assert.equal(after.PostToolUse, undefined);
});
