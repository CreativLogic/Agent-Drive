// Agent Drive core: config, durable storage, memories, search, session brief.
// Storage model
//   <dataDir>/<device>__<client>.jsonl                 memory events (add/update/archive/restore)
//   <dataDir>/sessions/<YYYY-MM>/<device>__<client>.jsonl  captured observations (prompts, tool use)
// Every writer appends only to its own files, so a sync client (Google Drive, OneDrive,
// Dropbox, iCloud, Syncthing) never sees two devices editing the same file.
// Persistence
//   - every append is fsynced
//   - if the synced folder is unavailable (drive not mounted, offline), events queue in
//     ~/.agent-drive/outbox and flush automatically on the next write
//   - every read refreshes a local mirror (~/.agent-drive/mirror) so memory still loads offline
//   - nothing is ever deleted: archive hides a memory, restore brings it back

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(HERE, "..", "..");
export const SERVER_ENTRY = path.join(ROOT, "server", "memory.mjs");
export const VERSION = "1.2.0";

const clean = s => String(s || "").toLowerCase().replace(/[^a-z0-9-]/g, "") || "unknown";

const LOCAL_DIR = process.env.AGENT_DRIVE_HOME || path.join(os.homedir(), ".agent-drive");
let fileCfg = {};
try { fileCfg = JSON.parse(fs.readFileSync(path.join(LOCAL_DIR, "config.json"), "utf8")); } catch { /* optional */ }

// Installed as a Claude Code plugin, the code lives in a plugin cache that is replaced on every
// update, so memory must never default to <repo>/data there.
export const IS_PLUGIN = (!!process.env.CLAUDE_PLUGIN_ROOT && path.resolve(process.env.CLAUDE_PLUGIN_ROOT) === ROOT)
  || /[\\/]plugins[\\/](cache|marketplaces)[\\/]/.test(ROOT);
export const CONFIG_FILE = path.join(LOCAL_DIR, "config.json");
// Local-only fallback for plugin installs that have not picked a synced folder yet (/agent-drive:setup).
export const LOCAL_DATA_DIR = path.join(LOCAL_DIR, "data");

// Data folder precedence: AGENT_MEMORY_DIR env, ~/.agent-drive/config.json "dataDir",
// then <repo>/data (git clone) or ~/.agent-drive/data (plugin install, local only until setup).
const defaultDataDir = () => {
  if (!IS_PLUGIN) return path.join(ROOT, "data");
  try { fs.mkdirSync(LOCAL_DATA_DIR, { recursive: true }); } catch {}
  return LOCAL_DATA_DIR;
};
export const cfg = {
  dataDir: process.env.AGENT_MEMORY_DIR || fileCfg.dataDir || defaultDataDir(),
  localDir: LOCAL_DIR,
  device: clean(process.env.AGENT_MEMORY_DEVICE || os.hostname()),
  client: clean(process.env.AGENT_MEMORY_CLIENT || "unknown"),
};
export function setClient(c) { if (c) cfg.client = clean(c); }
// True when memory only lives on this device (plugin install with no synced folder chosen yet).
export const isLocalOnly = () => path.resolve(cfg.dataDir) === path.resolve(LOCAL_DATA_DIR);

export const TYPES = ["fact", "decision", "preference", "project", "lesson", "reference", "session", "todo"];
// What kind of work a session or memory came from (set by the summarizer, optional on manual saves).
export const KINDS = ["bugfix", "feature", "decision", "discovery", "refactor", "change"];

// ---------- paths ----------

const writerFile = () => `${cfg.device}__${cfg.client}.jsonl`;
export const monthOf = ts => String(ts || new Date().toISOString()).slice(0, 7);
function sharedPath(kind, ts) {
  return kind === "mem"
    ? path.join(cfg.dataDir, writerFile())
    : path.join(cfg.dataDir, "sessions", monthOf(ts), writerFile());
}
export const localPath = (...p) => path.join(cfg.localDir, ...p);

// The synced folder must already exist (the installer creates it). We never create it
// on the fly, because an unmounted cloud drive path would silently become a local folder.
export function syncAvailable() {
  try {
    if (!fs.statSync(cfg.dataDir).isDirectory()) return false;
    fs.accessSync(cfg.dataDir, fs.constants.W_OK);
    return true;
  } catch { return false; }
}

// ---------- durable append ----------

function appendDurable(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let prefix = "";
  try {
    const st = fs.statSync(file);
    if (st.size > 0) {
      const fd = fs.openSync(file, "r");
      const b = Buffer.alloc(1);
      fs.readSync(fd, b, 0, 1, st.size - 1);
      fs.closeSync(fd);
      if (b[0] !== 10) prefix = "\n"; // repair a torn last line before appending
    }
  } catch { /* new file */ }
  const fd = fs.openSync(file, "a");
  try {
    fs.writeSync(fd, prefix + text);
    try { fs.fsyncSync(fd); } catch { /* some network filesystems refuse fsync */ }
  } finally { fs.closeSync(fd); }
}

function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, text, "utf8");
  fs.renameSync(tmp, file);
}

// Returns "synced" or "queued".
export function writeEvent(kind, ev) {
  const line = JSON.stringify(ev) + "\n";
  if (syncAvailable()) {
    try {
      flushOutbox();
      appendDurable(sharedPath(kind, ev.ts), line);
      return "synced";
    } catch { /* fall through to the local queue */ }
  }
  appendDurable(localPath("outbox", `${kind}.jsonl`), line);
  return "queued";
}

function outboxFiles(kind) {
  const dir = localPath("outbox");
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  return names
    .filter(n => n === `${kind}.jsonl` || n.startsWith(`${kind}.jsonl.flushing-`))
    .map(n => path.join(dir, n));
}

// Moves queued events into the synced folder. Safe to call from many processes at once:
// each claims the queue with an atomic rename, and readers de-duplicate events.
export function flushOutbox() {
  if (!syncAvailable()) return 0;
  let moved = 0;
  for (const kind of ["mem", "obs"]) {
    for (const f of outboxFiles(kind)) {
      let claim = f;
      if (f.endsWith(".jsonl")) {
        claim = `${f}.flushing-${process.pid}-${Date.now()}`;
        try { fs.renameSync(f, claim); } catch { continue; }
      } else {
        // a claim left behind by a crashed process: take it over after 5 minutes
        try { if (Date.now() - fs.statSync(f).mtimeMs < 5 * 60e3) continue; } catch { continue; }
      }
      const lines = fs.readFileSync(claim, "utf8").split("\n").filter(l => l.trim());
      const byTarget = new Map();
      for (const l of lines) {
        let ts;
        try { ts = JSON.parse(l).ts; } catch { continue; }
        const target = sharedPath(kind, ts);
        if (!byTarget.has(target)) byTarget.set(target, []);
        byTarget.get(target).push(l);
      }
      for (const [target, ls] of byTarget) appendDurable(target, ls.join("\n") + "\n");
      moved += lines.length;
      fs.renameSync(claim, localPath("outbox", `flushed-${kind}-${Date.now()}-${process.pid}.jsonl`));
    }
  }
  return moved;
}

export function pendingCount() {
  let n = 0;
  for (const kind of ["mem", "obs"]) for (const f of outboxFiles(kind)) {
    try { n += fs.readFileSync(f, "utf8").split("\n").filter(l => l.trim()).length; } catch {}
  }
  return n;
}

// ---------- reading ----------

function listJsonl(dir, recursive) {
  const out = [];
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory() && recursive) out.push(...listJsonl(p, true));
    else if (e.isFile() && e.name.endsWith(".jsonl")) out.push(p);
  }
  return out;
}

function parseInto(text, out) {
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* partial line mid-sync */ }
  }
}

function mirrorCopy(file, text) {
  try {
    if (fs.existsSync(file) && fs.statSync(file).size === Buffer.byteLength(text)) return;
    writeAtomic(file, text);
  } catch { /* mirror is best effort */ }
}

// kind: "mem" | "obs". opts.months limits observation months, e.g. ["2026-11"].
export function readEvents(kind, opts = {}) {
  const events = [];
  const sharedDir = kind === "mem" ? cfg.dataDir : path.join(cfg.dataDir, "sessions");
  const mirrorDir = localPath("mirror", kind);
  const recursive = kind !== "mem";
  const wanted = f => !opts.months || opts.months.some(m => f.includes(`${path.sep}${m}${path.sep}`));
  // opts.local: read the local mirror when it has data (fast path for hooks that must not wait on a cloud drive).
  const mirrorFiles = opts.local ? listJsonl(mirrorDir, recursive).filter(wanted) : [];
  if (mirrorFiles.length) {
    for (const f of mirrorFiles) { try { parseInto(fs.readFileSync(f, "utf8"), events); } catch {} }
  } else if (syncAvailable()) {
    for (const f of listJsonl(sharedDir, recursive).filter(wanted)) {
      let text;
      try { text = fs.readFileSync(f, "utf8"); } catch { continue; }
      parseInto(text, events);
      mirrorCopy(path.join(mirrorDir, path.relative(sharedDir, f)), text);
    }
  } else {
    for (const f of listJsonl(mirrorDir, recursive).filter(wanted)) {
      try { parseInto(fs.readFileSync(f, "utf8"), events); } catch {}
    }
  }
  for (const f of outboxFiles(kind)) { try { parseInto(fs.readFileSync(f, "utf8"), events); } catch {} }
  const seen = new Set();
  const unique = events.filter(e => {
    const k = `${e.op}|${e.id || ""}|${e.ts}|${e.device}|${e.client}|${e.session || ""}|${e.text?.length || 0}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  unique.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
  return unique;
}

// ---------- memories ----------

export const now = () => new Date().toISOString();
const newId = () => "m_" + Date.now().toString(36) + crypto.randomBytes(3).toString("hex");

export function normProject(p) {
  if (!p) return "";
  return String(p).trim().toLowerCase().replace(/[\\/]+$/, "").split(/[\\/]/).pop().replace(/\s+/g, "-");
}

const SECRET_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/,
  /\b(sk|pk|rk)[-_](live|test|proj|ant)?[-_]?[A-Za-z0-9_-]{20,}/,
  /\bgh[pousr]_[A-Za-z0-9]{30,}/,
  /\bgithub_pat_[A-Za-z0-9_]{30,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/,
  /\bAIza[0-9A-Za-z_-]{35}\b/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
];
export function looksSecret(s) { return SECRET_PATTERNS.some(re => re.test(String(s || ""))); }
// <private>...</private> marks text that must never be stored. An unclosed tag hides everything after it.
export function stripPrivate(s) {
  return String(s ?? "").replace(/<private>[\s\S]*?(<\/private>|$)/gi, "[private]");
}
export function redact(s) {
  let out = stripPrivate(s);
  for (const re of SECRET_PATTERNS) out = out.replace(new RegExp(re.source, "g"), "[REDACTED]");
  return out.replace(/\b(password|passwd|pwd|secret|token|api[_-]?key)(\s*[:=]\s*)("[^"]*"|'[^']*'|\S+)/gi, "$1$2[REDACTED]");
}
function assertNoSecrets(s) {
  if (looksSecret(s)) throw new Error("refused: this looks like a key, token or private key. Keep secrets in a password manager, not shared memory.");
}

export function loadMemories(opts = {}) {
  const mem = new Map();
  for (const e of readEvents("mem", opts)) {
    if (e.op === "add") mem.set(e.id, { ...e, archived: false, updated: e.ts });
    else if (!mem.has(e.id)) continue;
    else if (e.op === "update") Object.assign(mem.get(e.id), e.fields || {}, { updated: e.ts });
    else if (e.op === "archive") Object.assign(mem.get(e.id), { archived: true, updated: e.ts });
    else if (e.op === "restore") Object.assign(mem.get(e.id), { archived: false, updated: e.ts });
  }
  for (const m of mem.values()) delete m.op;
  return [...mem.values()];
}

function toTags(tags) {
  if (Array.isArray(tags)) return tags.map(String).map(s => s.trim()).filter(Boolean);
  return tags ? String(tags).split(",").map(s => s.trim()).filter(Boolean) : [];
}
export function toConcepts(c) {
  return [...new Set(toTags(c).map(x => stripPrivate(x).toLowerCase().slice(0, 40)).filter(x => x && x !== "[private]"))].slice(0, 8);
}
export function toFiles(f) {
  return [...new Set(toTags(f).map(x => stripPrivate(x).replace(/^["']|["']$/g, "").slice(0, 260)).filter(x => x && x !== "[private]"))].slice(0, 20);
}
export const toKind = k => (KINDS.includes(String(k || "").toLowerCase()) ? String(k).toLowerCase() : undefined);

export function addMemory({ text, title, type, tags, project, session, kind, concepts, files }) {
  if (!text || !String(text).trim()) throw new Error("text is required");
  text = stripPrivate(text);
  if (title) title = stripPrivate(title);
  assertNoSecrets(text); assertNoSecrets(title);
  const ev = {
    op: "add", id: newId(), ts: now(), device: cfg.device, client: cfg.client,
    type: TYPES.includes(type) ? type : "fact",
    title: String(title || String(text).trim().split("\n")[0]).slice(0, 120),
    text: String(text).trim(),
    tags: toTags(tags),
    project: normProject(project),
  };
  if (session) ev.session = String(session);
  if (toKind(kind)) ev.kind = toKind(kind);
  const c = toConcepts(concepts), f = toFiles(files);
  if (c.length) ev.concepts = c;
  if (f.length) ev.files = f;
  ev.status = writeEvent("mem", ev);
  return ev;
}

export function updateMemory(id, fields) {
  const clean = {};
  for (const k of ["text", "title", "type"]) if (fields[k] !== undefined) clean[k] = stripPrivate(fields[k]);
  if (fields.tags !== undefined) clean.tags = toTags(fields.tags);
  if (fields.concepts !== undefined) clean.concepts = toConcepts(fields.concepts);
  if (fields.files !== undefined) clean.files = toFiles(fields.files);
  if (fields.kind !== undefined && toKind(fields.kind)) clean.kind = toKind(fields.kind);
  if (fields.project !== undefined) clean.project = normProject(fields.project);
  if (clean.type && !TYPES.includes(clean.type)) delete clean.type;
  assertNoSecrets(clean.text); assertNoSecrets(clean.title);
  if (!Object.keys(clean).length) return null;
  return writeEvent("mem", { op: "update", id, ts: now(), device: cfg.device, client: cfg.client, fields: clean });
}

export function archiveMemory(id, restore = false) {
  return writeEvent("mem", { op: restore ? "restore" : "archive", id, ts: now(), device: cfg.device, client: cfg.client });
}

// ---------- search ----------

const STOP = new Set("the a an and or of to in on for is are was were be with at by it this that from as i my me we our you your".split(" "));
export const tokens = s => String(s || "").toLowerCase().split(/[^a-z0-9$%]+/).filter(w => w && !STOP.has(w));

export const normPath = p => String(p || "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
export const baseName = p => normPath(p).split("/").pop();

export function search(all, { query, project, type, kind, limit = 10, includeArchived = false }) {
  const q = tokens(query);
  const phrase = String(query || "").toLowerCase().trim();
  const proj = normProject(project);
  const nowMs = Date.now();
  const scored = [];
  for (const m of all) {
    if (m.archived && !includeArchived) continue;
    if (type && m.type !== type) continue;
    if (kind && m.kind !== kind) continue;
    if (proj && m.project && m.project !== proj) continue;
    let score = 0;
    if (q.length) {
      const title = tokens(m.title), body = tokens(m.text), tags = (m.tags || []).flatMap(tokens);
      const concepts = (m.concepts || []).flatMap(tokens), fileToks = (m.files || []).flatMap(tokens);
      const hit = (arr, w, wt) => arr.reduce((s, x) => s + (x === w ? wt : w.length > 2 && x.startsWith(w) ? wt * 0.5 : 0), 0);
      for (const w of q) score += hit(title, w, 3) + Math.min(hit(body, w, 1), 4) + hit(tags, w, 2) + hit(concepts, w, 2) + Math.min(hit(fileToks, w, 1.5), 3);
      if (phrase.length > 3 && `${m.title} ${m.text}`.toLowerCase().includes(phrase)) score += 5;
      // a query that names a file: match on basename or on the path
      const qp = normPath(phrase);
      if (qp.length > 3 && /[./]/.test(qp) && (m.files || []).some(f => baseName(f) === qp || normPath(f).includes(qp))) score += 5;
      if (score === 0) continue;
    }
    score += 1 / (1 + (nowMs - Date.parse(m.updated || m.ts)) / 86400000 / 30); // recency
    if (proj && m.project === proj) score += 0.5;
    scored.push({ m, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map(s => s.m);
}

// Rough token cost of reading a memory with memory_get (about 4 characters per token).
export const tokenCost = m => Math.max(1, Math.ceil(fmtFull(m).length / 4));
export const typeLabel = m => m.type + (m.kind && m.kind !== m.type ? "/" + m.kind : "");

export function fmtIndex(m) {
  return `[${m.id}] ${String(m.updated || m.ts).slice(0, 10)} (${typeLabel(m)}${m.project ? ", " + m.project : ""}) ${m.title}${m.archived ? " [archived]" : ""} ~${tokenCost(m)} tok`;
}

// Memories and session summaries linked to a file path. Full-path suffix matches always count;
// a bare basename match counts only for distinctive names (not index.js, README.md, ...).
const GENERIC_BASENAMES = /^(index|main|mod|lib|app|readme|package|package-lock|config|settings|__init__|setup|makefile|dockerfile|cargo|pyproject|tsconfig|\.env|claude|agents)(\.[a-z0-9]+)*$/;
export function linkedToFile(all, file, { project, excludeSession, limit = 5 } = {}) {
  const target = normPath(file), base = baseName(file);
  if (!target || !base) return [];
  const proj = normProject(project);
  const suffix = (a, b) => a === b || a.endsWith("/" + b) || b.endsWith("/" + a);
  const scored = [];
  for (const m of all) {
    if (m.archived || !m.files?.length) continue;
    if (excludeSession && m.session === excludeSession) continue;
    let best = 0;
    for (const f of m.files) {
      const nf = normPath(f);
      if (nf.includes("/") && suffix(nf, target)) best = Math.max(best, 3);
      else if (baseName(nf) === base && !GENERIC_BASENAMES.test(base)) best = Math.max(best, 1);
    }
    if (!best) continue;
    // a basename match in another project is a coincidence
    if (best < 3 && proj && m.project && m.project !== proj) continue;
    scored.push({ m, best });
  }
  scored.sort((a, b) => b.best - a.best || (a.m.updated < b.m.updated ? 1 : -1));
  return scored.slice(0, limit).map(s => s.m);
}

export function fmtFull(m) {
  const tags = m.tags?.length ? ` #${m.tags.join(" #")}` : "";
  const extra = [m.concepts?.length ? `concepts: ${m.concepts.join(", ")}` : "", m.files?.length ? `files: ${m.files.join(", ")}` : ""].filter(Boolean);
  const meta = [typeLabel(m), m.project || "global", String(m.updated || m.ts).slice(0, 10), `${m.device}/${m.client}`, m.session ? `session ${m.session}` : ""].filter(Boolean).join(" | ");
  return `[${m.id}] ${m.title}${tags}\n  (${meta}${m.archived ? " | ARCHIVED" : ""})\n  ${m.text.replace(/\n/g, "\n  ")}${extra.length ? "\n  " + extra.join("\n  ") : ""}`;
}

const byUpdatedDesc = (a, b) => (a.updated < b.updated ? 1 : a.updated > b.updated ? -1 : 0);

// The context injected at session start: recent session summaries, project memories,
// global preferences/decisions/lessons, then recent items.
export function brief({ project, limit = 25, sessions = 3 }) {
  const all = loadMemories().filter(m => !m.archived);
  const proj = normProject(project);
  const online = syncAvailable();
  const pending = pendingCount();
  const head = [`# Agent Drive memory (${all.length} memories across your devices${proj ? `, project: ${proj}` : ""})`];
  if (isLocalOnly()) head.push("Memory is stored on this device only. Run /agent-drive:setup to sync it across devices through Google Drive, OneDrive, Dropbox or iCloud.");
  if (!online) head.push(`Sync folder unavailable: showing the local copy${pending ? `, ${pending} change(s) queued` : ""}. Changes sync when it is back.`);

  const recentSessions = all.filter(m => m.type === "session" && (!proj || m.project === proj)).sort(byUpdatedDesc).slice(0, sessions);
  const others = all.filter(m => m.type !== "session");
  const seen = new Set(), pick = [];
  const take = arr => { for (const m of arr) { if (pick.length >= limit) return; if (!seen.has(m.id)) { seen.add(m.id); pick.push(m); } } };
  take(others.filter(m => proj && m.project === proj).sort(byUpdatedDesc));
  take(others.filter(m => !m.project && ["preference", "decision", "lesson"].includes(m.type)).sort(byUpdatedDesc));
  take(others.filter(m => !m.project || m.project === proj).sort(byUpdatedDesc).slice(0, 8));

  if (!recentSessions.length && !pick.length) {
    return [...head, "Nothing stored for this project yet. memory_search looks across everything; memory_save adds durable facts."].join("\n");
  }
  const lines = [...head];
  if (recentSessions.length) {
    lines.push("", "## Recent sessions");
    for (const s of recentSessions) {
      const next = (s.text.match(/^Next steps: (.+)$/m) || [])[1];
      const done = (s.text.match(/^Completed: (.+)$/m) || [])[1];
      lines.push(`- ${String(s.updated).slice(0, 10)} ${s.client}: ${s.title}${done ? ` | done: ${done.slice(0, 200)}` : ""}${next ? ` | next: ${next.slice(0, 200)}` : ""}`);
    }
  }
  if (pick.length) {
    lines.push("", "## Memories");
    for (const m of pick) {
      const body = m.text !== m.title ? ": " + m.text.replace(/\s+/g, " ").slice(0, 240) : "";
      lines.push(`- [${m.id}] (${typeLabel(m)}${m.project ? ", " + m.project : ""}) ${m.title}${body}`);
    }
  }
  lines.push("", "memory_search finds more (returns ids), memory_get shows full text, memory_timeline replays a session, memory_save stores durable facts.");
  return lines.join("\n");
}

export function stats() {
  const all = loadMemories();
  const count = key => all.reduce((o, m) => ((o[m[key] || "global"] = (o[m[key] || "global"] || 0) + 1), o), {});
  return {
    version: VERSION, dataDir: cfg.dataDir, localDir: cfg.localDir, syncAvailable: syncAvailable(), localOnly: isLocalOnly(), plugin: IS_PLUGIN,
    pendingQueued: pendingCount(), writer: writerFile(),
    total: all.length, active: all.filter(m => !m.archived).length,
    byDevice: count("device"), byClient: count("client"), byType: count("type"), byProject: count("project"),
    byKind: all.reduce((o, m) => (m.kind ? ((o[m.kind] = (o[m.kind] || 0) + 1), o) : o), {}),
  };
}

// ---------- small local state (per device, not synced) ----------

export function readState() {
  try { return JSON.parse(fs.readFileSync(localPath("state.json"), "utf8")); } catch { return { sessions: {} }; }
}
export function writeState(state) {
  const cutoff = Date.now() - 30 * 86400e3;
  for (const [sid, s] of Object.entries(state.sessions || {})) {
    if (s.summarized >= s.count && Date.parse(s.updated || 0) < cutoff) delete state.sessions[sid];
  }
  try { writeAtomic(localPath("state.json"), JSON.stringify(state, null, 1)); } catch {}
}
export function updateState(fn) {
  const st = readState();
  st.sessions ??= {};
  fn(st);
  writeState(st);
  return st;
}
