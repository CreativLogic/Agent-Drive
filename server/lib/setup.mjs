// Choose the synced memory folder: detect cloud folders, save the choice to ~/.agent-drive/config.json,
// and copy anything stored locally so far into the new folder. Nothing is deleted.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cfg, CONFIG_FILE, LOCAL_DATA_DIR, isLocalOnly } from "./core.mjs";

export const FOLDER_NAME = "Agent-Drive-memory";

const isDir = p => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
const glob = (dir, re) => { try { return fs.readdirSync(dir).filter(n => re.test(n)).map(n => path.join(dir, n)); } catch { return []; } };

// Cloud sync folders found on this device, most common first.
export function detectSyncFolders() {
  const h = os.homedir(), out = [];
  const add = (app, root) => { if (root && isDir(root) && !out.some(o => o.root === root)) out.push({ app, root, suggested: path.join(root, FOLDER_NAME) }); };
  if (process.platform === "win32") for (const d of "DEFGHIJKLMNOPQRSTUVWXYZ") { add("Google Drive", `${d}:\\My Drive`); add("Google Drive", `${d}:\\Meine Ablage`); }
  for (const g of glob(path.join(h, "Library", "CloudStorage"), /^GoogleDrive-/)) { add("Google Drive", path.join(g, "My Drive")); add("Google Drive", g); }
  add("Google Drive", path.join(h, "Google Drive", "My Drive"));
  add("Google Drive", path.join(h, "Google Drive"));
  add("OneDrive", process.env.OneDrive);
  add("OneDrive", process.env.OneDriveConsumer);
  for (const o of glob(h, /^OneDrive/)) add("OneDrive", o);
  for (const o of glob(path.join(h, "Library", "CloudStorage"), /^OneDrive/)) add("OneDrive", o);
  add("Dropbox", path.join(h, "Dropbox"));
  for (const o of glob(path.join(h, "Library", "CloudStorage"), /^Dropbox/)) add("Dropbox", o);
  add("iCloud Drive", path.join(h, "Library", "Mobile Documents", "com~apple~CloudDocs"));
  add("iCloud Drive", path.join(h, "iCloudDrive"));
  add("Syncthing", path.join(h, "Sync"));
  return out;
}

function listJsonl(dir, base = dir) {
  const out = [];
  for (const e of (() => { try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; } })()) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...listJsonl(p, base));
    else if (e.name.endsWith(".jsonl")) out.push(path.relative(base, p));
  }
  return out;
}

// Copy every .jsonl from src into dst. Existing files get only the lines they do not have yet.
function mergeInto(src, dst) {
  let files = 0, lines = 0;
  for (const rel of listJsonl(src)) {
    const from = path.join(src, rel), to = path.join(dst, rel);
    const add = fs.readFileSync(from, "utf8").split("\n").filter(l => l.trim());
    const have = new Set(fs.existsSync(to) ? fs.readFileSync(to, "utf8").split("\n") : []);
    const fresh = add.filter(l => !have.has(l));
    if (!fresh.length) continue;
    fs.mkdirSync(path.dirname(to), { recursive: true });
    let prefix = "";
    if (fs.existsSync(to)) { const cur = fs.readFileSync(to, "utf8"); if (cur && !cur.endsWith("\n")) prefix = "\n"; }
    fs.appendFileSync(to, prefix + fresh.join("\n") + "\n", "utf8");
    files++; lines += fresh.length;
  }
  return { files, lines };
}

export function setupStatus() {
  const found = detectSyncFolders();
  return [
    `Current memory folder: ${cfg.dataDir}${isLocalOnly() ? " (this device only, not synced)" : ""}`,
    found.length ? "Cloud folders found on this device:" : "No cloud sync folder found. Install Google Drive, OneDrive, Dropbox or iCloud Drive, or pass any synced folder.",
    ...found.map(f => `- ${f.app}: ${f.suggested}`),
    "Pick one and run setup again with that folder (use the same folder on every device).",
  ].join("\n");
}

// Point this device at `dir`. The parent must exist, so an unmounted drive never becomes a local folder.
export function setupData(dir) {
  const target = path.resolve(String(dir || "").trim().replace(/^["']|["']$/g, ""));
  if (!dir || !String(dir).trim()) throw new Error("give the folder to use, for example the suggested Agent-Drive-memory path");
  if (!isDir(path.dirname(target))) throw new Error(`${path.dirname(target)} does not exist. Is the sync app running and signed in?`);
  fs.mkdirSync(target, { recursive: true });
  fs.accessSync(target, fs.constants.W_OK);

  const previous = cfg.dataDir;
  const moved = path.resolve(previous) !== target && isDir(previous) && isLocalOnly() ? mergeInto(previous, target) : { files: 0, lines: 0 };

  let conf = {};
  try { conf = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8")); } catch {}
  if (conf.dataDir && fs.existsSync(CONFIG_FILE)) fs.copyFileSync(CONFIG_FILE, `${CONFIG_FILE}.bak-${new Date().toISOString().slice(0, 10)}`);
  conf.dataDir = target;
  fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(conf, null, 2) + "\n", "utf8");
  cfg.dataDir = target;

  return [
    `Memory folder set to ${target}`,
    moved.files ? `Copied ${moved.lines} entries from ${previous} (the local copy is kept).` : "",
    process.env.AGENT_MEMORY_DIR ? "Note: AGENT_MEMORY_DIR is set in this environment and overrides this choice." : "",
    "On each other device, install Agent Drive and choose this same folder.",
  ].filter(Boolean).join("\n");
}

export { LOCAL_DATA_DIR };
