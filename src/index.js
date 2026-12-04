// E-Book Catur: a small Cloudflare Worker where buyers log in and read or download the books they bought.
// Storage: D1 (books, buyers, access, settings) and KV (PDF, EPUB and cover files).
// Secrets: ADMIN_PASSWORD (the /admin page) and SESSION_SECRET (signs login cookies).

const SITE_NAME = "E-Book Catur Asyraf Muda";
const SESSION_DAYS = 60;
const FILE_TYPES = {
  pdf: { ct: "application/pdf", ext: "pdf" },
  epub: { ct: "application/epub+zip", ext: "epub" },
  cover: { ct: "image/jpeg", ext: "jpg" },
};
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const enc = new TextEncoder();

// ---------- helpers ----------
const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

function b64url(bytes) {
  let s = "";
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64url(s) {
  s = s.replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}

function sameString(a, b) {
  a = String(a);
  b = String(b);
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

async function hmac(secret, data) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(await crypto.subtle.sign("HMAC", key, enc.encode(data)));
}

async function signToken(env, obj) {
  const body = b64url(enc.encode(JSON.stringify(obj)));
  return `${body}.${await hmac(env.SESSION_SECRET, body)}`;
}

async function readToken(env, token) {
  if (!token || !token.includes(".")) return null;
  const [body, sig] = token.split(".");
  if (!sameString(sig, await hmac(env.SESSION_SECRET, body))) return null;
  try {
    const obj = JSON.parse(new TextDecoder().decode(fromB64url(body)));
    return obj.x > Date.now() ? obj : null;
  } catch {
    return null;
  }
}

function getCookie(request, name) {
  const m = (request.headers.get("Cookie") || "").match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
  return m ? m[1] : null;
}

const setCookie = (name, value, maxAgeSec) =>
  `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeSec}`;

function newCode() {
  const r = crypto.getRandomValues(new Uint8Array(6));
  return Array.from(r, (n) => CODE_ALPHABET[n % CODE_ALPHABET.length]).join("");
}

const normEmail = (e) => String(e || "").trim().toLowerCase();
const normCode = (c) => String(c || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json; charset=utf-8" } });
const redirect = (to, headers = {}) => new Response(null, { status: 303, headers: { Location: to, ...headers } });

function html(body, { title = SITE_NAME, status = 200, headers = {} } = {}) {
  return new Response(page(title, body), {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", ...headers },
  });
}

async function getSetting(env, key, fallback) {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first();
  return row ? row.value : fallback;
}

async function buyerSession(request, env) {
  const t = await readToken(env, getCookie(request, "u"));
  if (!t || !t.e) return null;
  const buyer = await env.DB.prepare("SELECT email, code FROM buyers WHERE email = ?").bind(t.e).first();
  // A reset code signs everyone out who logged in with the old one.
  if (!buyer || !sameString(buyer.code, t.c)) return null;
  return buyer;
}

async function isAdmin(request, env) {
  const t = await readToken(env, getCookie(request, "a"));
  return !!(t && t.admin);
}

async function hasAccess(env, email, bookId) {
  const row = await env.DB.prepare("SELECT 1 AS ok FROM access WHERE email = ? AND book_id = ?").bind(email, bookId).first();
  return !!row;
}

// ---------- shared look ----------
const CSS = `
:root{--ink:#14213d;--muted:#5b6478;--line:#e4e1d8;--bg:#f7f5ef;--card:#fff;--gold:#b8892b;--gold2:#e2b65a;--ok:#2f8f4e;--bad:#c0392b}
*{box-sizing:border-box}
body{margin:0;font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:var(--ink);background:var(--bg)}
a{color:inherit}
header.top{background:#0b1020;color:#fff;padding:14px 20px;display:flex;align-items:center;justify-content:space-between;gap:12px}
header.top .brand{font-weight:700;letter-spacing:.02em}
header.top .brand span{color:var(--gold2)}
header.top a{color:#cfd6e6;text-decoration:none;font-size:14px}
main{max-width:1040px;margin:0 auto;padding:28px 18px 60px}
h1{font-size:26px;margin:0 0 6px}
h2{font-size:19px;margin:28px 0 12px}
p.lead{color:var(--muted);margin:0 0 22px}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:20px}
.login{max-width:420px;margin:40px auto}
label{display:block;font-weight:600;font-size:14px;margin:14px 0 6px}
input[type=email],input[type=text],input[type=password],input[type=number],input[type=url]{width:100%;padding:11px 12px;border:1px solid #cfcac0;border-radius:10px;font:inherit;background:#fff}
input:focus{outline:2px solid var(--gold2);border-color:var(--gold)}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;padding:10px 16px;border-radius:10px;border:1px solid var(--ink);background:var(--ink);color:#fff;font:600 15px system-ui,sans-serif;text-decoration:none;cursor:pointer}
.btn.gold{background:var(--gold);border-color:var(--gold)}
.btn.line{background:#fff;color:var(--ink)}
.btn.small{padding:6px 10px;font-size:13px;border-radius:8px}
.btn.danger{background:#fff;color:var(--bad);border-color:#e7b6b0}
.btn.wide{width:100%;margin-top:18px}
.msg{padding:10px 12px;border-radius:10px;margin:12px 0;font-size:14px}
.msg.err{background:#fbeaea;color:var(--bad)}
.msg.ok{background:#e8f5ec;color:var(--ok)}
.hint{color:var(--muted);font-size:13px;margin-top:10px}
.shelf{display:grid;grid-template-columns:repeat(auto-fill,minmax(230px,1fr));gap:20px}
.book{background:var(--card);border:1px solid var(--line);border-radius:14px;overflow:hidden;display:flex;flex-direction:column}
.book .cov{aspect-ratio:2/3;background:#1b2338 center/cover no-repeat}
.book .info{padding:14px;display:flex;flex-direction:column;gap:8px;flex:1}
.book h3{margin:0;font-size:17px}
.book .sub{color:var(--muted);font-size:13px;margin:0}
.book .acts{display:flex;flex-wrap:wrap;gap:8px;margin-top:auto}
.empty{text-align:center;color:var(--muted);padding:40px 10px}
table{width:100%;border-collapse:collapse;font-size:14px}
th,td{text-align:left;padding:9px 8px;border-bottom:1px solid var(--line);vertical-align:top}
th{font-size:12px;text-transform:uppercase;letter-spacing:.05em;color:var(--muted)}
.chip{display:inline-block;background:#f1ead9;color:#6b4e12;border-radius:20px;padding:2px 9px;font-size:12px;margin:2px 4px 2px 0}
.code{font:600 15px ui-monospace,Menlo,monospace;letter-spacing:.08em}
.row{display:flex;gap:10px;flex-wrap:wrap;align-items:center}
.checks label{display:flex;gap:8px;align-items:center;font-weight:500;margin:6px 0}
.grid2{display:grid;grid-template-columns:1fr 1fr;gap:20px}
@media(max-width:760px){.grid2{grid-template-columns:1fr}.hide-sm{display:none}}
textarea{width:100%;font:14px ui-monospace,Menlo,monospace;padding:10px;border:1px solid #cfcac0;border-radius:10px}
.ok{color:var(--ok)}.bad{color:var(--bad)}
`;

function page(title, body) {
  return `<!DOCTYPE html><html lang="ms"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><meta name="robots" content="noindex"><style>${CSS}</style></head><body>${body}</body></html>`;
}

const topBar = (right = "") =>
  `<header class="top"><div class="brand">E-Book Catur <span>Asyraf Muda</span></div><div>${right}</div></header>`;

// ---------- buyer pages ----------
function loginPage(error = "", email = "", requireCode = true) {
  return html(`${topBar()}<main><div class="login card">
<h1>Log masuk</h1><p class="lead">Baca atau muat turun e-book yang anda beli.</p>
${error ? `<div class="msg err">${esc(error)}</div>` : ""}
<form method="post" action="/login">
<label for="email">Email</label><input id="email" name="email" type="email" required autocomplete="email" value="${esc(email)}">
${requireCode ? `<label for="code">Kod akses</label><input id="code" name="code" type="text" required autocomplete="off" autocapitalize="characters" placeholder="Contoh: K7M2QX">` : ""}
<button class="btn gold wide" type="submit">Masuk</button></form>
<p class="hint">Email${requireCode ? " dan kod akses" : ""} diberi oleh penjual dalam Shopee Chat selepas pembelian.</p>
</div></main>`);
}

async function handleLogin(request, env) {
  const form = await request.formData();
  const email = normEmail(form.get("email"));
  const code = normCode(form.get("code"));
  const requireCode = (await getSetting(env, "require_code", "1")) === "1";
  const buyer = await env.DB.prepare("SELECT email, code FROM buyers WHERE email = ?").bind(email).first();
  if (!buyer || (requireCode && !sameString(buyer.code, code))) {
    return loginPage(requireCode ? "Email atau kod tidak betul." : "Email ini belum didaftarkan.", email, requireCode);
  }
  await env.DB.prepare("UPDATE buyers SET last_login = CURRENT_TIMESTAMP WHERE email = ?").bind(email).run();
  const token = await signToken(env, { e: email, c: buyer.code, x: Date.now() + SESSION_DAYS * 864e5 });
  return redirect("/buku", { "Set-Cookie": setCookie("u", token, SESSION_DAYS * 86400) });
}

async function shelfPage(env, buyer) {
  const { results } = await env.DB.prepare(
    `SELECT b.* FROM books b JOIN access a ON a.book_id = b.id WHERE a.email = ? ORDER BY b.sort, b.title`,
  ).bind(buyer.email).all();
  const cards = results
    .map((b) => {
      const acts = [];
      if (b.has_pdf) acts.push(`<a class="btn gold small" href="/baca/${esc(b.id)}">Baca</a>`);
      if (b.has_pdf) acts.push(`<a class="btn line small" href="/fail/${esc(b.id)}/pdf?dl=1">PDF</a>`);
      if (b.has_epub) acts.push(`<a class="btn line small" href="/fail/${esc(b.id)}/epub?dl=1">EPUB</a>`);
      if (!acts.length) acts.push(`<span class="hint">Fail sedang disediakan.</span>`);
      const cov = b.has_cover ? `style="background-image:url('/cover/${esc(b.id)}?v=${esc(b.cover_v || 0)}')"` : "";
      return `<div class="book"><div class="cov" ${cov}></div><div class="info"><h3>${esc(b.title)}</h3>
${b.subtitle ? `<p class="sub">${esc(b.subtitle)}</p>` : ""}<div class="acts">${acts.join("")}</div></div></div>`;
    })
    .join("");
  return html(`${topBar(`<a href="/logout">Log keluar</a>`)}<main>
<h1>Buku saya</h1><p class="lead">${esc(buyer.email)}</p>
${results.length ? `<div class="shelf">${cards}</div>` : `<div class="card empty">Belum ada buku untuk email ini. Hubungi penjual di Shopee.</div>`}
<p class="hint">PDF: buka di mana-mana peranti. EPUB: untuk aplikasi e-book seperti Apple Books atau Google Play Books. Untuk kegunaan peribadi sahaja.</p>
</main>`);
}

function readerPage(book) {
  const PDFJS = "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174";
  return new Response(
    `<!DOCTYPE html><html lang="ms"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(book.title)}</title><meta name="robots" content="noindex"><style>
body{margin:0;background:#3a3f4b;font:15px system-ui,sans-serif;color:#fff}
.bar{position:sticky;top:0;z-index:5;background:#0b1020;display:flex;align-items:center;gap:8px;padding:8px 10px;flex-wrap:wrap}
.bar a,.bar button{color:#fff;background:#232b40;border:0;border-radius:8px;padding:7px 11px;font:600 14px system-ui;text-decoration:none;cursor:pointer}
.bar .t{flex:1;min-width:120px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.bar input{width:56px;padding:6px;border-radius:8px;border:0;font:600 14px system-ui;text-align:center}
#pages{padding:14px 8px 60px;overflow-x:auto}
.pg{background:#fff;width:var(--w,860px);margin:0 auto 12px;box-shadow:0 2px 10px rgba(0,0,0,.35);position:relative}
.pg canvas{display:block;width:100%;height:100%}
#status{text-align:center;padding:40px 10px;color:#dfe3ec}
</style></head><body>
<div class="bar"><a href="/buku">&larr; Buku</a><span class="t">${esc(book.title)}</span>
<button id="out" aria-label="Kecilkan">&minus;</button><button id="in" aria-label="Besarkan">+</button>
<span><input id="go" type="number" min="1" value="1" aria-label="Muka surat"> / <span id="total">-</span></span>
<a href="/fail/${esc(book.id)}/pdf?dl=1">Muat turun</a></div>
<div id="status">Memuatkan buku...</div><div id="pages"></div>
<script src="${PDFJS}/pdf.min.js"></script><script>
pdfjsLib.GlobalWorkerOptions.workerSrc = "${PDFJS}/pdf.worker.min.js";
const box = document.getElementById("pages"), status = document.getElementById("status");
let pdf, width = Math.min(860, window.innerWidth - 16), ratio = 1.414;
const rendered = new Map();
function setWidth(w){ width = Math.max(Math.min(320, innerWidth - 16), Math.min(2400, w)); document.documentElement.style.setProperty("--w", width + "px");
  for (const [n] of rendered) { rendered.get(n)?.remove(); rendered.delete(n); }
  document.querySelectorAll(".pg").forEach(d => { if (isNear(d)) draw(d); }); }
function isNear(d){ const r = d.getBoundingClientRect(); return r.bottom > -1500 && r.top < innerHeight + 1500; }
async function draw(div){
  const n = +div.dataset.n; if (rendered.has(n)) return; rendered.set(n, null);
  const page = await pdf.getPage(n);
  const css = div.clientWidth, vp1 = page.getViewport({ scale: 1 });
  const dpr = Math.min(window.devicePixelRatio || 1, 2.5), vp = page.getViewport({ scale: css * dpr / vp1.width });
  const c = document.createElement("canvas"); c.width = Math.floor(vp.width); c.height = Math.floor(vp.height);
  await page.render({ canvasContext: c.getContext("2d"), viewport: vp }).promise;
  if (!rendered.has(n)) return; div.appendChild(c); rendered.set(n, c);
}
const io = new IntersectionObserver(es => es.forEach(e => {
  const n = +e.target.dataset.n;
  if (e.isIntersecting) draw(e.target);
  else if (rendered.has(n)) { rendered.get(n)?.remove(); rendered.delete(n); }
}), { rootMargin: "1500px 0px" });
function current(){ const ds = document.querySelectorAll(".pg"); for (const d of ds) { if (d.getBoundingClientRect().bottom > 80) return +d.dataset.n; } return ds.length; }
addEventListener("scroll", () => { document.getElementById("go").value = current(); }, { passive: true });
document.getElementById("go").addEventListener("change", e => { const d = document.querySelector('.pg[data-n="' + e.target.value + '"]'); if (d) d.scrollIntoView(); });
document.getElementById("in").onclick = () => { const n = current(); setWidth(width + 160); document.querySelector('.pg[data-n="' + n + '"]').scrollIntoView(); };
document.getElementById("out").onclick = () => { const n = current(); setWidth(width - 160); document.querySelector('.pg[data-n="' + n + '"]').scrollIntoView(); };
(async () => {
  try {
    const task = pdfjsLib.getDocument({ url: "/fail/${esc(book.id)}/pdf", disableRange: true, withCredentials: true });
    task.onProgress = p => { if (p.total) status.textContent = "Memuatkan buku... " + Math.round(p.loaded / p.total * 100) + "%"; };
    pdf = await task.promise;
    const p1 = (await pdf.getPage(1)).getViewport({ scale: 1 }); ratio = p1.height / p1.width;
    document.getElementById("total").textContent = pdf.numPages; document.getElementById("go").max = pdf.numPages;
    setWidth(width);
    for (let i = 1; i <= pdf.numPages; i++) { const d = document.createElement("div"); d.className = "pg"; d.dataset.n = i; d.style.aspectRatio = "1 / " + ratio; box.appendChild(d); io.observe(d); }
    status.remove();
  } catch (e) { status.textContent = "Buku tidak dapat dibuka. Cuba muat semula halaman, atau guna butang Muat turun."; }
})();
</script></body></html>`,
    { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } },
  );
}

async function serveFile(env, book, type, download) {
  const { value, metadata } = await env.FILES.getWithMetadata(`${type}:${book.id}`, { type: "stream" });
  if (!value) return new Response("Fail tiada.", { status: 404 });
  const name = `${book.title}.${FILE_TYPES[type].ext}`.replace(/[\\/:*?"<>|]/g, "");
  const headers = {
    "Content-Type": FILE_TYPES[type].ct,
    "Cache-Control": type === "cover" ? "public, max-age=86400" : "private, no-store",
    "X-Content-Type-Options": "nosniff",
  };
  if (metadata?.size) headers["Content-Length"] = String(metadata.size);
  if (type !== "cover") {
    headers["Content-Disposition"] = `${download ? "attachment" : "inline"}; filename*=UTF-8''${encodeURIComponent(name)}`;
  }
  return new Response(value, { headers });
}

// ---------- admin ----------
function adminLogin(error = "") {
  return html(`${topBar()}<main><div class="login card"><h1>Admin</h1>
${error ? `<div class="msg err">${esc(error)}</div>` : ""}
<form method="post" action="/admin/login"><label for="pw">Kata laluan admin</label>
<input id="pw" name="password" type="password" required autocomplete="current-password">
<button class="btn wide" type="submit">Masuk</button></form></div></main>`, { title: "Admin" });
}

async function adminState(env, origin) {
  const books = (await env.DB.prepare("SELECT * FROM books ORDER BY sort, title").all()).results;
  const buyers = (await env.DB.prepare("SELECT * FROM buyers ORDER BY created_at DESC").all()).results;
  const access = (await env.DB.prepare("SELECT email, book_id FROM access").all()).results;
  const byEmail = {};
  for (const a of access) (byEmail[a.email] ||= []).push(a.book_id);
  for (const b of buyers) b.books = byEmail[b.email] || [];
  return { books, buyers, origin, require_code: (await getSetting(env, "require_code", "1")) === "1" };
}

async function saveFile(env, bookId, type, body, size) {
  if (!FILE_TYPES[type]) throw new Error("Jenis fail tidak sah.");
  const book = await env.DB.prepare("SELECT id FROM books WHERE id = ?").bind(bookId).first();
  if (!book) throw new Error("Buku tiada.");
  await env.FILES.put(`${type}:${bookId}`, body, { metadata: { size, at: new Date().toISOString() } });
  const col = { pdf: "has_pdf", epub: "has_epub", cover: "has_cover" }[type];
  await env.DB.prepare(`UPDATE books SET ${col} = 1, cover_v = cover_v + ? WHERE id = ?`).bind(type === "cover" ? 1 : 0, bookId).run();
}

// Fetch a file from a direct link (for example a public Google Drive download link) and store it.
async function importFromUrl(env, bookId, type, url) {
  const r = await fetch(String(url || ""), { redirect: "follow" });
  if (!r.ok) throw new Error(`Gagal ambil fail (HTTP ${r.status}).`);
  const buf = await r.arrayBuffer();
  const head = new Uint8Array(buf.slice(0, 4));
  const isPdf = head[0] === 0x25 && head[1] === 0x50 && head[2] === 0x44 && head[3] === 0x46;
  const isZip = head[0] === 0x50 && head[1] === 0x4b;
  const isJpg = head[0] === 0xff && head[1] === 0xd8;
  if ((type === "pdf" && !isPdf) || (type === "epub" && !isZip) || (type === "cover" && !isJpg)) {
    throw new Error("Link itu bukan fail " + type.toUpperCase() + " terus.");
  }
  await saveFile(env, bookId, type, buf, buf.byteLength);
  return buf.byteLength;
}

// Cron: work through settings.import_queue, a JSON list of {book, type, url}, one job at a time.
async function runImportQueue(env) {
  let queue = JSON.parse(await getSetting(env, "import_queue", "[]"));
  const log = JSON.parse(await getSetting(env, "import_log", "[]"));
  const put = (k, v) =>
    env.DB.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(k, JSON.stringify(v)).run();
  while (queue.length) {
    const job = queue.shift();
    try {
      const size = await importFromUrl(env, job.book, job.type, job.url);
      log.push({ ...job, ok: true, size, at: new Date().toISOString() });
    } catch (e) {
      job.tries = (job.tries || 0) + 1;
      if (job.tries < 3) queue.push(job);
      log.push({ book: job.book, type: job.type, ok: false, error: String(e.message || e), at: new Date().toISOString() });
    }
    await put("import_queue", queue);
    await put("import_log", log.slice(-50));
  }
}

async function adminApi(request, env, path) {
  const method = request.method;
  const origin = new URL(request.url).origin;

  if (path === "/admin/api/state" && method === "GET") return json(await adminState(env, origin));

  // File upload: raw body, so no CORS-simple form can reach it.
  let m = path.match(/^\/admin\/api\/file\/([a-z0-9-]+)\/(pdf|epub|cover)$/);
  if (m && method === "PUT") {
    const size = Number(request.headers.get("Content-Length") || 0);
    if (!size) return json({ error: "Fail kosong." }, 400);
    await saveFile(env, m[1], m[2], await request.arrayBuffer(), size);
    return json({ ok: true, size });
  }

  if (method !== "POST" || !(request.headers.get("Content-Type") || "").includes("application/json")) {
    return json({ error: "Tidak dibenarkan." }, 400);
  }
  const body = await request.json();

  m = path.match(/^\/admin\/api\/import\/([a-z0-9-]+)\/(pdf|epub|cover)$/);
  if (m) {
    const size = await importFromUrl(env, m[1], m[2], body.url);
    return json({ ok: true, size });
  }

  if (path === "/admin/api/buyer") {
    const email = normEmail(body.email);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ error: "Email tidak sah." }, 400);
    const books = Array.isArray(body.books) ? body.books.map(String) : [];
    let buyer = await env.DB.prepare("SELECT * FROM buyers WHERE email = ?").bind(email).first();
    const stmts = [];
    if (!buyer) {
      stmts.push(env.DB.prepare("INSERT INTO buyers (email, code, note) VALUES (?, ?, ?)").bind(email, newCode(), String(body.note || "")));
    } else {
      stmts.push(env.DB.prepare("UPDATE buyers SET note = ? WHERE email = ?").bind(String(body.note ?? buyer.note ?? ""), email));
    }
    stmts.push(env.DB.prepare("DELETE FROM access WHERE email = ?").bind(email));
    for (const id of books) stmts.push(env.DB.prepare("INSERT OR IGNORE INTO access (email, book_id) SELECT ?, id FROM books WHERE id = ?").bind(email, id));
    await env.DB.batch(stmts);
    buyer = await env.DB.prepare("SELECT * FROM buyers WHERE email = ?").bind(email).first();
    return json({ ok: true, buyer });
  }
  if (path === "/admin/api/buyer/reset") {
    const email = normEmail(body.email);
    await env.DB.prepare("UPDATE buyers SET code = ? WHERE email = ?").bind(newCode(), email).run();
    return json({ ok: true });
  }
  if (path === "/admin/api/buyer/delete") {
    const email = normEmail(body.email);
    await env.DB.batch([
      env.DB.prepare("DELETE FROM access WHERE email = ?").bind(email),
      env.DB.prepare("DELETE FROM buyers WHERE email = ?").bind(email),
    ]);
    return json({ ok: true });
  }
  if (path === "/admin/api/book") {
    const id = String(body.id || "").trim().toLowerCase();
    if (!/^[a-z0-9-]{2,40}$/.test(id)) return json({ error: "ID buku: huruf kecil, nombor dan - sahaja." }, 400);
    if (!String(body.title || "").trim()) return json({ error: "Tajuk diperlukan." }, 400);
    await env.DB.prepare(
      `INSERT INTO books (id, title, subtitle, sort) VALUES (?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET title = excluded.title, subtitle = excluded.subtitle, sort = excluded.sort`,
    ).bind(id, String(body.title).trim(), String(body.subtitle || "").trim(), Number(body.sort) || 0).run();
    return json({ ok: true });
  }
  if (path === "/admin/api/book/delete") {
    const id = String(body.id || "");
    await Promise.all(["pdf", "epub", "cover"].map((t) => env.FILES.delete(`${t}:${id}`)));
    await env.DB.batch([
      env.DB.prepare("DELETE FROM access WHERE book_id = ?").bind(id),
      env.DB.prepare("DELETE FROM books WHERE id = ?").bind(id),
    ]);
    return json({ ok: true });
  }
  if (path === "/admin/api/settings") {
    await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('require_code', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .bind(body.require_code ? "1" : "0").run();
    return json({ ok: true });
  }
  return json({ error: "Tiada." }, 404);
}

function adminPage() {
  return html(`${topBar(`<a href="/admin/logout">Log keluar admin</a>`)}<main>
<h1>Admin</h1><p class="lead">Daftar pembeli, pilih buku yang mereka beli, dan urus fail buku.</p>
<div id="flash"></div>
<div class="grid2">
 <div class="card"><h2 style="margin-top:0">Pembeli</h2>
  <label for="em">Email pembeli</label><input id="em" type="email" placeholder="nama@gmail.com" autocomplete="off">
  <label for="note">Nota (contoh: nama Shopee, no. order)</label><input id="note" type="text" autocomplete="off">
  <label>Buku yang dibeli</label><div id="bookChecks" class="checks"></div>
  <div class="row" style="margin-top:14px"><button class="btn gold" id="saveBuyer">Simpan akses</button><button class="btn line" id="clearForm">Kosongkan</button></div>
  <div id="result"></div>
 </div>
 <div class="card"><h2 style="margin-top:0">Mesej untuk Shopee Chat</h2>
  <p class="hint" style="margin-top:0">Pilih pembeli atau simpan akses dulu, kemudian salin mesej ini.</p>
  <textarea id="msgOut" rows="8" readonly></textarea>
  <button class="btn line" id="copyMsg" style="margin-top:10px">Salin mesej</button>
  <h2>Tetapan</h2>
  <label class="row" style="font-weight:500"><input type="checkbox" id="reqCode"> Pembeli perlu masukkan kod akses selain email</label>
  <p class="hint">Kalau dimatikan, sesiapa yang tahu email pembeli boleh masuk ke akaunnya.</p>
 </div>
</div>
<h2>Senarai pembeli <span id="count" class="hint"></span></h2>
<input id="filter" type="text" placeholder="Cari email atau nota...">
<div class="card" style="margin-top:10px;padding:8px 12px;overflow-x:auto"><table><thead><tr><th>Email</th><th>Kod</th><th>Buku</th><th class="hide-sm">Nota</th><th></th></tr></thead><tbody id="buyers"></tbody></table></div>
<h2>Buku</h2>
<div class="card" style="padding:8px 12px;overflow-x:auto"><table><thead><tr><th>Buku</th><th>PDF</th><th>EPUB</th><th>Kulit</th><th>Muat naik</th></tr></thead><tbody id="books"></tbody></table></div>
<details class="card" style="margin-top:14px"><summary style="cursor:pointer;font-weight:600">Tambah atau ubah buku</summary>
 <div class="grid2"><div><label for="bid">ID buku (untuk URL)</label><input id="bid" type="text" placeholder="contoh: buku-baru">
 <label for="btitle">Tajuk</label><input id="btitle" type="text"></div>
 <div><label for="bsub">Subtajuk</label><input id="bsub" type="text"><label for="bsort">Susunan</label><input id="bsort" type="number" value="10"></div></div>
 <button class="btn" id="saveBook" style="margin-top:14px">Simpan buku</button></details>
<script>
let S = null;
const $ = (id) => document.getElementById(id);
const escH = (s) => String(s ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[c]);
function flash(t, ok = true){ $("flash").innerHTML = '<div class="msg ' + (ok ? "ok" : "err") + '">' + escH(t) + "</div>"; setTimeout(() => $("flash").innerHTML = "", 6000); }
async function api(path, body){ const r = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}) });
  const d = await r.json().catch(() => ({})); if (!r.ok || d.error) throw new Error(d.error || ("HTTP " + r.status)); return d; }
async function load(){ const r = await fetch("/admin/api/state"); if (r.status === 401) return location.reload(); S = await r.json(); render(); }
function bookTitle(id){ return (S.books.find(b => b.id === id) || {}).title || id; }
function message(b){ const lines = ["Terima kasih kerana membeli e-book catur kami!", "", "Baca atau muat turun di:", S.origin, "", "Email: " + b.email];
  if (S.require_code) lines.push("Kod akses: " + b.code); lines.push("", "Buku anda: " + (b.books.map(bookTitle).join(", ") || "-"), "", "Untuk kegunaan sendiri sahaja ya. Selamat belajar!"); return lines.join("\\n"); }
function pick(email){ const b = S.buyers.find(x => x.email === email); $("em").value = email; $("note").value = b ? b.note || "" : "";
  document.querySelectorAll("#bookChecks input").forEach(c => c.checked = !!(b && b.books.includes(c.value)));
  $("msgOut").value = b ? message(b) : ""; window.scrollTo({ top: 0, behavior: "smooth" }); }
function render(){
  $("reqCode").checked = S.require_code;
  $("bookChecks").innerHTML = S.books.map(b => '<label><input type="checkbox" value="' + escH(b.id) + '"> ' + escH(b.title) + "</label>").join("") || '<span class="hint">Tiada buku lagi.</span>';
  const q = $("filter").value.trim().toLowerCase();
  const list = S.buyers.filter(b => !q || b.email.includes(q) || (b.note || "").toLowerCase().includes(q));
  $("count").textContent = "(" + S.buyers.length + ")";
  $("buyers").innerHTML = list.map(b => "<tr><td>" + escH(b.email) + '</td><td class="code">' + escH(b.code) + "</td><td>" +
    (b.books.map(id => '<span class="chip">' + escH(bookTitle(id)) + "</span>").join("") || '<span class="hint">-</span>') +
    '</td><td class="hide-sm">' + escH(b.note || "") + '</td><td style="white-space:nowrap"><button class="btn line small" data-pick="' + escH(b.email) +
    '">Pilih</button> <button class="btn line small" data-reset="' + escH(b.email) + '">Kod baru</button> <button class="btn danger small" data-del="' + escH(b.email) + '">Padam</button></td></tr>').join("") ||
    '<tr><td colspan="5" class="hint">Belum ada pembeli.</td></tr>';
  const tick = (v) => v ? '<span class="ok">&#10003;</span>' : '<span class="bad">&#10007;</span>';
  $("books").innerHTML = S.books.map(b => "<tr><td><b>" + escH(b.title) + '</b><div class="hint" style="margin:0">' + escH(b.id) + "</div></td><td>" + tick(b.has_pdf) + "</td><td>" + tick(b.has_epub) + "</td><td>" + tick(b.has_cover) +
    '</td><td><div class="row"><label class="btn line small">PDF<input type="file" accept="application/pdf" hidden data-up="' + escH(b.id) + '" data-type="pdf"></label>' +
    '<label class="btn line small">EPUB<input type="file" accept=".epub,application/epub+zip" hidden data-up="' + escH(b.id) + '" data-type="epub"></label>' +
    '<label class="btn line small">Kulit (JPG)<input type="file" accept="image/jpeg" hidden data-up="' + escH(b.id) + '" data-type="cover"></label>' +
    '<button class="btn line small" data-import="' + escH(b.id) + '">Dari link</button> <button class="btn line small" data-editbook="' + escH(b.id) + '">Ubah</button> <button class="btn danger small" data-delbook="' + escH(b.id) + '">Padam</button></div></td></tr>').join("");
}
$("filter").oninput = render;
$("em").addEventListener("change", () => { const e = $("em").value.trim().toLowerCase(); if (S.buyers.some(b => b.email === e)) pick(e); });
$("clearForm").onclick = () => { $("em").value = ""; $("note").value = ""; $("msgOut").value = ""; document.querySelectorAll("#bookChecks input").forEach(c => c.checked = false); };
$("saveBuyer").onclick = async () => {
  try { const books = [...document.querySelectorAll("#bookChecks input:checked")].map(c => c.value);
    const d = await api("/admin/api/buyer", { email: $("em").value, note: $("note").value, books });
    await load(); pick(d.buyer.email); flash("Akses disimpan untuk " + d.buyer.email + ". Salin mesej di sebelah dan hantar dalam Shopee Chat.");
  } catch (e) { flash(e.message, false); } };
$("copyMsg").onclick = async () => { try { await navigator.clipboard.writeText($("msgOut").value); flash("Mesej disalin."); } catch { $("msgOut").select(); } };
$("reqCode").onchange = async (e) => { try { await api("/admin/api/settings", { require_code: e.target.checked }); await load(); flash("Tetapan disimpan."); } catch (x) { flash(x.message, false); } };
$("saveBook").onclick = async () => { try { await api("/admin/api/book", { id: $("bid").value, title: $("btitle").value, subtitle: $("bsub").value, sort: $("bsort").value }); await load(); flash("Buku disimpan."); } catch (e) { flash(e.message, false); } };
document.addEventListener("click", async (ev) => {
  const t = ev.target.closest("button"); if (!t) return;
  try {
    if (t.dataset.pick) pick(t.dataset.pick);
    if (t.dataset.reset && confirm("Buat kod baru untuk " + t.dataset.reset + "? Kod lama tidak boleh dipakai lagi.")) { await api("/admin/api/buyer/reset", { email: t.dataset.reset }); await load(); pick(t.dataset.reset); flash("Kod baru dibuat."); }
    if (t.dataset.del && confirm("Padam pembeli " + t.dataset.del + " dan semua aksesnya?")) { await api("/admin/api/buyer/delete", { email: t.dataset.del }); await load(); flash("Pembeli dipadam."); }
    if (t.dataset.import) { const type = prompt("Jenis fail: pdf, epub atau cover", "pdf"); if (!type) return; const url = prompt("Link terus ke fail (" + type + "):"); if (!url) return;
      flash("Mengambil fail..."); const d = await api("/admin/api/import/" + t.dataset.import + "/" + type.trim().toLowerCase(), { url }); await load(); flash("Fail disimpan (" + (d.size / 1048576).toFixed(1) + " MB)."); }
    if (t.dataset.editbook) { const b = S.books.find(x => x.id === t.dataset.editbook); $("bid").value = b.id; $("btitle").value = b.title; $("bsub").value = b.subtitle || ""; $("bsort").value = b.sort; document.querySelector("details").open = true; }
    if (t.dataset.delbook && confirm("Padam buku " + t.dataset.delbook + ", failnya, dan akses semua pembeli ke buku ini?")) { await api("/admin/api/book/delete", { id: t.dataset.delbook }); await load(); flash("Buku dipadam."); }
  } catch (e) { flash(e.message, false); }
});
document.addEventListener("change", async (ev) => {
  const i = ev.target; if (!i.dataset.up || !i.files[0]) return;
  const f = i.files[0]; flash("Memuat naik " + f.name + "...");
  try { const r = await fetch("/admin/api/file/" + i.dataset.up + "/" + i.dataset.type, { method: "PUT", body: f });
    const d = await r.json(); if (!r.ok) throw new Error(d.error || "Gagal"); await load(); flash(f.name + " dimuat naik."); } catch (e) { flash(e.message, false); }
  i.value = "";
});
load();
</script></main>`, { title: "Admin" });
}

// ---------- router ----------
export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runImportQueue(env));
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const method = request.method;
    try {
      // buyer side
      if (path === "/" && method === "GET") {
        if (await buyerSession(request, env)) return redirect("/buku");
        return loginPage("", "", (await getSetting(env, "require_code", "1")) === "1");
      }
      if (path === "/login" && method === "POST") return handleLogin(request, env);
      if (path === "/logout") return redirect("/", { "Set-Cookie": setCookie("u", "", 0) });

      let m = path.match(/^\/cover\/([a-z0-9-]+)$/);
      if (m) {
        const book = await env.DB.prepare("SELECT * FROM books WHERE id = ?").bind(m[1]).first();
        return book ? serveFile(env, book, "cover", false) : new Response("Tiada", { status: 404 });
      }

      if (path === "/buku" || path.startsWith("/baca/") || path.startsWith("/fail/")) {
        const buyer = await buyerSession(request, env);
        if (!buyer) return path.startsWith("/fail/") ? new Response("Sila log masuk.", { status: 401 }) : redirect("/");
        if (path === "/buku") return shelfPage(env, buyer);
        m = path.match(/^\/(baca|fail)\/([a-z0-9-]+)(?:\/(pdf|epub))?$/);
        if (!m) return new Response("Tiada", { status: 404 });
        const book = await env.DB.prepare("SELECT * FROM books WHERE id = ?").bind(m[2]).first();
        if (!book || !(await hasAccess(env, buyer.email, book.id))) return html(`${topBar(`<a href="/buku">Buku saya</a>`)}<main><div class="card empty">Anda tiada akses ke buku ini.</div></main>`, { status: 403 });
        if (m[1] === "baca") return readerPage(book);
        if (!m[3]) return new Response("Tiada", { status: 404 });
        return serveFile(env, book, m[3], url.searchParams.has("dl"));
      }

      // admin side
      if (path === "/admin/login" && method === "POST") {
        const pw = String((await request.formData()).get("password") || "");
        if (!env.ADMIN_PASSWORD || !sameString(pw, env.ADMIN_PASSWORD)) return adminLogin("Kata laluan salah.");
        const token = await signToken(env, { admin: true, x: Date.now() + 7 * 864e5 });
        return redirect("/admin", { "Set-Cookie": setCookie("a", token, 7 * 86400) });
      }
      if (path === "/admin/logout") return redirect("/admin", { "Set-Cookie": setCookie("a", "", 0) });
      if (path === "/admin" || path.startsWith("/admin/")) {
        if (!(await isAdmin(request, env))) return path.startsWith("/admin/api/") ? json({ error: "Sila log masuk." }, 401) : adminLogin();
        if (path === "/admin") return adminPage();
        return adminApi(request, env, path);
      }
      return html(`${topBar()}<main><div class="card empty">Halaman tidak dijumpai. <a href="/">Ke laman utama</a></div></main>`, { status: 404 });
    } catch (err) {
      console.error(err);
      if (path.startsWith("/admin/api/")) return json({ error: String(err.message || err) }, 500);
      return html(`${topBar()}<main><div class="card empty">Ada masalah. Cuba lagi sebentar.</div></main>`, { status: 500 });
    }
  },
};
