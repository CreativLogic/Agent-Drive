#!/usr/bin/env node
// Agent Drive: persistent, cross-device memory for AI agents (Claude Code, Codex, any MCP client),
// stored in a folder you already sync (Google Drive, OneDrive, Dropbox, iCloud Drive, Syncthing).
// Zero dependencies. MIT. https://github.com/CreativLogic/Agent-Drive
//
//   node memory.mjs mcp                          MCP stdio server (default)
//   node memory.mjs hook <Event> --client <name> lifecycle hook (reads hook JSON on stdin)
//   node memory.mjs context [--project p]        print the session brief
//   node memory.mjs search <query> [--project p] [--kind bugfix|feature|decision|discovery|refactor|change]
//   node memory.mjs add <text> [--type t] [--project p] [--tags a,b]
//   node memory.mjs sessions [--project p]
//   node memory.mjs timeline <session-id>
//   node memory.mjs summarize <session-id> [--client c]
//   node memory.mjs viewer [--port 37778]
//   node memory.mjs export [file]                one-file backup of everything
//   node memory.mjs flush                        push queued offline changes now
//   node memory.mjs setup [folder]               show cloud folders found, or keep memory in <folder>
//   node memory.mjs doctor                       check setup and sync status

import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { cfg, setClient, stats, brief, flushOutbox, pendingCount, readEvents, readState, syncAvailable } from "./lib/core.mjs";
import { runHook, summarize, timeline } from "./lib/capture.mjs";
// The MCP server and viewer load on demand, so hooks (which run on every tool call) read fewer files.
const callTool = async (...a) => (await import("./lib/mcp.mjs")).callTool(...a);

function opt(args, flag) {
  const i = args.indexOf(flag);
  if (i < 0) return undefined;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
}

function readStdin(ms = 3000) {
  return new Promise(resolve => {
    if (process.stdin.isTTY) return resolve("");
    let s = "";
    const t = setTimeout(() => resolve(s), ms);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", c => (s += c));
    process.stdin.on("end", () => { clearTimeout(t); resolve(s); });
    process.stdin.on("error", () => { clearTimeout(t); resolve(s); });
  });
}

const [mode = "mcp", ...rest] = process.argv.slice(2);
const client = opt(rest, "--client");
if (client) setClient(client);

try {
  switch (mode) {
    case "mcp": (await import("./lib/mcp.mjs")).runMcp(); break;
    case "hook":
    case "hook-session-start": {
      // Hooks must never break or slow down the agent: every failure exits 0 silently.
      const event = mode === "hook" ? rest[0] : "SessionStart";
      let input = {};
      try { input = JSON.parse((await readStdin()) || "{}"); } catch {}
      try { const out = runHook(event, input, client); if (out) process.stdout.write(out); } catch {}
      process.exit(0);
    }
    case "context": console.log(brief({ project: opt(rest, "--project") ?? process.cwd() })); break;
    case "search": { const project = opt(rest, "--project"), kind = opt(rest, "--kind"); console.log(await callTool("memory_search", { query: rest.join(" "), project, kind })); break; }
    case "add": {
      const type = opt(rest, "--type"), project = opt(rest, "--project"), tags = opt(rest, "--tags");
      console.log(await callTool("memory_save", { text: rest.join(" "), type, project, tags: tags ? tags.split(",") : [] }));
      break;
    }
    case "sessions": console.log(await callTool("memory_sessions", { project: opt(rest, "--project"), limit: 10 })); break;
    case "timeline": console.log(timeline({ session: rest[0], limit: 500 })); break;
    case "summarize": console.log(summarize(rest[0], client || cfg.client)); break;
    case "viewer": (await import("./lib/viewer.mjs")).runViewer(Number(opt(rest, "--port") || 37778)); break;
    case "flush": console.log(`flushed ${flushOutbox()} queued event(s); ${pendingCount()} still queued`); break;
    case "export": {
      const file = rest[0] || `agent-drive-export-${new Date().toISOString().slice(0, 10)}.jsonl`;
      const events = [...readEvents("mem").map(e => ({ kind: "mem", ...e })), ...readEvents("obs").map(e => ({ kind: "obs", ...e }))];
      fs.writeFileSync(file, events.map(e => JSON.stringify(e)).join("\n") + "\n", "utf8");
      console.log(`exported ${events.length} events to ${file}`);
      break;
    }
    case "setup": { const { setupStatus, setupData } = await import("./lib/setup.mjs"); console.log(rest.length ? setupData(rest.join(" ")) : setupStatus()); break; }
    case "stats": console.log(JSON.stringify(stats(), null, 2)); break;
    case "doctor": {
      const s = stats();
      const has = cmd => spawnSync(process.platform === "win32" ? `${cmd} --version` : cmd, process.platform === "win32" ? [] : ["--version"], { encoding: "utf8", shell: process.platform === "win32", timeout: 20e3 }).status === 0;
      const pendingSessions = Object.values(readState().sessions || {}).filter(x => x.count > (x.summarized || 0)).length;
      console.log([
        `Agent Drive ${s.version}`,
        `data folder:     ${s.dataDir} ${s.localOnly ? "(this device only: run setup to sync across devices)" : syncAvailable() ? "(ok)" : "(NOT AVAILABLE: is your sync app running and the folder created?)"}`,
        `installed as:    ${s.plugin ? "Claude Code plugin" : "git clone + install.mjs"}`,
        `local folder:    ${s.localDir}`,
        `this writer:     ${s.writer}`,
        `memories:        ${s.active} active / ${s.total} total, from ${Object.keys(s.byDevice).length} device(s)`,
        `queued offline:  ${s.pendingQueued}`,
        `sessions waiting for a summary: ${pendingSessions}`,
        `summarizers:     claude ${has("claude") ? "found" : "missing"}, codex ${has("codex") ? "found" : "missing"} (falls back to a heuristic summary)`,
      ].join("\n"));
      break;
    }
    default:
      console.error("modes: mcp | hook <Event> | context | search | add | sessions | timeline | summarize | viewer | export | flush | setup | stats | doctor");
      process.exit(2);
  }
} catch (e) {
  console.error("Error:", e.message);
  process.exit(1);
}
