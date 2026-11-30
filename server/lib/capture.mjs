// Automatic capture: lifecycle hooks record prompts and tool use, and a background
// summarizer turns each session into a searchable summary plus a few durable memories.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import {
  cfg, setClient, normProject, redact, writeEvent, readEvents, monthOf, now, brief,
  loadMemories, addMemory, updateMemory, updateState, readState, localPath, TYPES, SERVER_ENTRY,
  KINDS, toConcepts, toFiles, toKind, linkedToFile, normPath, typeLabel, tokens,
} from "./core.mjs";

const clip = (s, n) => { s = String(s ?? "").replace(/\s+/g, " ").trim(); return s.length > n ? s.slice(0, n - 1) + "…" : s; };
const SUMMARY_MIN_NEW = Number(process.env.AGENT_DRIVE_SUMMARY_MIN || 3);
const SUMMARY_EVERY_MS = Number(process.env.AGENT_DRIVE_SUMMARY_EVERY_MIN || 5) * 60e3;
const OWN_TOOLS = /agent[-_]?(memory|drive)|^memory_/i;

// ---------- hook entry ----------

export function runHook(event, input, client) {
  if (process.env.AGENT_DRIVE_DISABLE === "1") return "";
  setClient(client || input.client);
  const sid = String(input.session_id || input.sessionId || input.conversation_id || "nosession");
  const cwd = input.cwd || process.cwd();
  const project = normProject(cwd);
  switch (event) {
    case "SessionStart": {
      catchUp(sid);
      return JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: brief({ project }) } });
    }
    case "UserPromptSubmit": {
      const p = input.prompt ?? input.user_prompt ?? input.message ?? "";
      if (String(p).trim()) record({ sid, cwd, project, kind: "prompt", text: clip(redact(p), 800) });
      return "";
    }
    case "PostToolUse": {
      const tool = String(input.tool_name || input.toolName || "tool");
      if (OWN_TOOLS.test(tool)) return "";
      record({ sid, cwd, project, kind: "tool", tool, text: describeTool(tool, input), files: toolFiles(tool, input) });
      return "";
    }
    case "PreToolUse":
      return recallForFile(sid, cwd, project, input);
    case "Stop":
    case "SessionEnd":
    case "PreCompact":
      maybeSummarize(sid, event !== "Stop");
      return "";
    default:
      return "";
  }
}

function record({ sid, cwd, project, kind, tool, text, files }) {
  const ev = { op: "obs", ts: now(), device: cfg.device, client: cfg.client, session: sid, project, kind, text };
  if (tool) ev.tool = tool;
  if (files?.length) ev.files = files;
  writeEvent("obs", ev);
  updateState(st => {
    const s = (st.sessions[sid] ??= { count: 0, summarized: 0, client: cfg.client, project, cwd });
    s.count = (s.count || 0) + 1;
    s.project ??= project;
    s.cwd ??= cwd;
    s.updated = ev.ts;
    s.client = cfg.client;
  });
}

function describeTool(tool, input) {
  const ti = input.tool_input || input.toolInput || input.arguments || {};
  const r = input.tool_response ?? input.toolResponse;
  const failed = r && typeof r === "object" && (r.is_error || r.isError || (r.error && r.error !== null) || r.success === false);
  let d;
  if (typeof ti === "string") {
    const files = [...ti.matchAll(/^\*\*\* (Add|Update|Delete) File: (.+)$/gm)].map(m => `${m[1].toLowerCase()} ${m[2]}`);
    d = files.length ? `${tool}: ${files.join(", ")}` : `${tool}: ${ti}`;
  } else if (ti.file_path || ti.path || ti.notebook_path) d = `${tool} ${ti.file_path || ti.path || ti.notebook_path}`;
  else if (ti.command || ti.cmd) d = `${tool}: ${Array.isArray(ti.command || ti.cmd) ? (ti.command || ti.cmd).join(" ") : ti.command || ti.cmd}`;
  else if (ti.pattern || ti.query) d = `${tool} "${ti.pattern || ti.query}"${ti.path ? " in " + ti.path : ""}`;
  else if (ti.url) d = `${tool} ${ti.url}`;
  else if (ti.input && typeof ti.input === "string") {
    const files = [...ti.input.matchAll(/^\*\*\* (Add|Update|Delete) File: (.+)$/gm)].map(m => `${m[1].toLowerCase()} ${m[2]}`);
    d = `${tool}: ${files.length ? files.join(", ") : ti.input}`;
  } else d = `${tool} ${JSON.stringify(ti)}`;
  return clip(redact(d), 300) + (failed ? " [failed]" : "");
}

const EDIT_TOOLS = /^(Edit|Write|MultiEdit|NotebookEdit|apply_patch|ApplyPatch|str_replace|create_file|write_file|edit_file|replace)/i;
const RECALL_TOOLS = /^(Read|Edit|Write|MultiEdit|NotebookEdit|NotebookRead|apply_patch|ApplyPatch|view|read_file|write_file|edit_file|create_file|str_replace)/i;
const patchFiles = s => [...String(s).matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map(m => m[1].trim());

// File paths a tool call names (edit/write/read style tools only).
function pathsOf(input) {
  const ti = input.tool_input || input.toolInput || input.arguments || {};
  if (typeof ti === "string") return patchFiles(ti);
  const out = [ti.file_path, ti.path, ti.notebook_path, ti.filePath].filter(x => typeof x === "string" && x);
  if (typeof ti.input === "string") out.push(...patchFiles(ti.input));
  if (typeof ti.patch === "string") out.push(...patchFiles(ti.patch));
  return out;
}
// Files changed by a tool call, recorded on the observation so summaries can link to them.
function toolFiles(tool, input) {
  if (!EDIT_TOOLS.test(tool)) return [];
  return toFiles(pathsOf(input).map(p => redact(p)));
}

// PreToolUse: before a file is read or edited, show memories and session summaries linked to it.
// Silent when nothing matches; each file is shown at most once per session.
function recallForFile(sid, cwd, project, input) {
  const tool = String(input.tool_name || input.toolName || "");
  if (!RECALL_TOOLS.test(tool)) return "";
  const files = [...new Set(pathsOf(input))].slice(0, 3);
  if (!files.length) return "";
  const shown = new Set(readState().sessions?.[sid]?.recalled || []);
  const all = loadMemories({ local: true });
  const lines = [], newly = [], used = new Set();
  for (const f of files) {
    const key = normPath(path.isAbsolute(f) ? f : path.join(cwd, f));
    if (shown.has(key)) continue;
    const hits = linkedToFile(all, f, { project, excludeSession: sid, limit: 5 }).filter(m => !used.has(m.id));
    if (!hits.length) continue;
    newly.push(key);
    lines.push(`Agent Drive: past work linked to ${path.basename(f)}`);
    for (const m of hits) {
      if (used.size >= 5) break;
      used.add(m.id);
      const body = m.type === "session"
        ? (m.text.match(/^Completed: (.+)$/m) || m.text.match(/^Request: (.+)$/m) || [])[1] || ""
        : m.text;
      lines.push(`- [${m.id}] ${String(m.updated || m.ts).slice(0, 10)} (${typeLabel(m)}) ${clip(m.title, 90)}${body && body !== m.title ? ": " + clip(body, 160) : ""}`);
    }
  }
  if (!lines.length) return "";
  updateState(st => {
    const s = (st.sessions[sid] ??= { count: 0, summarized: 0, client: cfg.client, project, cwd });
    s.recalled = [...new Set([...(s.recalled || []), ...newly])].slice(-200);
    s.updated = now(); // keeps the entry from being pruned as stale
  });
  lines.push("memory_get {ids} for full text.");
  return JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: lines.join("\n") } });
}

// ---------- scheduling summaries ----------

function maybeSummarize(sid, final) {
  const s = readState().sessions?.[sid];
  if (!s) return;
  const fresh = s.count - (s.summarized || 0);
  const since = Date.now() - Date.parse(s.lastSummaryAt || 0);
  if (final ? fresh >= 1 : fresh >= SUMMARY_MIN_NEW && (!s.lastSummaryAt || since >= SUMMARY_EVERY_MS)) spawnSummarizer(sid, s.client);
}

// On session start, summarize earlier sessions on this device that ended before they were summarized.
function catchUp(currentSid) {
  const sessions = readState().sessions || {};
  const stale = Object.entries(sessions)
    .filter(([sid, s]) => sid !== currentSid && s.count > (s.summarized || 0) && Date.now() - Date.parse(s.updated || 0) > 2 * 60e3)
    .slice(0, 2);
  for (const [sid, s] of stale) spawnSummarizer(sid, s.client);
}

function spawnSummarizer(sid, client) {
  try {
    const child = spawn(process.execPath, [SERVER_ENTRY, "summarize", sid, "--client", client || cfg.client], {
      detached: true, stdio: "ignore", windowsHide: true,
      env: { ...process.env, AGENT_DRIVE_DISABLE: "1" }, // the summarizer's own agent run must not be captured
    });
    child.unref();
  } catch { /* never block the agent */ }
}

// ---------- summarizer ----------

function lock(sid) {
  const file = localPath("locks", sid.replace(/[^A-Za-z0-9_-]/g, "_") + ".lock");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    if (fs.existsSync(file) && Date.now() - fs.statSync(file).mtimeMs < 10 * 60e3) return null;
    fs.writeFileSync(file, String(process.pid));
    return () => { try { fs.renameSync(file, file + ".done"); } catch {} };
  } catch { return null; }
}

function sessionObservations(sid) {
  const d = new Date();
  const prev = new Date(d.getFullYear(), d.getMonth() - 1, 15).toISOString();
  return readEvents("obs", { months: [monthOf(d.toISOString()), monthOf(prev)] }).filter(e => e.session === sid);
}

function transcript(obs) {
  const lines = obs.map(e => `[${e.ts.slice(11, 16)}] ${e.kind === "prompt" ? "USER" : "TOOL"}: ${e.text}`);
  let text = lines.join("\n");
  if (text.length > 14000) text = text.slice(0, 3000) + "\n…\n" + text.slice(-11000);
  return text;
}

const PROMPT = (log, previous) => `You maintain a long-term memory for a coding/automation agent. Below is a compact log of one work session (user prompts and tool calls). ${previous ? "A previous summary of this same session is included; produce an updated summary covering the whole session." : ""}

Return ONLY a JSON object, no prose, with these keys:
{
  "title": "short title of what this session was about (max 80 chars)",
  "request": "what the user asked for",
  "investigated": "what was looked at or explored",
  "learned": "non-obvious findings",
  "completed": "what was actually done or shipped",
  "next_steps": "what is left or should happen next, or empty",
  "kind": "${KINDS.join("|")} (the main kind of work in this session)",
  "concepts": ["3 to 8 short lowercase keywords for search, including common synonyms, e.g. auth, login, oauth"],
  "files": ["paths of files created, edited or central to the work, as they appear in the log"],
  "memories": [ { "type": "fact|decision|preference|lesson|reference|todo", "kind": "${KINDS.join("|")}", "title": "...", "text": "self-contained statement including why it matters", "scope": "project|global", "concepts": ["..."], "files": ["paths this memory is about, or empty"] } ]
}
"memories" holds at most 3 durable items worth remembering in future sessions (decisions and their reasons, user preferences or corrections, lessons, important facts). Use [] when nothing qualifies. Never include secrets, keys, passwords or tokens.
${previous ? `\nPREVIOUS SUMMARY:\n${previous}\n` : ""}
SESSION LOG:
${log}`;

function safeArg(s) { return String(s || "").replace(/[^A-Za-z0-9._:-]/g, ""); }

// Runs a CLI. On Windows, npm-installed CLIs are .cmd shims that need a shell, so the
// (fixed, sanitized) arguments are joined into one command line.
function run(cmd, args, opts) {
  if (process.platform !== "win32") return spawnSync(cmd, args, opts);
  const line = [cmd, ...args.map(a => (a === "" ? '""' : /[\s"&|<>^]/.test(a) ? `"${a.replace(/"/g, "")}"` : a))].join(" ");
  return spawnSync(line, { ...opts, shell: true });
}

function runLLM(prompt, client) {
  const pref = (process.env.AGENT_DRIVE_SUMMARIZER || "auto").toLowerCase();
  const order = pref === "auto" ? (client === "codex" ? ["codex", "claude"] : ["claude", "codex"]) : [pref];
  for (const which of order) {
    if (which === "none" || which === "heuristic") return null;
    try {
      if (which === "claude") {
        const model = safeArg(process.env.AGENT_DRIVE_SUMMARY_MODEL || "haiku");
        const r = run("claude", ["-p", "--model", model, "--tools", "", "--strict-mcp-config", "--setting-sources", "", "--no-session-persistence"],
          { input: prompt, encoding: "utf8", timeout: 180e3, cwd: os.tmpdir(), windowsHide: true, env: { ...process.env, AGENT_DRIVE_DISABLE: "1" } });
        if (r.status === 0 && r.stdout.trim()) return r.stdout;
      } else if (which === "codex") {
        const out = path.join(os.tmpdir(), `agent-drive-${process.pid}-${Date.now()}.txt`);
        const args = ["exec", "--skip-git-repo-check", "--ephemeral", "-s", "read-only", "-o", out];
        if (process.env.AGENT_DRIVE_CODEX_MODEL) args.push("-m", safeArg(process.env.AGENT_DRIVE_CODEX_MODEL));
        args.push("-");
        const r = run("codex", args, { input: prompt, encoding: "utf8", timeout: 240e3, cwd: os.tmpdir(), windowsHide: true, env: { ...process.env, AGENT_DRIVE_DISABLE: "1" } });
        let text = "";
        try { text = fs.readFileSync(out, "utf8"); fs.renameSync(out, out + ".read"); } catch {}
        if (r.status === 0 && (text || r.stdout).trim()) return text || r.stdout;
      }
    } catch { /* try the next summarizer */ }
  }
  return null;
}

function parseJson(text) {
  const m = String(text || "").match(/\{[\s\S]*\}/);
  if (!m) return null;
  try { return JSON.parse(m[0]); } catch { return null; }
}

// Files changed in a session: from the observation's files field, or parsed from older observations.
function observedFiles(obs) {
  const out = [];
  for (const e of obs) {
    if (e.kind !== "tool") continue;
    if (e.files?.length) { out.push(...e.files); continue; }
    if (!EDIT_TOOLS.test(e.tool || e.text)) continue;
    const rest = e.text.replace(/ \[failed\]$/, "").replace(/^\S+:?\s*/, "");
    for (const part of rest.split(/,\s*/)) {
      const p = part.replace(/^(add|update|delete)\s+/i, "").trim();
      if (p && !p.startsWith("{") && /[./\\]/.test(p) && p.length < 260) out.push(p);
    }
  }
  return toFiles(out);
}

function heuristic(obs) {
  const prompts = obs.filter(e => e.kind === "prompt").map(e => e.text);
  const files = observedFiles(obs);
  const commands = obs.filter(e => e.kind === "tool" && /^(Bash|shell|exec_command|PowerShell)/i.test(e.text)).length;
  const freq = new Map();
  for (const w of prompts.flatMap(tokens)) if (w.length > 3 && !/^\d+$/.test(w) && w !== "private" && w !== "redacted") freq.set(w, (freq.get(w) || 0) + 1);
  const concepts = [...freq.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(e => e[0]);
  const text = prompts.join(" ").toLowerCase();
  const kind = /\b(fix|bug|error|broken|crash|fail)/.test(text) ? "bugfix"
    : /\b(refactor|clean ?up|rename|simplify)/.test(text) ? "refactor"
    : /\b(add|build|create|implement|feature)/.test(text) && files.length ? "feature"
    : files.length ? "change" : "discovery";
  return {
    title: clip(prompts[0] || "Work session", 80),
    request: clip(prompts.join(" / "), 500),
    investigated: "",
    learned: "",
    completed: [files.length ? `Changed: ${clip(files.join(", "), 400)}` : "", commands ? `${commands} commands run` : ""].filter(Boolean).join(". "),
    next_steps: "",
    kind, concepts, files,
    memories: [],
  };
}

export function summarize(sid, client) {
  setClient(client);
  const release = lock(sid);
  if (!release) return "locked";
  try {
    const obs = sessionObservations(sid);
    if (!obs.length) return "empty";
    const st = readState().sessions?.[sid] || {};
    const all = loadMemories();
    const existing = all.find(m => m.type === "session" && m.session === sid && !m.archived);
    const project = obs[obs.length - 1].project || st.project || "";
    const raw = runLLM(PROMPT(transcript(obs), existing?.text), client);
    const s = (raw && parseJson(raw)) || heuristic(obs);
    const text = [
      `Request: ${clip(redact(s.request), 600)}`,
      s.investigated && `Investigated: ${clip(redact(s.investigated), 600)}`,
      s.learned && `Learned: ${clip(redact(s.learned), 600)}`,
      s.completed && `Completed: ${clip(redact(s.completed), 600)}`,
      s.next_steps && `Next steps: ${clip(redact(s.next_steps), 400)}`,
      `(${obs.length} observations, ${raw ? "agent summary" : "heuristic summary"})`,
    ].filter(Boolean).join("\n");
    const title = clip(redact(s.title || "Work session"), 100);
    const meta = {
      kind: toKind(s.kind) || heuristic(obs).kind,
      concepts: toConcepts((Array.isArray(s.concepts) ? s.concepts : []).map(redact)),
      files: toFiles([...observedFiles(obs), ...(Array.isArray(s.files) ? s.files : []).map(redact)]),
    };
    if (!meta.concepts.length) meta.concepts = heuristic(obs).concepts;
    let memId = existing?.id;
    if (existing) updateMemory(existing.id, { title, text, ...meta });
    else memId = addMemory({ text, title, type: "session", project, session: sid, tags: ["auto"], ...meta }).id;

    const known = new Set(all.filter(m => !m.archived).map(m => m.text.trim().toLowerCase()));
    for (const m of (Array.isArray(s.memories) ? s.memories : []).slice(0, 3)) {
      if (!m?.text || known.has(String(m.text).trim().toLowerCase())) continue;
      try {
        addMemory({
          text: m.text, title: m.title, type: TYPES.includes(m.type) && m.type !== "session" ? m.type : "fact",
          project: m.scope === "global" ? "" : project, session: sid, tags: ["auto"],
          kind: toKind(m.kind) || meta.kind,
          concepts: Array.isArray(m.concepts) && m.concepts.length ? m.concepts.map(redact) : meta.concepts,
          files: Array.isArray(m.files) ? m.files.map(redact) : [],
        });
      } catch { /* refused (looked like a secret) */ }
    }
    updateState(stt => {
      const x = (stt.sessions[sid] ??= { count: obs.length });
      x.summarized = Math.max(x.count || 0, obs.length);
      x.lastSummaryAt = now();
      x.memId = memId;
    });
    return `summarized ${sid} (${obs.length} observations) as ${memId}`;
  } finally { release(); }
}

// ---------- timeline ----------

export function timeline({ session, limit = 150 }) {
  const obs = readEvents("obs").filter(e => e.session === session);
  if (!obs.length) return `No observations for session ${session}.`;
  const shown = obs.slice(-limit);
  return [`Session ${session}: ${obs.length} observations${obs.length > shown.length ? `, last ${shown.length} shown` : ""}`,
    ...shown.map(e => `[${e.ts.slice(0, 16).replace("T", " ")}] ${e.device}/${e.client} ${e.kind === "prompt" ? "USER" : "TOOL"}: ${e.text}`)].join("\n");
}
