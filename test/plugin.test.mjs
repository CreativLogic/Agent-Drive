// Claude Code plugin packaging: manifests, local-only default, setup, installer guard.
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
const json = p => JSON.parse(fs.readFileSync(path.join(ROOT, p), "utf8"));

// A device where Agent Drive was installed as a plugin and no folder was chosen yet.
function pluginSandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-drive-plugin-"));
  const env = { ...process.env, CLAUDE_PLUGIN_ROOT: ROOT, AGENT_DRIVE_HOME: path.join(dir, "home"), AGENT_DRIVE_SUMMARIZER: "none", AGENT_MEMORY_DEVICE: "laptop", AGENT_MEMORY_CLIENT: "claude", AGENT_DRIVE_DISABLE: "" };
  delete env.AGENT_MEMORY_DIR;
  return { dir, env };
}
const cli = (env, args, input) => {
  const r = spawnSync(process.execPath, [CLI, ...args], { env, input, encoding: "utf8" });
  return { out: r.stdout, err: r.stderr, code: r.status };
};

test("plugin manifests are valid and versions match", () => {
  const plugin = json(".claude-plugin/plugin.json"), market = json(".claude-plugin/marketplace.json"), pkg = json("package.json");
  const core = fs.readFileSync(path.join(ROOT, "server", "lib", "core.mjs"), "utf8").match(/VERSION = "([^"]+)"/)[1];
  assert.equal(plugin.name, "agent-drive");
  for (const v of [market.plugins[0].version, pkg.version, core]) assert.equal(v, plugin.version);
  assert.equal(market.plugins[0].name, plugin.name);
  assert.equal(market.plugins[0].source, "./");
  assert.deepEqual(plugin.mcpServers["agent-drive"].args, ["${CLAUDE_PLUGIN_ROOT}/server/memory.mjs", "mcp"]);
  for (const f of ["commands/setup.md", "commands/status.md", "skills/agent-drive-memory/SKILL.md"]) assert.ok(fs.existsSync(path.join(ROOT, f)), f);
});

test("plugin hooks match the installer's Claude Code hooks", () => {
  const { hooks } = json("hooks/hooks.json");
  const install = fs.readFileSync(path.join(ROOT, "install.mjs"), "utf8");
  const events = JSON.parse(install.match(/"claude", (\[[^\]]+\]), "Claude Code"\)/)[1]);
  assert.deepEqual(Object.keys(hooks).sort(), [...events].sort());
  for (const [ev, groups] of Object.entries(hooks)) {
    assert.match(groups[0].hooks[0].command, new RegExp(`^node "\\$\\{CLAUDE_PLUGIN_ROOT\\}/server/memory\\.mjs" hook ${ev} --client claude$`));
  }
  assert.equal(hooks.PreToolUse[0].matcher, install.match(/PreToolUse: "([^"]+)"/)[1]);
});

test("plugin install keeps memory locally until setup, and says so", () => {
  const { dir, env } = pluginSandbox();
  // Run the SessionStart hook exactly as Claude Code would, from hooks.json.
  const cmd = json("hooks/hooks.json").hooks.SessionStart[0].hooks[0].command.replace("${CLAUDE_PLUGIN_ROOT}", ROOT);
  const r = spawnSync(cmd, { shell: true, env, input: JSON.stringify({ session_id: "s1", cwd: dir }), encoding: "utf8" });
  assert.match(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, /this device only.*\/agent-drive:setup/);
  cli(env, ["add", "Plugin memory before setup"]);
  assert.ok(fs.readdirSync(path.join(dir, "home", "data")).some(f => f.endsWith(".jsonl")));
  assert.equal(fs.existsSync(path.join(ROOT, "data", "laptop__claude.jsonl")), false);
  assert.match(cli(env, ["doctor"]).out, /this device only/);
});

test("setup lists folders, moves local memory into the synced folder and keeps the local copy", () => {
  const { dir, env } = pluginSandbox();
  cli(env, ["add", "Moved to the cloud folder"]);
  assert.match(cli(env, ["setup"]).out, /Current memory folder: .*not synced/);
  fs.mkdirSync(path.join(dir, "My Drive"));
  const target = path.join(dir, "My Drive", "Agent-Drive-memory");
  const set = cli(env, ["setup", target]);
  assert.equal(set.code, 0, set.err);
  assert.match(set.out, /Copied 1 entries/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "home", "config.json"), "utf8")).dataDir, target);
  assert.match(fs.readFileSync(path.join(target, "laptop__claude.jsonl"), "utf8"), /Moved to the cloud folder/);
  assert.ok(fs.existsSync(path.join(dir, "home", "data", "laptop__claude.jsonl")), "local copy kept");
  const search = cli(env, ["search", "cloud folder"]).out;
  assert.match(search, /Moved to the cloud folder/);
  assert.doesNotMatch(cli(env, ["context"]).out, /this device only/);
  // Running setup again on the same folder copies nothing twice.
  assert.doesNotMatch(cli(env, ["setup", target]).out, /Copied/);
});

test("setup refuses a folder whose parent is missing (unmounted drive)", () => {
  const { dir, env } = pluginSandbox();
  const r = cli(env, ["setup", path.join(dir, "Z-unmounted", "Agent-Drive-memory")]);
  assert.equal(r.code, 1);
  assert.match(r.err, /does not exist/);
  assert.equal(fs.existsSync(path.join(dir, "Z-unmounted")), false);
});

test("memory_setup MCP tool reports and sets the folder", () => {
  const { dir, env } = pluginSandbox();
  fs.mkdirSync(path.join(dir, "Dropbox"));
  const target = path.join(dir, "Dropbox", "Agent-Drive-memory");
  const lines = [
    { jsonrpc: "2.0", id: 0, method: "initialize", params: {} },
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "memory_setup", arguments: {} } },
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "memory_setup", arguments: { data_dir: target } } },
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "memory_save", arguments: { text: "Saved after setup in the same server" } } },
  ].map(x => JSON.stringify(x)).join("\n") + "\n";
  const out = spawnSync(process.execPath, [CLI, "mcp"], { env, input: lines, encoding: "utf8", timeout: 10000 }).stdout.trim().split("\n").map(l => JSON.parse(l));
  assert.match(out[1].result.content[0].text, /Current memory folder/);
  assert.match(out[2].result.content[0].text, /Memory folder set to/);
  assert.match(fs.readFileSync(path.join(target, "laptop__claude.jsonl"), "utf8"), /Saved after setup/);
});

test("installer skips Claude Code when the plugin is enabled", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-drive-inst-"));
  const home = path.join(dir, "home");
  fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
  fs.mkdirSync(path.join(dir, "data"));
  fs.writeFileSync(path.join(home, ".claude", "settings.json"), JSON.stringify({ enabledPlugins: { "agent-drive@agent-drive": true } }));
  const env = { ...process.env, HOME: home, USERPROFILE: home, APPDATA: path.join(dir, "appdata"), AGENT_DRIVE_HOME: path.join(dir, "ad") };
  const r = spawnSync(process.execPath, [path.join(ROOT, "install.mjs"), "--agents", "claude", "--data", path.join(dir, "data")], { env, encoding: "utf8" });
  assert.match(r.stdout, /plugin is enabled/);
  assert.equal(fs.existsSync(path.join(home, ".claude.json")), false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, ".claude", "settings.json"), "utf8")).hooks, undefined);
  assert.equal(fs.existsSync(path.join(dir, "appdata")), false);
});
