// Local, read-only web viewer. Binds to 127.0.0.1 only.

import http from "node:http";
import { loadMemories, search, stats } from "./core.mjs";
import { timeline } from "./capture.mjs";

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Agent Drive</title>
<style>
:root{--bg:#f7f7f5;--card:#fff;--ink:#1b1b1a;--mute:#6b6b66;--line:#e3e2dc;--acc:#2f6f4e;--chip:#eef3ef}
@media (prefers-color-scheme:dark){:root{--bg:#141413;--card:#1d1d1b;--ink:#ecebe6;--mute:#9a9992;--line:#2c2c29;--acc:#7cc59c;--chip:#22302a}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.5 system-ui,-apple-system,Segoe UI,sans-serif}
header{padding:20px 16px 8px;max-width:960px;margin:auto}h1{font-size:20px;margin:0}#stat{color:var(--mute);font-size:13px}
.bar{display:flex;gap:8px;flex-wrap:wrap;max-width:960px;margin:8px auto;padding:0 16px}
input,select{font:inherit;padding:8px 10px;border:1px solid var(--line);border-radius:8px;background:var(--card);color:var(--ink)}
input{flex:1;min-width:180px}main{max-width:960px;margin:auto;padding:0 16px 40px}
.m{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:12px 14px;margin:10px 0}
.t{font-weight:600}.meta{color:var(--mute);font-size:12px;margin:2px 0 6px}.chip{display:inline-block;background:var(--chip);color:var(--acc);border-radius:6px;padding:0 6px;font-size:12px;margin-right:4px}
pre{white-space:pre-wrap;margin:0;font:inherit}button{font:inherit;font-size:12px;border:1px solid var(--line);background:none;color:var(--acc);border-radius:6px;padding:2px 8px;cursor:pointer;margin-top:6px}
.tl{font:12px/1.5 ui-monospace,Consolas,monospace;color:var(--mute);margin-top:8px;white-space:pre-wrap}
</style></head><body>
<header><h1>Agent Drive</h1><div id="stat"></div></header>
<div class="bar"><input id="q" placeholder="Search memories and sessions"><select id="type"><option value="">All types</option></select><select id="kind"><option value="">All kinds</option></select><select id="proj"><option value="">All projects</option></select><label style="align-self:center;font-size:13px"><input type="checkbox" id="arch" style="min-width:0"> archived</label></div>
<main id="list"></main>
<script>
const $=s=>document.querySelector(s);const esc=s=>String(s??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
async function j(u){const r=await fetch(u);return r.json()}
async function init(){const s=await j("/api/stats");$("#stat").textContent=s.active+" memories · "+Object.keys(s.byDevice).length+" device(s) · "+(s.syncAvailable?"synced":"offline, local copy")+(s.pendingQueued?" · "+s.pendingQueued+" queued":"");
for(const t of Object.keys(s.byType))$("#type").insertAdjacentHTML("beforeend","<option>"+esc(t)+"</option>");
for(const k of Object.keys(s.byKind||{}))$("#kind").insertAdjacentHTML("beforeend","<option>"+esc(k)+"</option>");
for(const p of Object.keys(s.byProject))$("#proj").insertAdjacentHTML("beforeend","<option value='"+esc(p==="global"?"":p)+"'>"+esc(p)+"</option>");load()}
let tm;async function load(){const u=new URLSearchParams({q:$("#q").value,type:$("#type").value,kind:$("#kind").value,project:$("#proj").value,archived:$("#arch").checked?"1":""});
const rows=await j("/api/memories?"+u);$("#list").innerHTML=rows.length?rows.map(m=>"<div class=m><div class=t>"+esc(m.title)+"</div><div class=meta><span class=chip>"+esc(m.type)+"</span>"+(m.kind?"<span class=chip>"+esc(m.kind)+"</span>":"")+esc(m.project||"global")+" · "+esc((m.updated||m.ts).slice(0,16).replace("T"," "))+" · "+esc(m.device+"/"+m.client)+(m.archived?" · archived":"")+" · "+esc(m.id)+"</div><pre>"+esc(m.text)+"</pre>"+((m.concepts||[]).length||(m.files||[]).length?"<div class=meta>"+(m.concepts||[]).map(c=>"<span class=chip>"+esc(c)+"</span>").join("")+((m.files||[]).length?" files: "+esc(m.files.join(", ")):"")+"</div>":"")+(m.session?"<button data-s='"+esc(m.session)+"'>timeline</button><div class=tl></div>":"")+"</div>").join(""):"<p style='color:var(--mute)'>No memories match.</p>"}
$("#list").addEventListener("click",async e=>{const b=e.target.closest("button[data-s]");if(!b)return;const box=b.nextElementSibling;if(box.textContent){box.textContent="";return}const r=await fetch("/api/timeline?session="+encodeURIComponent(b.dataset.s));box.textContent=await r.text()});
for(const id of ["#type","#kind","#proj","#arch"])$(id).addEventListener("change",load);$("#q").addEventListener("input",()=>{clearTimeout(tm);tm=setTimeout(load,200)});init();
</script></body></html>`;

export function runViewer(port = 37778) {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, "http://localhost");
    const send = (code, body, type = "application/json") => { res.writeHead(code, { "content-type": type + "; charset=utf-8", "cache-control": "no-store" }); res.end(body); };
    try {
      if (req.method !== "GET") return send(405, "{}");
      if (u.pathname === "/") return send(200, PAGE, "text/html");
      if (u.pathname === "/api/stats") return send(200, JSON.stringify(stats()));
      if (u.pathname === "/api/memories") {
        const rows = search(loadMemories(), {
          query: u.searchParams.get("q") || "", type: u.searchParams.get("type") || "", kind: u.searchParams.get("kind") || "", project: u.searchParams.get("project") || "",
          includeArchived: !!u.searchParams.get("archived"), limit: 200,
        });
        return send(200, JSON.stringify(rows));
      }
      if (u.pathname === "/api/timeline") return send(200, timeline({ session: u.searchParams.get("session") || "", limit: 500 }), "text/plain");
      send(404, "{}");
    } catch (e) { send(500, JSON.stringify({ error: e.message })); }
  });
  // If the port is taken or reserved, try a few neighbours, then let the OS pick a free one.
  const tries = [port, port + 1, port + 2, port + 3, 0];
  let attempt = 0;
  server.on("error", e => {
    if ((e.code === "EADDRINUSE" || e.code === "EACCES") && attempt < tries.length - 1) {
      attempt++;
      return server.listen(tries[attempt], "127.0.0.1");
    }
    console.error(e.message);
    process.exit(1);
  });
  server.on("listening", () => console.log(`Agent Drive viewer: http://127.0.0.1:${server.address().port}`));
  server.listen(tries[0], "127.0.0.1");
  return server;
}
