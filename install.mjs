#!/usr/bin/env node
// Agent Drive installer. Run once per device:
//   node install.mjs                         install for every agent found on this device
//   node install.mjs --agents claude,codex   only these agents
//   node install.mjs --data "<folder>"       keep memory in another synced folder
//   node install.mjs --print-config          print an MCP config for any other agent
//   node install.mjs --uninstall             remove Agent Drive from agent configs (memory is kept)
// Safe to re-run. Every file it changes is backed up first as <file>.bak-<date>-agent-drive.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(ROOT, "server", "memory.mjs").replace(/\\/g, "/");
const NODE = process.execPath.replace(/\\/g, "/");
const HOME = os.homedir();
const STAMP = new Date().toISOString().slice(0, 10);
const KEY = "agent-drive";
const OLD_KEYS = ["agent-memory"];
const MARK = "agent-drive";
const OLD_MARKS = ["agent-memory"];
const LOCAL_DIR = process.env.AGENT_DRIVE_HOME || path.join(HOME, ".agent-drive");

const args = process.argv.slice(2);
const flag = f => args.includes(f);
const val = f => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };
const UNINSTALL = flag("--uninstall");
const log = (...a) => console.log(...a);

// ---------- helpers ----------

function backup(file) {
  if (!fs.existsSync(file)) return;
  const b = `${file}.bak-${STAMP}-agent-drive`;
  if (!fs.existsSync(b)) fs.copyFileSync(file, b);
}
function readJson(file) {
  if (!fs.existsSync(file)) return {};
  try { return JSON.parse(fs.readFileSync(file, "utf8")); }
  catch { throw new Error(`${file} is not valid JSON; fix it or move it aside, then re-run`); }
}
function writeJson(file, obj) {
  backup(file);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(obj, null, 2) + "\n", "utf8");
}
const ours = cmd => typeof cmd === "string" && /memory\.mjs["']?\s+hook/.test(cmd);

function mcpEntry(client, withType = true) {
  const e = { command: NODE, args: [SERVER, "mcp"], env: { AGENT_MEMORY_CLIENT: client } };
  return withType ? { type: "stdio", ...e } : e;
}

// JSON configs that hold { mcpServers: { name: {...} } }
function setJsonMcp(file, client, label, withType = true) {
  const cfg = readJson(file);
  const had = !!cfg.mcpServers?.[KEY];
  cfg.mcpServers ??= {};
  for (const k of OLD_KEYS) delete cfg.mcpServers[k];
  if (UNINSTALL) {
    if (!had) return;
    delete cfg.mcpServers[KEY];
    writeJson(file, cfg);
    return log(`- ${label}: MCP server removed`);
  }
  cfg.mcpServers[KEY] = mcpEntry(client, withType);
  writeJson(file, cfg);
  log(`${had ? "~" : "+"} ${label}: MCP server ${had ? "updated" : "added"} (${file})`);
}

// PreToolUse only fires for file tools: it shows past work linked to the file being opened.
const MATCHERS = { PreToolUse: "Read|Edit|Write|MultiEdit|NotebookEdit" };

// Claude Code / Codex style hooks: { hooks: { Event: [ { matcher?, hooks: [ {type, command, timeout} ] } ] } }
function setHooks(file, client, events, label) {
  const cfg = readJson(file);
  cfg.hooks ??= {};
  let removed = 0;
  for (const ev of Object.keys(cfg.hooks)) {
    if (!Array.isArray(cfg.hooks[ev])) continue;
    const before = JSON.stringify(cfg.hooks[ev]);
    cfg.hooks[ev] = cfg.hooks[ev]
      .map(g => ({ ...g, hooks: (g.hooks || []).filter(h => !ours(h.command)) }))
      .filter(g => g.hooks.length);
    if (JSON.stringify(cfg.hooks[ev]) !== before) removed++;
    if (!cfg.hooks[ev].length) delete cfg.hooks[ev];
  }
  if (!UNINSTALL) {
    for (const ev of events) {
      const group = { hooks: [{ type: "command", command: `"${NODE}" "${SERVER}" hook ${ev} --client ${client}`, timeout: ev === "SessionStart" ? 15 : ev === "PreToolUse" ? 5 : 10 }] };
      if (MATCHERS[ev]) group.matcher = MATCHERS[ev];
      (cfg.hooks[ev] ??= []).push(group);
    }
  }
  if (UNINSTALL && !removed) return;
  writeJson(file, cfg);
  log(`${UNINSTALL ? "-" : "+"} ${label}: capture hooks ${UNINSTALL ? "removed" : `set (${events.join(", ")})`}`);
}

const INSTRUCTIONS = `<!-- ${MARK} -->
## Shared memory (Agent Drive)
Long-term memory shared by every agent on every device, synced through a cloud folder. Prompts and tool use are captured and summarized automatically.
- A memory brief is loaded at session start. Before work that depends on past decisions, call memory_search, then memory_get for detail.
- Save durable knowledge with memory_save: decisions and why, preferences and corrections, lessons, important facts. One idea per memory, self-contained. Set project for project-specific items.
- Correct outdated items with memory_update or memory_archive. Never save passwords, keys or tokens.
<!-- /${MARK} -->`;

function setInstructions(file, label) {
  const cur = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  let next = cur;
  for (const m of [MARK, ...OLD_MARKS]) {
    next = next.replace(new RegExp(`\\n?<!-- ${m} -->[\\s\\S]*?<!-- /${m} -->\\n?`, "g"), "\n");
  }
  if (!UNINSTALL) next = next.replace(/\s*$/, "\n\n") + INSTRUCTIONS + "\n";
  next = next.replace(/^\n+/, "");
  if (next === cur) return;
  if (UNINSTALL && next.trim() === cur.trim()) return;
  backup(file);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, next, "utf8");
  log(`${UNINSTALL ? "-" : "+"} ${label}: instructions ${UNINSTALL ? "removed" : "set"} (${file})`);
}

// Removes [mcp_servers.<name>] and its sub-tables from a TOML string.
function removeTomlServer(text, name) {
  const lines = text.split("\n");
  const out = [];
  let skipping = false;
  for (const line of lines) {
    const t = line.trim();
    const m = t.match(/^\[([^\]]+)\]$/);
    if (m) skipping = m[1] === `mcp_servers.${name}` || m[1].startsWith(`mcp_servers.${name}.`) ||
      m[1] === `mcp_servers."${name}"` || m[1].startsWith(`mcp_servers."${name}".`);
    if (!skipping) out.push(line);
  }
  return out.join("\n");
}

// ---------- agents ----------

const appData = process.env.APPDATA || path.join(HOME, "AppData", "Roaming");
const desktopCfg = process.platform === "win32" ? path.join(appData, "Claude", "claude_desktop_config.json")
  : process.platform === "darwin" ? path.join(HOME, "Library", "Application Support", "Claude", "claude_desktop_config.json")
  : path.join(HOME, ".config", "Claude", "claude_desktop_config.json");

const AGENTS = {
  claude: {
    label: "Claude Code",
    detect: () => fs.existsSync(path.join(HOME, ".claude")) || fs.existsSync(path.join(HOME, ".claude.json")),
    install() {
      // The Claude Code plugin already registers the MCP server and hooks; doing both would capture twice.
      const enabled = (() => { try { return readJson(path.join(HOME, ".claude", "settings.json")).enabledPlugins || {}; } catch { return {}; } })();
      if (!UNINSTALL && !flag("--force") && Object.keys(enabled).some(k => k.startsWith("agent-drive@") && enabled[k])) {
        return log("= Claude Code: the agent-drive plugin is enabled, so nothing to add here (use --force to install both)");
      }
      setJsonMcp(path.join(HOME, ".claude.json"), "claude", "Claude Code");
      setHooks(path.join(HOME, ".claude", "settings.json"), "claude", ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop", "SessionEnd", "PreCompact"], "Claude Code");
      setInstructions(path.join(HOME, ".claude", "CLAUDE.md"), "Claude Code");
    },
  },
  codex: {
    label: "Codex",
    detect: () => fs.existsSync(path.join(HOME, ".codex")),
    install() {
      const toml = path.join(HOME, ".codex", "config.toml");
      const cur = fs.existsSync(toml) ? fs.readFileSync(toml, "utf8") : "";
      let next = cur;
      for (const k of [KEY, ...OLD_KEYS]) next = removeTomlServer(next, k);
      if (!UNINSTALL) {
        next = next.replace(/\s*$/, "\n") +
          `\n[mcp_servers.${KEY}]\ncommand = '${NODE}'\nargs = ['${SERVER}', 'mcp']\n\n[mcp_servers.${KEY}.env]\nAGENT_MEMORY_CLIENT = 'codex'\n`;
      }
      if (next !== cur) {
        backup(toml);
        fs.mkdirSync(path.dirname(toml), { recursive: true });
        fs.writeFileSync(toml, next, "utf8");
        log(`${UNINSTALL ? "-" : "+"} Codex: MCP server ${UNINSTALL ? "removed" : "set"} (${toml})`);
      }
      setHooks(path.join(HOME, ".codex", "hooks.json"), "codex", ["SessionStart", "UserPromptSubmit", "PostToolUse", "Stop"], "Codex");
      setInstructions(path.join(HOME, ".codex", "AGENTS.md"), "Codex");
    },
  },
  gemini: {
    label: "Gemini CLI",
    detect: () => fs.existsSync(path.join(HOME, ".gemini")),
    install() {
      setJsonMcp(path.join(HOME, ".gemini", "settings.json"), "gemini", "Gemini CLI", false);
      setInstructions(path.join(HOME, ".gemini", "GEMINI.md"), "Gemini CLI");
    },
  },
  cursor: {
    label: "Cursor",
    detect: () => fs.existsSync(path.join(HOME, ".cursor")),
    install() { setJsonMcp(path.join(HOME, ".cursor", "mcp.json"), "cursor", "Cursor", false); },
  },
  windsurf: {
    label: "Windsurf",
    detect: () => fs.existsSync(path.join(HOME, ".codeium", "windsurf")),
    install() { setJsonMcp(path.join(HOME, ".codeium", "windsurf", "mcp_config.json"), "windsurf", "Windsurf", false); },
  },
  "claude-desktop": {
    label: "Claude Desktop",
    detect: () => fs.existsSync(path.dirname(desktopCfg)),
    install() { setJsonMcp(desktopCfg, "claude-desktop", "Claude Desktop", false); },
  },
};

// ---------- main ----------

if (flag("--help") || flag("-h")) {
  log(fs.readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").slice(1, 9).map(l => l.replace(/^\/\/ ?/, "")).join("\n"));
  process.exit(0);
}

if (flag("--print-config")) {
  log(JSON.stringify({ mcpServers: { [KEY]: mcpEntry("my-agent", false) } }, null, 2));
  log(`\nSet AGENT_MEMORY_CLIENT to a short name for the agent. Optional capture hooks: "${NODE}" "${SERVER}" hook <SessionStart|UserPromptSubmit|PostToolUse|Stop> --client my-agent (hook JSON on stdin).`);
  process.exit(0);
}

if (!fs.existsSync(SERVER)) { console.error(`server/memory.mjs not found under ${ROOT}`); process.exit(1); }
const major = Number(process.versions.node.split(".")[0]);
if (major < 18) { console.error(`Node 18+ required (found ${process.versions.node})`); process.exit(1); }

// Data folder: the repo's data/ by default, or --data <folder>.
let dataDir = path.join(ROOT, "data");
const dataArg = val("--data");
if (!UNINSTALL) {
  if (dataArg) {
    dataDir = path.resolve(dataArg);
    if (!fs.existsSync(path.dirname(dataDir))) { console.error(`Parent folder of ${dataDir} does not exist. Is your sync app running?`); process.exit(1); }
    fs.mkdirSync(LOCAL_DIR, { recursive: true });
    const cfgFile = path.join(LOCAL_DIR, "config.json");
    const cur = fs.existsSync(cfgFile) ? readJson(cfgFile) : {};
    writeJson(cfgFile, { ...cur, dataDir });
  } else {
    try { const c = readJson(path.join(LOCAL_DIR, "config.json")); if (c.dataDir) dataDir = c.dataDir; } catch {}
  }
  fs.mkdirSync(dataDir, { recursive: true });
}

const wanted = (val("--agents") || "auto").split(",").map(s => s.trim().toLowerCase()).filter(Boolean);
const picked = wanted.includes("auto") || wanted.includes("all")
  ? Object.keys(AGENTS).filter(k => wanted.includes("all") || AGENTS[k].detect())
  : wanted;
const unknown = picked.filter(k => !AGENTS[k]);
if (unknown.length) { console.error(`Unknown agent(s): ${unknown.join(", ")}. Known: ${Object.keys(AGENTS).join(", ")}`); process.exit(1); }

log(`Agent Drive ${UNINSTALL ? "uninstall" : "install"}\n  node:    ${NODE}\n  server:  ${SERVER}\n  memory:  ${dataDir}\n  device:  ${os.hostname()}\n  agents:  ${picked.join(", ") || "none found"}\n`);
for (const k of picked) {
  try { AGENTS[k].install(); }
  catch (e) { console.error(`! ${AGENTS[k].label}: ${e.message}`); }
}
log(UNINSTALL
  ? "\nRemoved from agent configs. Your memory files were not touched."
  : "\nDone. Restart your agents. Check anytime with: node server/memory.mjs doctor");
