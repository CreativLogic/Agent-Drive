// MCP stdio server (newline-delimited JSON-RPC 2.0). Works with any MCP client.

import {
  TYPES, KINDS, VERSION, loadMemories, addMemory, updateMemory, archiveMemory, search,
  fmtIndex, fmtFull, brief, stats, normProject, stripPrivate,
} from "./core.mjs";
import { timeline } from "./capture.mjs";
import { setupStatus, setupData } from "./setup.mjs";

const typeProp = { type: "string", enum: TYPES };
const kindProp = { type: "string", enum: KINDS, description: "Kind of work: bugfix, feature, decision, discovery, refactor or change." };
const conceptsProp = { type: "array", items: { type: "string" }, description: "3 to 8 search keywords, including synonyms." };
const filesProp = { type: "array", items: { type: "string" }, description: "File paths this memory is about (shown when those files are opened)." };

export const TOOLS = [
  {
    name: "memory_search",
    description: "Search shared memory (all devices and agents). Returns a compact index of ids, titles, kind and the estimated token cost of each; call memory_get for full text. Matches titles, text, tags, concepts and file paths. Use before work that may depend on past decisions, preferences or sessions.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Keywords or a file name/path. Empty returns the most recent." },
        project: { type: "string", description: "Limit to a project (plus global memories)." },
        type: typeProp,
        kind: kindProp,
        limit: { type: "number", description: "Default 15, max 50." },
        full: { type: "boolean", description: "Return full text instead of the index." },
        include_archived: { type: "boolean" },
      },
    },
  },
  {
    name: "memory_get",
    description: "Full text of memories by id.",
    inputSchema: { type: "object", properties: { ids: { type: "array", items: { type: "string" } } }, required: ["ids"] },
  },
  {
    name: "memory_sessions",
    description: "Recent session summaries (what was asked, done, learned, and next steps), newest first.",
    inputSchema: { type: "object", properties: { project: { type: "string" }, limit: { type: "number" } } },
  },
  {
    name: "memory_timeline",
    description: "Replay the captured prompts and tool calls of one session. Pass a session id, or the id of a memory that came from that session.",
    inputSchema: { type: "object", properties: { session: { type: "string" }, id: { type: "string" }, limit: { type: "number" } } },
  },
  {
    name: "memory_save",
    description: "Save a durable memory shared across all devices and agents: a decision and why, a preference or correction, a lesson, a fact, project state. One idea per memory, self-contained. Never save passwords, keys or tokens (they are refused).",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "The memory, self-contained, including why it matters." },
        title: { type: "string", description: "One-line summary (defaults to the first line)." },
        type: typeProp,
        project: { type: "string", description: "Project or folder name. Omit for global memories." },
        tags: { type: "array", items: { type: "string" } },
        kind: kindProp,
        concepts: conceptsProp,
        files: filesProp,
      },
      required: ["text"],
    },
  },
  {
    name: "memory_update",
    description: "Correct or extend an existing memory instead of saving a duplicate.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" }, text: { type: "string" }, title: { type: "string" }, type: typeProp, project: { type: "string" }, tags: { type: "array", items: { type: "string" } }, kind: kindProp, concepts: conceptsProp, files: filesProp },
      required: ["id"],
    },
  },
  {
    name: "memory_archive",
    description: "Archive a wrong or outdated memory. Nothing is deleted; pass restore=true to bring it back.",
    inputSchema: { type: "object", properties: { id: { type: "string" }, restore: { type: "boolean" } }, required: ["id"] },
  },
  {
    name: "memory_context",
    description: "The session-start brief for a project: recent sessions, project memories, global preferences, decisions and lessons.",
    inputSchema: { type: "object", properties: { project: { type: "string" }, limit: { type: "number" } } },
  },
  {
    name: "memory_stats",
    description: "Counts by device, agent, type and project, plus sync status.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "memory_setup",
    description: "Choose the synced folder that holds memory on this device. Without data_dir it shows the current folder and the cloud folders found (Google Drive, OneDrive, Dropbox, iCloud). With data_dir it saves that choice and copies any local-only memory into it. Only call with data_dir after the user picks a folder.",
    inputSchema: { type: "object", properties: { data_dir: { type: "string", description: "Folder to keep memory in, inside a synced cloud folder." } } },
  },
];

const queuedNote = ev => (ev?.status === "queued" || ev === "queued" ? " Sync folder unavailable: saved locally and queued; it syncs automatically." : "");

export function callTool(name, a = {}) {
  switch (name) {
    case "memory_search": {
      const res = search(loadMemories(), { query: a.query, project: a.project, type: a.type, kind: a.kind, limit: Math.min(a.limit || 15, 50), includeArchived: a.include_archived });
      if (!res.length) return "No matching memories.";
      return a.full ? res.map(fmtFull).join("\n\n") : res.map(fmtIndex).join("\n") + "\n\nmemory_get {ids} for full text.";
    }
    case "memory_get": {
      const all = loadMemories();
      return (a.ids || []).map(id => { const m = all.find(x => x.id === id); return m ? fmtFull(m) : `[${id}] not found`; }).join("\n\n");
    }
    case "memory_sessions": {
      const proj = normProject(a.project);
      const res = loadMemories().filter(m => m.type === "session" && !m.archived && (!proj || m.project === proj))
        .sort((x, y) => (x.updated < y.updated ? 1 : -1)).slice(0, Math.min(a.limit || 5, 30));
      return res.length ? res.map(fmtFull).join("\n\n") : "No session summaries yet.";
    }
    case "memory_timeline": {
      let session = a.session;
      if (!session && a.id) session = loadMemories().find(m => m.id === a.id)?.session;
      if (!session) return "Pass a session id, or the id of a memory that has one.";
      return timeline({ session, limit: Math.min(a.limit || 150, 500) });
    }
    case "memory_save": {
      const all = loadMemories().filter(m => !m.archived);
      const dupe = all.find(m => m.text.trim().toLowerCase() === stripPrivate(a.text || "").trim().toLowerCase());
      if (dupe) return `Already saved as ${dupe.id}. Use memory_update to change it.`;
      const ev = addMemory(a);
      const similar = search(all, { query: ev.title, project: ev.project, limit: 3 }).filter(m => m.type !== "session");
      return `Saved ${ev.id} (${ev.type}, ${ev.project || "global"}).${queuedNote(ev)}` +
        (similar.length ? `\nPossibly related (update or archive duplicates):\n${similar.map(fmtIndex).join("\n")}` : "");
    }
    case "memory_update": {
      if (!loadMemories().some(m => m.id === a.id)) throw new Error(`memory ${a.id} not found`);
      const r = updateMemory(a.id, a);
      return r ? `Updated ${a.id}.${queuedNote(r)}` : "Nothing to update.";
    }
    case "memory_archive": {
      if (!loadMemories().some(m => m.id === a.id)) throw new Error(`memory ${a.id} not found`);
      const r = archiveMemory(a.id, !!a.restore);
      return `${a.restore ? "Restored" : "Archived"} ${a.id}.${queuedNote(r)}`;
    }
    case "memory_context":
      return brief({ project: a.project, limit: a.limit || 25 });
    case "memory_stats":
      return JSON.stringify(stats(), null, 2);
    case "memory_setup":
      return a.data_dir ? setupData(a.data_dir) : setupStatus();
    default:
      throw new Error(`unknown tool ${name}`);
  }
}

export function runMcp() {
  let buf = "";
  const send = msg => process.stdout.write(JSON.stringify(msg) + "\n");
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", chunk => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line) handle(line);
    }
  });
  function handle(line) {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    const { id, method, params } = msg;
    if (id === undefined || id === null) return; // notification
    try {
      if (method === "initialize") {
        return send({ jsonrpc: "2.0", id, result: {
          protocolVersion: params?.protocolVersion || "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "agent-drive", version: VERSION },
          instructions: "Agent Drive: shared long-term memory across the user's devices and agents. Search before work that depends on past context (memory_search, then memory_get). Save durable decisions, preferences, lessons and facts with memory_save. Sessions are captured and summarized automatically when hooks are installed. Never save secrets.",
        } });
      }
      if (method === "ping") return send({ jsonrpc: "2.0", id, result: {} });
      if (method === "tools/list") return send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
      if (method === "tools/call") {
        try {
          return send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: callTool(params?.name, params?.arguments || {}) }] } });
        } catch (e) {
          return send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "Error: " + e.message }], isError: true } });
        }
      }
      if (method === "resources/list") return send({ jsonrpc: "2.0", id, result: { resources: [] } });
      if (method === "prompts/list") return send({ jsonrpc: "2.0", id, result: { prompts: [] } });
      send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
    } catch (e) {
      send({ jsonrpc: "2.0", id, error: { code: -32603, message: e.message } });
    }
  }
}
