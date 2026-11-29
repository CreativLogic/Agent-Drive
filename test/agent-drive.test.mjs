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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-drive-test-"));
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
    { jsonrpc: "2.0", method: "notifications/initialized" },
    ...calls.map((c, i) => ({ jsonrpc: "2.0", id: i + 1, method: "tools/call", params: { name: c[0], arguments: c[1] } })),
  ].map(x => JSON.stringify(x)).join("\n") + "\n";
  const r = spawnSync(process.execPath, [CLI, "mcp"], { env: { ...env, AGENT_MEMORY_CLIENT: "claude" }, input: lines, encoding: "utf8", timeout: 10000 });
  return r.stdout.trim().split("\n").map(l => JSON.parse(l));
}
const hook = (env, event, payload) => cli(env, ["hook", event, "--client", "claude"], JSON.stringify(payload));

test("MCP handshake lists tools", () => {
  const { env } = sandbox();
  const lines = [{ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }, { jsonrpc: "2.0", id: 2, method: "tools/list" }].map(x => JSON.stringify(x)).join("\n") + "\n";
  const r = spawnSync(process.execPath, [CLI, "mcp"], { env, input: lines, encoding: "utf8" });
  const [init, list] = r.stdout.trim().split("\n").map(l => JSON.parse(l));
  assert.equal(init.result.serverInfo.name, "agent-drive");
  const names = list.result.tools.map(t => t.name);
  for (const n of ["memory_search", "memory_get", "memory_save", "memory_sessions", "memory_timeline", "memory_archive"]) assert.ok(names.includes(n), n);
});

test("save, search, update, archive, restore", () => {
  const { env } = sandbox();
  const res = mcp(env, [["memory_save", { text: "Deploys go out on Tuesdays because QA runs Mondays.", type: "decision", project: "Web App" }]]);
  const id = res[1].result.content[0].text.match(/Saved (m_\w+)/)[1];
  const [, s1, , g, , , s2] = mcp(env, [
    ["memory_search", { query: "deploy tuesday" }],
    ["memory_update", { id, text: "Deploys go out on Wednesdays now." }],
    ["memory_get", { ids: [id] }],
    ["memory_archive", { id }],
    ["memory_search", { query: "deploys" }],
    ["memory_search", { query: "deploys", include_archived: true }],
  ]);
  assert.match(s1.result.content[0].text, new RegExp(id));
  assert.match(g.result.content[0].text, /Wednesdays/);
  const after = mcp(env, [["memory_search", { query: "deploys" }]])[1].result.content[0].text;
  assert.equal(after, "No matching memories.");
  assert.match(s2.result.content[0].text, /archived/);
  mcp(env, [["memory_archive", { id, restore: true }]]);
  assert.match(mcp(env, [["memory_search", { query: "deploys" }]])[1].result.content[0].text, new RegExp(id));
});

test("refuses secrets and de-duplicates", () => {
  const { env } = sandbox();
  const [, a] = mcp(env, [["memory_save", { text: "token ghp_" + "a".repeat(36) }]]);
  assert.equal(a.result.isError, true);
  const [, b, c] = mcp(env, [["memory_save", { text: "Use pnpm." }], ["memory_save", { text: "use pnpm." }]]);
  assert.match(b.result.content[0].text, /Saved/);
  assert.match(c.result.content[0].text, /Already saved/);
});

test("hooks capture, redact, summarize and brief", () => {
  const { env } = sandbox();
  const base = { session_id: "abc", cwd: "/work/Demo App" };
  hook(env, "UserPromptSubmit", { ...base, prompt: "Add login. password=hunter2" });
  hook(env, "PostToolUse", { ...base, tool_name: "Edit", tool_input: { file_path: "src/login.tsx" } });
  hook(env, "PostToolUse", { ...base, tool_name: "Bash", tool_input: { command: "npm test" }, tool_response: { is_error: true } });
  hook(env, "PostToolUse", { ...base, tool_name: "mcp__agent-drive__memory_search", tool_input: {} });
  const tl = cli(env, ["timeline", "abc"]).out;
  assert.match(tl, /3 observations/);
  assert.match(tl, /password=\[REDACTED\]/);
  assert.doesNotMatch(tl, /hunter2/);
  assert.match(tl, /npm test \[failed\]/);
  assert.match(cli(env, ["summarize", "abc", "--client", "claude"]).out, /summarized abc/);
  const start = JSON.parse(hook(env, "SessionStart", { session_id: "def", cwd: "/work/Demo App" }).out);
  const ctx = start.hookSpecificOutput.additionalContext;
  assert.match(ctx, /Recent sessions/);
  assert.match(ctx, /src\/login\.tsx/);
});

test("hooks are silent and never fail on bad input", () => {
  const { env } = sandbox();
  const r = cli(env, ["hook", "PostToolUse", "--client", "claude"], "not json");
  assert.equal(r.code, 0);
  assert.equal(r.out, "");
  const off = cli({ ...env, AGENT_DRIVE_DISABLE: "1" }, ["hook", "UserPromptSubmit", "--client", "claude"], JSON.stringify({ session_id: "x", prompt: "hi" }));
  assert.equal(off.out, "");
  assert.match(cli(env, ["timeline", "x"]).out, /No observations/);
});

test("persists offline: queues, reads the local mirror, then flushes", () => {
  const { dir, env } = sandbox();
  cli(env, ["add", "Synced before going offline"]);
  cli(env, ["search", "synced"]); // refreshes the local mirror
  const offline = { ...env, AGENT_MEMORY_DIR: path.join(dir, "unmounted-drive") };
  // still readable from the mirror? (different data dir, same local home)
  assert.match(cli(offline, ["add", "Written while offline"]).out, /queued/);
  assert.match(cli(offline, ["search", "offline"]).out, /Written while offline/);
  fs.mkdirSync(path.join(dir, "unmounted-drive"));
  assert.match(cli(offline, ["flush"]).out, /flushed 1/);
  const files = fs.readdirSync(path.join(dir, "unmounted-drive"));
  assert.equal(files.length, 1);
  assert.match(fs.readFileSync(path.join(dir, "unmounted-drive", files[0]), "utf8"), /Written while offline/);
});

test("mirror serves memories when the sync folder disappears", () => {
  const { dir, env } = sandbox();
  cli(env, ["add", "Mirror me please"]);
  cli(env, ["search", "mirror"]);
  fs.renameSync(path.join(dir, "data"), path.join(dir, "data-unmounted"));
  assert.match(cli(env, ["search", "mirror"]).out, /Mirror me please/);
});

test("two devices sync through one folder without sharing files", () => {
  const { dir, env } = sandbox();
  cli({ ...env, AGENT_MEMORY_DEVICE: "desktop", AGENT_MEMORY_CLIENT: "codex" }, ["add", "From the desktop"]);
  cli({ ...env, AGENT_MEMORY_DEVICE: "laptop", AGENT_MEMORY_CLIENT: "claude", AGENT_DRIVE_HOME: path.join(dir, "home2") }, ["add", "From the laptop"]);
  const files = fs.readdirSync(path.join(dir, "data")).filter(f => f.endsWith(".jsonl")).sort();
  assert.deepEqual(files, ["desktop__codex.jsonl", "laptop__claude.jsonl"]);
  const out = cli(env, ["search", "from"]).out;
  assert.match(out, /From the desktop/);
  assert.match(out, /From the laptop/);
});

test("survives a torn line from a half-synced file", () => {
  const { dir, env } = sandbox();
  fs.writeFileSync(path.join(dir, "data", "other__claude.jsonl"), '{"op":"add","id":"m_1","ts":"2026-01-01T00:00:00Z","device":"other","client":"claude","type":"fact","title":"Good line","text":"Good line","tags":[],"project":""}\n{"op":"add","id":"m_2","ts":');
  assert.match(cli(env, ["search", "good"]).out, /Good line/);
});
