// E-book store on one Cloudflare Worker.
// Public: catalog (/), book pages (/e/<id>), checkout (manual transfer, ToyyibPay FPX, or a Shopee link),
// order status pages that hand out access. Buyers log in with email + access code to read or download.
// Storage: D1 (books, buyers, access, orders, settings) and KV (PDF, EPUB, covers, receipts, QR image).
// Secrets: ADMIN_PASSWORD (the /admin page) and SESSION_SECRET (signs cookies).

const SESSION_DAYS = 60;
const FILE_TYPES = {
  pdf: { ct: "application/pdf", ext: "pdf" },
  epub: { ct: "application/epub+zip", ext: "epub" },
  cover: { ct: "image/jpeg", ext: "jpg" },
};
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const MAX_RECEIPT = 4 * 1024 * 1024;
const DEFAULTS = {
  site_name: "E-Book Asyraf Muda",
  site_tagline: "E-book dalam Bahasa Melayu. Bayar, terus baca di telefon atau muat turun.",
  require_code: "1",
  pay_manual: "0",
  manual_info: "",
  pay_toyyib: "0",
  toyyib_secret: "",
  toyyib_category: "",
  toyyib_sandbox: "1",
  pay_shopee: "1",
};
const PUBLIC_SETTING_KEYS = ["site_name", "site_tagline", "require_code", "pay_manual", "manual_info", "pay_toyyib", "toyyib_category", "toyyib_sandbox", "pay_shopee"];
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

function randomFrom(alphabet, n) {
  const r = crypto.getRandomValues(new Uint8Array(n));
  return Array.from(r, (x) => alphabet[x % alphabet.length]).join("");
}
const newCode = () => randomFrom(CODE_ALPHABET, 6);
const newOrderId = () => "P" + randomFrom(CODE_ALPHABET, 7);
const newSecret = () => b64url(crypto.getRandomValues(new Uint8Array(18)));

const normEmail = (e) => String(e || "").trim().toLowerCase();
const normCode = (c) => String(c || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
const normPhone = (p) => String(p || "").replace(/[^0-9]/g, "");
const validEmail = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);
const rm = (cents) => "RM" + (Number(cents || 0) / 100).toFixed(2);
const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json; charset=utf-8" } });
const redirect = (to, headers = {}) => new Response(null, { status: 303, headers: { Location: to, ...headers } });

async function getSettings(env) {
  const { results } = await env.DB.prepare("SELECT key, value FROM settings").all();
  const s = { ...DEFAULTS };
  for (const r of results) s[r.key] = r.value;
  return s;
}

const putSetting = (env, key, value) =>
  env.DB.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(key, String(value))
    .run();

// Which ways of paying are switched on and fully set up.
function payOptions(S, book) {
  return {
    manual: S.pay_manual === "1" && !!(S.has_qr || S.manual_info.trim()),
    toyyib: S.pay_toyyib === "1" && !!S.toyyib_secret && !!S.toyyib_category,
    shopee: S.pay_shopee === "1" && /^https?:\/\//.test(book.shopee_url || ""),
  };
}

async function buyerSession(request, env) {
  const t = await readToken(env, getCookie(request, "u"));
  if (!t || !t.e) return null;
  const buyer = await env.DB.prepare("SELECT email, code FROM buyers WHERE email = ?").bind(t.e).first();
  // A reset code signs everyone out who logged in with the old one.
  if (!buyer || !sameString(buyer.code, t.c)) return null;
  return buyer;
}

async function loginCookie(env, buyer) {
  const token = await signToken(env, { e: buyer.email, c: buyer.code, x: Date.now() + SESSION_DAYS * 864e5 });
  return setCookie("u", token, SESSION_DAYS * 86400);
}

async function isAdmin(request, env) {
  const t = await readToken(env, getCookie(request, "a"));
  return !!(t && t.admin);
}

async function hasAccess(env, email, bookId) {
  const row = await env.DB.prepare("SELECT 1 AS ok FROM access WHERE email = ? AND book_id = ?").bind(email, bookId).first();
  return !!row;
}

const bookIds = (book) => (book.bundle ? book.bundle.split(",").map((x) => x.trim()).filter(Boolean) : [book.id]);

async function hasQr(env) {
  const v = await env.FILES.get("site:qr", { type: "stream" });
  if (!v) return false;
  await v.cancel();
  return true;
}

// Give an order's books to its email. Creates the buyer (with a new code) if needed. Safe to call twice.
async function grantOrder(env, orderId) {
  const order = await env.DB.prepare("SELECT * FROM orders WHERE id = ?").bind(orderId).first();
  if (!order || order.status === "paid") return order;
  const book = await env.DB.prepare("SELECT * FROM books WHERE id = ?").bind(order.book_id).first();
  const exists = await env.DB.prepare("SELECT email FROM buyers WHERE email = ?").bind(order.email).first();
  const stmts = [];
  if (!exists) {
    stmts.push(env.DB.prepare("INSERT INTO buyers (email, code, note) VALUES (?, ?, ?)").bind(order.email, newCode(), `Pesanan ${order.id}`));
  }
  for (const id of book ? bookIds(book) : [order.book_id]) {
    stmts.push(env.DB.prepare("INSERT OR IGNORE INTO access (email, book_id) SELECT ?, id FROM books WHERE id = ?").bind(order.email, id));
  }
  stmts.push(
    env.DB.prepare("UPDATE orders SET status = 'paid', paid_at = CURRENT_TIMESTAMP, new_buyer = ? WHERE id = ? AND status != 'paid'")
      .bind(exists ? 0 : 1, order.id),
  );
  await env.DB.batch(stmts);
  return env.DB.prepare("SELECT * FROM orders WHERE id = ?").bind(orderId).first();
}

// ---------- ToyyibPay ----------
const toyyibBase = (env, S) => env.TOYYIB_BASE || (S.toyyib_sandbox === "1" ? "https://dev.toyyibpay.com" : "https://toyyibpay.com");
const toyyibText = (s, max) => String(s || "").replace(/[^A-Za-z0-9 _]/g, " ").replace(/\s+/g, " ").trim().slice(0, max) || "Ebook";

async function createToyyibBill(env, S, order, book, origin) {
  const form = new URLSearchParams({
    userSecretKey: S.toyyib_secret,
    categoryCode: S.toyyib_category,
    billName: toyyibText(book.title, 30),
    billDescription: toyyibText(`${book.title} ebook PDF EPUB order ${order.id}`, 100),
    billPriceSetting: "1",
    billPayorInfo: "1",
    billAmount: String(order.amount_cents),
    billReturnUrl: `${origin}/order/${order.id}?t=${order.token}`,
    billCallbackUrl: `${origin}/api/toyyibpay/callback`,
    billExternalReferenceNo: order.id,
    billTo: order.name.slice(0, 60),
    billEmail: order.email,
    billPhone: order.phone,
    billPaymentChannel: "0",
    billExpiryDays: "3",
  });
  const r = await fetch(`${toyyibBase(env, S)}/index.php/api/createBill`, { method: "POST", body: form });
  const text = await r.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* plain-text error */ }
  const code = Array.isArray(data) && data[0] && data[0].BillCode;
  if (!code) throw new Error("ToyyibPay: " + String((data && data.msg) || text).slice(0, 160));
  return code;
}

// Ask ToyyibPay whether the bill was paid; never trust the browser or the callback body alone.
async function verifyToyyib(env, S, order) {
  if (!order || order.status !== "pending" || order.method !== "toyyibpay" || !order.bill_code || !S.toyyib_secret) return order;
  const form = new URLSearchParams({ billCode: order.bill_code, userSecretKey: S.toyyib_secret, billpaymentStatus: "1" });
  let list = [];
  try {
    const r = await fetch(`${toyyibBase(env, S)}/index.php/api/getBillTransactions`, { method: "POST", body: form });
    list = JSON.parse(await r.text());
  } catch {
    return order;
  }
  if (!Array.isArray(list)) return order;
  const paid = list.find(
    (t) =>
      String(t.billpaymentStatus) === "1" &&
      (!t.billExternalReferenceNo || t.billExternalReferenceNo === order.id) &&
      Math.round(parseFloat(t.billpaymentAmount) * 100) >= order.amount_cents,
  );
  return paid ? grantOrder(env, order.id) : order;
}

// ---------- look ----------
const CSS = `
:root{--ink:#14213d;--muted:#5b6478;--line:#e4e1d8;--bg:#f7f5ef;--card:#fff;--gold:#b8892b;--gold2:#e2b65a;--ok:#2f8f4e;--bad:#c0392b}
*{box-sizing:border-box}
body{margin:0;font:16px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:var(--ink);background:var(--bg)}
a{color:inherit}
header.top{background:#0b1020;color:#fff;padding:14px 20px;display:flex;align-items:center;justify-content:space-between;gap:12px}
header.top .brand{font-weight:700;letter-spacing:.02em;text-decoration:none;color:#fff}
header.top nav a{color:#cfd6e6;text-decoration:none;font-size:14px;margin-left:14px}
main{max-width:1040px;margin:0 auto;padding:28px 18px 60px}
h1{font-size:26px;margin:0 0 6px;line-height:1.25}
h2{font-size:19px;margin:28px 0 12px}
p.lead{color:var(--muted);margin:0 0 22px}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:20px}
.narrow{max-width:460px;margin:30px auto}
label{display:block;font-weight:600;font-size:14px;margin:14px 0 6px}
input[type=email],input[type=text],input[type=password],input[type=number],input[type=url],input[type=tel],input[type=file],textarea,select{width:100%;padding:11px 12px;border:1px solid #cfcac0;border-radius:10px;font:inherit;background:#fff}
textarea{font:14px/1.5 system-ui,sans-serif}
input:focus,textarea:focus{outline:2px solid var(--gold2);border-color:var(--gold)}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;padding:11px 16px;border-radius:10px;border:1px solid var(--ink);background:var(--ink);color:#fff;font:600 15px system-ui,sans-serif;text-decoration:none;cursor:pointer;text-align:center}
.btn.gold{background:var(--gold);border-color:var(--gold)}
.btn.line{background:#fff;color:var(--ink)}
.btn.orange{background:#ee4d2d;border-color:#ee4d2d}
.btn.small{padding:6px 10px;font-size:13px;border-radius:8px}
.btn.danger{background:#fff;color:var(--bad);border-color:#e7b6b0}
.btn.wide{width:100%;margin-top:14px}
.btn[disabled]{opacity:.6;cursor:wait}
.msg{padding:10px 12px;border-radius:10px;margin:12px 0;font-size:14px}
.msg.err{background:#fbeaea;color:var(--bad)}
.msg.ok{background:#e8f5ec;color:var(--ok)}
.msg.info{background:#eef2fb;color:#2c3e66}
.hint{color:var(--muted);font-size:13px;margin-top:10px}
.shelf{display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:20px}
.book{background:var(--card);border:1px solid var(--line);border-radius:14px;overflow:hidden;display:flex;flex-direction:column;text-decoration:none}
.cov{aspect-ratio:2/3;background:#1b2338 center/contain no-repeat;position:relative}
.collage{position:absolute;inset:0;display:flex;align-items:center;justify-content:center}
.collage span{width:46%;aspect-ratio:2/3;background:center/cover no-repeat;border-radius:4px;box-shadow:0 6px 16px rgba(0,0,0,.45);margin:0 -9%}
.collage span:nth-child(1){transform:rotate(-8deg) translateY(6px)}.collage span:nth-child(3){transform:rotate(8deg) translateY(6px)}.collage span:nth-child(2){z-index:2;transform:translateY(-8px)}
.badge{position:absolute;top:10px;left:10px;background:#ee4d2d;color:#fff;font:700 12px system-ui;padding:3px 9px;border-radius:20px;z-index:3}
.book .info{padding:14px;display:flex;flex-direction:column;gap:6px;flex:1}
.book h3{margin:0;font-size:16px;line-height:1.3}
.book .sub{color:var(--muted);font-size:13px;margin:0}
.book .price{font-weight:700;color:var(--gold);margin-top:auto}
.book .acts{display:flex;flex-wrap:wrap;gap:8px;margin-top:auto}
.detail{display:grid;grid-template-columns:minmax(0,340px) 1fr;gap:30px;align-items:start}
.detail .cov{border-radius:12px;overflow:hidden;box-shadow:0 10px 30px rgba(0,0,0,.18)}
.bigprice{font-size:28px;font-weight:800;color:var(--gold);margin:10px 0 16px}
.paybtns{display:flex;flex-direction:column;gap:10px;max-width:420px}
.desc ul{padding-left:20px}
.empty{text-align:center;color:var(--muted);padding:40px 10px}
table{width:100%;border-collapse:collapse;font-size:14px}
th,td{text-align:left;padding:9px 8px;border-bottom:1px solid var(--line);vertical-align:top}
th{font-size:12px;text-transform:uppercase;letter-spacing:.05em;color:var(--muted)}
.chip{display:inline-block;background:#f1ead9;color:#6b4e12;border-radius:20px;padding:2px 9px;font-size:12px;margin:2px 4px 2px 0}
.st-pending{background:#fff4d6;color:#8a5a00}.st-paid{background:#e3f4e8;color:#1f6b39}.st-rejected{background:#fbeaea;color:#a23125}
.code{font:600 15px ui-monospace,Menlo,monospace;letter-spacing:.08em}
.bigcode{font:800 30px ui-monospace,Menlo,monospace;letter-spacing:.18em;background:#f6efdc;border-radius:12px;padding:12px;text-align:center;margin:8px 0}
.row{display:flex;gap:10px;flex-wrap:wrap;align-items:center}
.checks label{display:flex;gap:8px;align-items:center;font-weight:500;margin:6px 0}
.grid2{display:grid;grid-template-columns:1fr 1fr;gap:20px}
.qr{max-width:260px;width:100%;border-radius:12px;border:1px solid var(--line);display:block;margin:10px auto}
.amount{font-size:22px;font-weight:800;text-align:center;margin:6px 0}
@media(max-width:760px){.grid2,.detail{grid-template-columns:1fr}.hide-sm{display:none}.detail .cov{max-width:300px;margin:0 auto}}
@media(max-width:520px){.shelf{grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}.book .info{padding:10px}.book h3{font-size:14px}main{padding:20px 12px 50px}}
.ok{color:var(--ok)}.bad{color:var(--bad)}
footer{color:var(--muted);font-size:13px;text-align:center;padding:30px 10px}
`;

function page(S, title, body, { status = 200, headers = {}, meta = "", index = false } = {}) {
  const doc = `<!DOCTYPE html><html lang="ms"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>${index ? "" : '<meta name="robots" content="noindex">'}${meta}<style>${CSS}</style></head><body>${body}
<footer>${esc(S.site_name)}</footer></body></html>`;
  return new Response(doc, { status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", ...headers } });
}

const topBar = (S, right = "") =>
  `<header class="top"><a class="brand" href="/">${esc(S.site_name)}</a><nav>${right}</nav></header>`;

async function navFor(request, env) {
  return (await buyerSession(request, env)) ? `<a href="/buku">Buku saya</a>` : `<a href="/masuk">Log masuk</a>`;
}

function coverBox(book, booksById) {
  if (book.has_cover) return `<div class="cov" style="background-image:url('/cover/${esc(book.id)}?v=${esc(book.cover_v || 0)}')"></div>`;
  if (book.bundle) {
    const parts = bookIds(book).map((id) => booksById[id]).filter((b) => b && b.has_cover).slice(0, 3);
    return `<div class="cov"><span class="badge">PAKEJ</span><div class="collage">${parts
      .map((b) => `<span style="background-image:url('/cover/${esc(b.id)}?v=${esc(b.cover_v || 0)}')"></span>`)
      .join("")}</div></div>`;
  }
  return `<div class="cov"></div>`;
}

function renderDesc(text) {
  return String(text || "")
    .split(/\n\s*\n/)
    .map((block) => {
      const lines = block.split("\n").map((l) => l.trim()).filter(Boolean);
      if (!lines.length) return "";
      if (lines.every((l) => /^[-•]\s+/.test(l))) return `<ul>${lines.map((l) => `<li>${esc(l.replace(/^[-•]\s+/, ""))}</li>`).join("")}</ul>`;
      return `<p>${lines.map(esc).join("<br>")}</p>`;
    })
    .join("");
}

// ---------- public pages ----------
async function catalogPage(request, env, S) {
  const all = (await env.DB.prepare("SELECT * FROM books ORDER BY sort, title").all()).results;
  const byId = Object.fromEntries(all.map((b) => [b.id, b]));
  const shown = all.filter((b) => b.visible && b.price_cents > 0);
  const cards = shown
    .map(
      (b) => `<a class="book" href="/e/${esc(b.id)}">${coverBox(b, byId)}<div class="info"><h3>${esc(b.title)}</h3>
${b.subtitle ? `<p class="sub">${esc(b.subtitle)}</p>` : ""}<div class="price">${rm(b.price_cents)}</div></div></a>`,
    )
    .join("");
  const origin = new URL(request.url).origin;
  const ogImg = shown.find((b) => b.has_cover);
  const meta = `<meta name="description" content="${esc(S.site_tagline)}"><meta property="og:title" content="${esc(S.site_name)}">
<meta property="og:description" content="${esc(S.site_tagline)}"><meta property="og:type" content="website"><meta property="og:url" content="${esc(origin)}/">
${ogImg ? `<meta property="og:image" content="${esc(origin)}/cover/${esc(ogImg.id)}">` : ""}`;
  return page(S, S.site_name, `${topBar(S, await navFor(request, env))}<main>
<h1>${esc(S.site_name)}</h1><p class="lead">${esc(S.site_tagline)}</p>
${shown.length ? `<div class="shelf">${cards}</div>` : `<div class="card empty">Belum ada e-book dijual.</div>`}
</main>`, { meta, index: true });
}

async function bookPage(request, env, S, book) {
  const all = (await env.DB.prepare("SELECT * FROM books ORDER BY sort, title").all()).results;
  const byId = Object.fromEntries(all.map((b) => [b.id, b]));
  const pay = payOptions(S, book);
  const btns = [];
  if (pay.toyyib) btns.push(`<a class="btn gold" href="/beli/${esc(book.id)}/fpx">Bayar dengan FPX (online banking)</a>`);
  if (pay.manual) btns.push(`<a class="btn" href="/beli/${esc(book.id)}/manual">Bayar DuitNow QR / pindahan bank</a>`);
  if (pay.shopee) btns.push(`<a class="btn orange" href="${esc(book.shopee_url)}" target="_blank" rel="noopener">Beli di Shopee</a>`);
  const included = book.bundle
    ? `<p><b>Dalam pakej ini:</b></p><ul>${bookIds(book).map((id) => `<li><a href="/e/${esc(id)}">${esc(byId[id]?.title || id)}</a></li>`).join("")}</ul>`
    : "";
  const origin = new URL(request.url).origin;
  const descText = (book.subtitle ? book.subtitle + ". " : "") + String(book.description || "").replace(/\s+/g, " ").slice(0, 150);
  const img = book.has_cover ? book : bookIds(book).map((id) => byId[id]).find((b) => b && b.has_cover);
  const meta = `<meta name="description" content="${esc(descText)}"><meta property="og:title" content="${esc(book.title)} (${rm(book.price_cents)})">
<meta property="og:description" content="${esc(descText)}"><meta property="og:type" content="product"><meta property="og:url" content="${esc(origin)}/e/${esc(book.id)}">
${img ? `<meta property="og:image" content="${esc(origin)}/cover/${esc(img.id)}">` : ""}`;
  return page(S, `${book.title} | ${S.site_name}`, `${topBar(S, await navFor(request, env))}<main>
<p class="hint" style="margin-top:0"><a href="/">&larr; Semua e-book</a></p>
<div class="detail"><div>${coverBox(book, byId)}</div><div>
<h1>${esc(book.title)}</h1>${book.subtitle ? `<p class="lead" style="margin:0">${esc(book.subtitle)}</p>` : ""}
<div class="bigprice">${rm(book.price_cents)}</div>
${btns.length ? `<div class="paybtns">${btns.join("")}</div>` : `<div class="msg info">E-book ini belum boleh dibeli di sini.</div>`}
<p class="hint">Lepas bayar, anda boleh baca terus dalam browser atau muat turun PDF dan EPUB. Untuk kegunaan peribadi sahaja.</p>
<div class="desc">${renderDesc(book.description)}${included}</div>
</div></div></main>`, { meta, index: true });
}

function loginPage(S, error = "", email = "", requireCode = true) {
  return page(S, `Log masuk | ${S.site_name}`, `${topBar(S, `<a href="/">Kedai</a>`)}<main><div class="narrow card">
<h1>Log masuk</h1><p class="lead">Baca atau muat turun e-book yang anda beli.</p>
${error ? `<div class="msg err">${esc(error)}</div>` : ""}
<form method="post" action="/login">
<label for="email">Email</label><input id="email" name="email" type="email" required autocomplete="email" value="${esc(email)}">
${requireCode ? `<label for="code">Kod akses</label><input id="code" name="code" type="text" required autocomplete="off" autocapitalize="characters" placeholder="Contoh: K7M2QX">` : ""}
<button class="btn gold wide" type="submit">Masuk</button></form>
<p class="hint">${requireCode ? "Kod akses ada pada halaman pesanan anda, atau dalam mesej daripada penjual." : "Guna email yang anda beri semasa membeli."}</p>
</div></main>`);
}

async function handleLogin(request, env, S) {
  const form = await request.formData();
  const email = normEmail(form.get("email"));
  const code = normCode(form.get("code"));
  const requireCode = S.require_code === "1";
  const buyer = await env.DB.prepare("SELECT email, code FROM buyers WHERE email = ?").bind(email).first();
  if (!buyer || (requireCode && !sameString(buyer.code, code))) {
    return loginPage(S, requireCode ? "Email atau kod tidak betul." : "Email ini belum ada pembelian.", email, requireCode);
  }
  await env.DB.prepare("UPDATE buyers SET last_login = CURRENT_TIMESTAMP WHERE email = ?").bind(email).run();
  return redirect("/buku", { "Set-Cookie": await loginCookie(env, buyer) });
}

async function shelfPage(env, S, buyer) {
  const { results } = await env.DB.prepare(
    `SELECT b.* FROM books b JOIN access a ON a.book_id = b.id WHERE a.email = ? AND b.bundle = '' ORDER BY b.sort, b.title`,
  ).bind(buyer.email).all();
  const cards = results
    .map((b) => {
      const acts = [];
      if (b.has_pdf) acts.push(`<a class="btn gold small" href="/baca/${esc(b.id)}">Baca</a>`);
      if (b.has_pdf) acts.push(`<a class="btn line small" href="/fail/${esc(b.id)}/pdf?dl=1">PDF</a>`);
      if (b.has_epub) acts.push(`<a class="btn line small" href="/fail/${esc(b.id)}/epub?dl=1">EPUB</a>`);
      if (!acts.length) acts.push(`<span class="hint">Fail sedang disediakan.</span>`);
      return `<div class="book">${coverBox(b, {})}<div class="info"><h3>${esc(b.title)}</h3>
${b.subtitle ? `<p class="sub">${esc(b.subtitle)}</p>` : ""}<div class="acts">${acts.join("")}</div></div></div>`;
    })
    .join("");
  return page(S, `Buku saya | ${S.site_name}`, `${topBar(S, `<a href="/">Kedai</a><a href="/logout">Log keluar</a>`)}<main>
<h1>Buku saya</h1><p class="lead">${esc(buyer.email)}</p>
${results.length ? `<div class="shelf">${cards}</div>` : `<div class="card empty">Belum ada buku untuk email ini. <a href="/">Lihat kedai</a></div>`}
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

// ---------- checkout ----------
async function buyableBook(env, S, id, method) {
  const book = await env.DB.prepare("SELECT * FROM books WHERE id = ?").bind(id).first();
  if (!book || !book.visible || !(book.price_cents > 0)) return null;
  return payOptions(S, book)[method] ? book : null;
}

async function createOrder(env, book, method, f) {
  const order = {
    id: newOrderId(),
    token: newSecret(),
    email: normEmail(f.email),
    name: String(f.name || "").trim().slice(0, 80),
    phone: normPhone(f.phone).slice(0, 15),
    book_id: book.id,
    amount_cents: book.price_cents,
    method,
  };
  await env.DB.prepare(
    "INSERT INTO orders (id, token, email, name, phone, book_id, amount_cents, method) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).bind(order.id, order.token, order.email, order.name, order.phone, order.book_id, order.amount_cents, order.method).run();
  return { ...order, status: "pending", has_receipt: 0, bill_code: null };
}

function manualPage(S, book) {
  return page(S, `Bayar | ${book.title}`, `${topBar(S, `<a href="/e/${esc(book.id)}">Kembali</a>`)}<main><div class="narrow card">
<h1>${esc(book.title)}</h1><div class="amount">${rm(book.price_cents)}</div>
<ol class="hint" style="font-size:14px;color:var(--ink)"><li>Bayar jumlah di atas guna QR DuitNow atau pindahan bank.</li><li>Isi email anda dan muat naik resit.</li><li>Kami semak resit dan buka akses. Kod akses akan keluar di halaman pesanan anda.</li></ol>
${S.has_qr ? `<img class="qr" src="/site/qr" alt="QR DuitNow">` : ""}
${S.manual_info.trim() ? `<div class="msg info" style="white-space:pre-line">${esc(S.manual_info)}</div>` : ""}
<div id="err"></div>
<form id="f"><label for="email">Email</label><input id="email" type="email" required autocomplete="email" placeholder="untuk log masuk nanti">
<label for="name">Nama (pilihan)</label><input id="name" type="text" autocomplete="name">
<label for="phone">No. telefon (pilihan, untuk dihubungi)</label><input id="phone" type="tel" autocomplete="tel" placeholder="0123456789">
<label for="rcpt">Resit pembayaran (gambar atau PDF)</label><input id="rcpt" type="file" accept="image/*,application/pdf" required>
<button class="btn gold wide" id="go" type="submit">Hantar resit</button></form>
<p class="hint">Simpan halaman pesanan yang keluar selepas ini. Kod akses anda akan dipaparkan di situ.</p>
</div></main>
<script>
const $ = (id) => document.getElementById(id);
function shrink(file){ return new Promise((ok) => {
  if (!file.type.startsWith("image/")) return ok(file);
  const img = new Image(); img.onload = () => { const s = Math.min(1, 1600 / Math.max(img.width, img.height));
    const c = document.createElement("canvas"); c.width = Math.round(img.width * s); c.height = Math.round(img.height * s);
    c.getContext("2d").drawImage(img, 0, 0, c.width, c.height); c.toBlob(b => ok(b || file), "image/jpeg", 0.85); };
  img.onerror = () => ok(file); img.src = URL.createObjectURL(file); }); }
$("f").onsubmit = async (e) => {
  e.preventDefault(); $("err").innerHTML = ""; $("go").disabled = true; $("go").textContent = "Menghantar...";
  try {
    const file = await shrink($("rcpt").files[0]);
    if (file.size > ${MAX_RECEIPT}) throw new Error("Fail resit terlalu besar. Maksimum 4 MB.");
    const r = await fetch("/api/order", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ book: "${esc(book.id)}", method: "manual", email: $("email").value, name: $("name").value, phone: $("phone").value }) });
    const d = await r.json(); if (!r.ok) throw new Error(d.error || "Gagal");
    const u = await fetch("/api/order/" + d.id + "/receipt?t=" + d.token, { method: "PUT", headers: { "Content-Type": file.type || "application/octet-stream" }, body: file });
    if (!u.ok) { const x = await u.json().catch(() => ({})); location.href = "/order/" + d.id + "?t=" + d.token; return; }
    location.href = "/order/" + d.id + "?t=" + d.token;
  } catch (x) { $("err").innerHTML = '<div class="msg err"></div>'; $("err").firstChild.textContent = x.message; $("go").disabled = false; $("go").textContent = "Hantar resit"; }
};
</script>`);
}

function fpxPage(S, book, error = "", f = {}) {
  return page(S, `Bayar | ${book.title}`, `${topBar(S, `<a href="/e/${esc(book.id)}">Kembali</a>`)}<main><div class="narrow card">
<h1>${esc(book.title)}</h1><div class="amount">${rm(book.price_cents)}</div>
<p class="hint" style="text-align:center;margin-top:0">Bayar dengan FPX (online banking) melalui ToyyibPay. Akses terus dibuka selepas bayaran berjaya.</p>
${error ? `<div class="msg err">${esc(error)}</div>` : ""}
<form method="post" action="/beli/${esc(book.id)}/fpx">
<label for="email">Email</label><input id="email" name="email" type="email" required autocomplete="email" value="${esc(f.email || "")}" placeholder="untuk log masuk nanti">
<label for="name">Nama</label><input id="name" name="name" type="text" required autocomplete="name" value="${esc(f.name || "")}">
<label for="phone">No. telefon</label><input id="phone" name="phone" type="tel" required autocomplete="tel" value="${esc(f.phone || "")}" placeholder="0123456789">
<button class="btn gold wide" type="submit">Teruskan ke bayaran</button></form>
${S.toyyib_sandbox === "1" ? `<div class="msg info">Mod ujian: tiada wang sebenar ditolak.</div>` : ""}
</div></main>`);
}

async function orderPage(request, env, S, order) {
  const book = await env.DB.prepare("SELECT * FROM books WHERE id = ?").bind(order.book_id).first();
  const title = book ? book.title : order.book_id;
  const link = `/order/${esc(order.id)}?t=${esc(order.token)}`;
  let body = "";
  const headers = {};
  if (order.status === "paid") {
    const buyer = await env.DB.prepare("SELECT email, code FROM buyers WHERE email = ?").bind(order.email).first();
    if (order.new_buyer && buyer) {
      headers["Set-Cookie"] = await loginCookie(env, buyer);
      body = `<div class="msg ok">Pembayaran diterima. Terima kasih!</div>
<p>Akaun anda sudah dibuka. Untuk log masuk di telefon atau komputer lain, guna:</p>
<p><b>Email:</b> ${esc(buyer.email)}</p><p style="margin-bottom:0"><b>Kod akses:</b></p><div class="bigcode">${esc(buyer.code)}</div>
<p class="hint">Simpan kod ini. Ambil gambar skrin pun boleh.</p>
<a class="btn gold wide" href="/buku">Buka buku saya</a>`;
    } else {
      body = `<div class="msg ok">Pembayaran diterima. Terima kasih!</div>
<p><b>${esc(title)}</b> sudah ditambah ke akaun <b>${esc(order.email)}</b>. Log masuk dengan email dan kod akses yang anda dapat semasa pembelian pertama.</p>
<a class="btn gold wide" href="/masuk">Log masuk</a>
<p class="hint">Terlupa kod? Hubungi penjual dengan nombor pesanan ${esc(order.id)}.</p>`;
    }
  } else if (order.status === "rejected") {
    body = `<div class="msg err">Pesanan ini tidak dapat diteruskan.${order.note ? " " + esc(order.note) : ""}</div><p>Hubungi penjual dengan nombor pesanan ${esc(order.id)}.</p>`;
  } else if (order.method === "toyyibpay") {
    body = `<div class="msg info">Pembayaran belum disahkan.</div><p>Kalau anda sudah bayar, tunggu sebentar dan tekan Semak semula.</p>
<div class="row"><a class="btn gold" href="${esc(toyyibBase(env, S))}/${esc(order.bill_code || "")}">Bayar sekarang</a><a class="btn line" href="${link}">Semak semula</a></div>`;
  } else if (!order.has_receipt) {
    body = `<div class="msg err">Resit belum diterima.</div><p>Muat naik resit pembayaran anda:</p>
<div id="err" class="bad"></div><input id="rcpt" type="file" accept="image/*,application/pdf"><button class="btn gold wide" id="go">Hantar resit</button>
<script>
document.getElementById("go").onclick = async () => { const f = document.getElementById("rcpt").files[0]; if (!f) return;
  const r = await fetch("/api/order/${esc(order.id)}/receipt?t=${esc(order.token)}", { method: "PUT", headers: { "Content-Type": f.type || "application/octet-stream" }, body: f });
  if (r.ok) location.reload(); else { const x = await r.json().catch(() => ({})); document.getElementById("err").textContent = x.error || "Gagal"; } };
</script>`;
  } else {
    body = `<div class="msg info">Resit diterima. Kami sedang menyemak pembayaran anda.</div>
<p>Simpan atau <i>bookmark</i> halaman ini. Bila pembayaran disahkan, kod akses anda akan keluar di sini.</p>
<a class="btn line" href="${link}">Semak semula</a>`;
  }
  return page(S, `Pesanan ${order.id}`, `${topBar(S, `<a href="/">Kedai</a>`)}<main><div class="narrow card">
<p class="hint" style="margin-top:0">Pesanan ${esc(order.id)}</p><h1>${esc(title)}</h1><p class="lead">${rm(order.amount_cents)} &middot; ${esc(order.email)}</p>
${body}</div></main>`, { headers });
}

// ---------- admin ----------
function adminLogin(S, error = "") {
  return page(S, "Admin", `${topBar(S)}<main><div class="narrow card"><h1>Admin</h1>
${error ? `<div class="msg err">${esc(error)}</div>` : ""}
<form method="post" action="/admin/login"><label for="pw">Kata laluan admin</label>
<input id="pw" name="password" type="password" required autocomplete="current-password">
<button class="btn wide" type="submit">Masuk</button></form></div></main>`);
}

async function adminState(env, origin) {
  const books = (await env.DB.prepare("SELECT * FROM books ORDER BY sort, title").all()).results;
  const buyers = (await env.DB.prepare("SELECT * FROM buyers ORDER BY created_at DESC").all()).results;
  const access = (await env.DB.prepare("SELECT email, book_id FROM access").all()).results;
  const orders = (await env.DB.prepare("SELECT * FROM orders ORDER BY (status = 'pending') DESC, created_at DESC LIMIT 300").all()).results;
  for (const o of orders) delete o.token;
  const byEmail = {};
  for (const a of access) (byEmail[a.email] ||= []).push(a.book_id);
  for (const b of buyers) b.books = byEmail[b.email] || [];
  const S = await getSettings(env);
  const settings = Object.fromEntries(PUBLIC_SETTING_KEYS.map((k) => [k, S[k]]));
  settings.toyyib_secret_set = !!S.toyyib_secret;
  settings.has_qr = await hasQr(env);
  return { books, buyers, orders, origin, settings };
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
  const S = await getSettings(env);
  const queue = JSON.parse(S.import_queue || "[]");
  const log = JSON.parse(S.import_log || "[]");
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
    await putSetting(env, "import_queue", JSON.stringify(queue));
    await putSetting(env, "import_log", JSON.stringify(log.slice(-50)));
  }
}

async function adminApi(request, env, path) {
  const method = request.method;
  const origin = new URL(request.url).origin;

  if (path === "/admin/api/state" && method === "GET") return json(await adminState(env, origin));

  // Raw uploads: no CORS-simple form can send a PUT.
  let m = path.match(/^\/admin\/api\/file\/([a-z0-9-]+)\/(pdf|epub|cover)$/);
  if (m && method === "PUT") {
    const size = Number(request.headers.get("Content-Length") || 0);
    if (!size) return json({ error: "Fail kosong." }, 400);
    if (size > 25 * 1024 * 1024) return json({ error: "Fail melebihi 25 MB." }, 400);
    await saveFile(env, m[1], m[2], await request.arrayBuffer(), size);
    return json({ ok: true, size });
  }
  if (path === "/admin/api/qr" && method === "PUT") {
    const size = Number(request.headers.get("Content-Length") || 0);
    if (!size || size > 2 * 1024 * 1024) return json({ error: "Gambar QR mesti bawah 2 MB." }, 400);
    await env.FILES.put("site:qr", await request.arrayBuffer(), { metadata: { size, ct: request.headers.get("Content-Type") || "image/png" } });
    return json({ ok: true });
  }

  if (method !== "POST" || !(request.headers.get("Content-Type") || "").includes("application/json")) {
    return json({ error: "Tidak dibenarkan." }, 400);
  }
  const body = await request.json();

  m = path.match(/^\/admin\/api\/import\/([a-z0-9-]+)\/(pdf|epub|cover)$/);
  if (m) return json({ ok: true, size: await importFromUrl(env, m[1], m[2], body.url) });

  if (path === "/admin/api/buyer") {
    const email = normEmail(body.email);
    if (!validEmail(email)) return json({ error: "Email tidak sah." }, 400);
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
    await env.DB.prepare("UPDATE buyers SET code = ? WHERE email = ?").bind(newCode(), normEmail(body.email)).run();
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
  if (path === "/admin/api/order/approve") {
    const order = await grantOrder(env, String(body.id || ""));
    if (!order) return json({ error: "Pesanan tiada." }, 404);
    delete order.token;
    return json({ ok: true, order });
  }
  if (path === "/admin/api/order/reject") {
    await env.DB.prepare("UPDATE orders SET status = 'rejected', note = ? WHERE id = ? AND status = 'pending'")
      .bind(String(body.note || "").slice(0, 200), String(body.id || "")).run();
    return json({ ok: true });
  }
  if (path === "/admin/api/order/check") {
    const S = await getSettings(env);
    const found = await env.DB.prepare("SELECT * FROM orders WHERE id = ?").bind(String(body.id || "")).first();
    const order = await verifyToyyib(env, S, found);
    if (order) delete order.token;
    return json({ ok: true, order });
  }
  if (path === "/admin/api/book") {
    const id = String(body.id || "").trim().toLowerCase();
    if (!/^[a-z0-9-]{2,40}$/.test(id)) return json({ error: "ID buku: huruf kecil, nombor dan - sahaja." }, 400);
    if (!String(body.title || "").trim()) return json({ error: "Tajuk diperlukan." }, 400);
    const price = Math.round(parseFloat(String(body.price || "0").replace(/[^0-9.]/g, "")) * 100) || 0;
    const shopee = String(body.shopee_url || "").trim();
    if (shopee && !/^https:\/\//.test(shopee)) return json({ error: "Link Shopee mesti bermula dengan https://" }, 400);
    const bundle = String(body.bundle || "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean).join(",");
    await env.DB.prepare(
      `INSERT INTO books (id, title, subtitle, sort, price_cents, description, shopee_url, visible, bundle) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET title = excluded.title, subtitle = excluded.subtitle, sort = excluded.sort, price_cents = excluded.price_cents,
       description = excluded.description, shopee_url = excluded.shopee_url, visible = excluded.visible, bundle = excluded.bundle`,
    ).bind(id, String(body.title).trim(), String(body.subtitle || "").trim(), Number(body.sort) || 0, price,
      String(body.description || "").trim(), shopee, body.visible ? 1 : 0, bundle).run();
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
    const allowed = [...PUBLIC_SETTING_KEYS, "toyyib_secret"];
    for (const [k, v] of Object.entries(body)) {
      if (!allowed.includes(k)) continue;
      if (k === "toyyib_secret" && !String(v).trim()) continue; // blank keeps the saved key
      await putSetting(env, k, typeof v === "boolean" ? (v ? "1" : "0") : String(v).trim());
    }
    return json({ ok: true });
  }
  return json({ error: "Tiada." }, 404);
}

function adminPage(S) {
  return page(S, "Admin", `${topBar(S, `<a href="/" target="_blank">Lihat kedai</a><a href="/admin/logout">Log keluar admin</a>`)}<main>
<h1>Admin</h1><p class="lead">Pesanan, pembeli, buku dan tetapan kedai.</p>
<div id="flash"></div>
<h2 style="margin-top:0">Pesanan <span id="ocount" class="hint"></span></h2>
<div class="card" style="padding:8px 12px;overflow-x:auto"><table><thead><tr><th>Pesanan</th><th>Pembeli</th><th>Buku</th><th>Bayaran</th><th>Status</th><th></th></tr></thead><tbody id="orders"></tbody></table></div>
<div class="grid2" style="margin-top:24px">
 <div class="card"><h2 style="margin-top:0">Bagi akses manual</h2>
  <p class="hint" style="margin-top:0">Untuk pembeli dari Shopee atau tempat lain.</p>
  <label for="em">Email pembeli</label><input id="em" type="email" placeholder="nama@gmail.com" autocomplete="off">
  <label for="note">Nota (contoh: nama Shopee, no. order)</label><input id="note" type="text" autocomplete="off">
  <label>Buku</label><div id="bookChecks" class="checks"></div>
  <div class="row" style="margin-top:14px"><button class="btn gold" id="saveBuyer">Simpan akses</button><button class="btn line" id="clearForm">Kosongkan</button></div>
 </div>
 <div class="card"><h2 style="margin-top:0">Mesej untuk pembeli</h2>
  <p class="hint" style="margin-top:0">Pilih pembeli atau simpan akses dulu, kemudian salin mesej ini ke Shopee Chat atau WhatsApp.</p>
  <textarea id="msgOut" rows="9" readonly></textarea>
  <div class="row" style="margin-top:10px"><button class="btn line" id="copyMsg">Salin mesej</button><a class="btn line" id="waMsg" target="_blank" rel="noopener" style="display:none">Hantar di WhatsApp</a></div>
 </div>
</div>
<h2>Senarai pembeli <span id="count" class="hint"></span></h2>
<input id="filter" type="text" placeholder="Cari email atau nota...">
<div class="card" style="margin-top:10px;padding:8px 12px;overflow-x:auto"><table><thead><tr><th>Email</th><th>Kod</th><th>Buku</th><th class="hide-sm">Nota</th><th></th></tr></thead><tbody id="buyers"></tbody></table></div>
<h2>Buku</h2>
<div class="card" style="padding:8px 12px;overflow-x:auto"><table><thead><tr><th>Buku</th><th>Harga</th><th>PDF</th><th>EPUB</th><th>Kulit</th><th>Muat naik / ubah</th></tr></thead><tbody id="books"></tbody></table></div>
<details class="card" style="margin-top:14px" id="bookForm"><summary style="cursor:pointer;font-weight:600">Tambah atau ubah buku</summary>
 <div class="grid2"><div>
 <label for="bid">ID buku (untuk link, contoh: ringkasan-atomic-habits)</label><input id="bid" type="text">
 <label for="btitle">Tajuk</label><input id="btitle" type="text">
 <label for="bsub">Subtajuk</label><input id="bsub" type="text">
 <label for="bprice">Harga (RM)</label><input id="bprice" type="text" placeholder="4.99">
 <label for="bsort">Susunan (kecil dulu)</label><input id="bsort" type="number" value="10">
 </div><div>
 <label for="bdesc">Penerangan (baris bermula "- " jadi senarai)</label><textarea id="bdesc" rows="8"></textarea>
 <label for="bshopee">Link Shopee (pilihan)</label><input id="bshopee" type="url" placeholder="https://shopee.com.my/...">
 <label for="bbundle">Pakej: ID buku yang termasuk, dipisah koma (kosongkan jika bukan pakej)</label><input id="bbundle" type="text">
 <label class="row" style="font-weight:500"><input type="checkbox" id="bvisible" checked> Papar dalam kedai</label>
 </div></div>
 <button class="btn" id="saveBook" style="margin-top:14px">Simpan buku</button></details>
<h2>Tetapan kedai dan bayaran</h2>
<div class="card">
 <div class="grid2"><div><label for="sname">Nama kedai</label><input id="sname" type="text"></div><div><label for="stag">Ayat ringkas di bawah nama</label><input id="stag" type="text"></div></div>
 <h3>A. Bayar manual (DuitNow QR / pindahan bank)</h3>
 <label class="row" style="font-weight:500"><input type="checkbox" id="spman"> Hidupkan butang bayar manual</label>
 <label for="sminfo">Maklumat bayaran (contoh: nama bank, no. akaun, nama pemilik)</label><textarea id="sminfo" rows="3"></textarea>
 <label>QR DuitNow</label><div class="row"><img id="qrprev" style="max-width:120px;border-radius:8px;display:none"><label class="btn line small">Muat naik QR<input type="file" accept="image/*" hidden id="qrfile"></label></div>
 <h3>B. FPX melalui ToyyibPay (automatik)</h3>
 <label class="row" style="font-weight:500"><input type="checkbox" id="sptoy"> Hidupkan butang FPX</label>
 <div class="grid2"><div><label for="stsec">User Secret Key</label><input id="stsec" type="password" autocomplete="off"></div>
 <div><label for="stcat">Category Code</label><input id="stcat" type="text" autocomplete="off"></div></div>
 <label class="row" style="font-weight:500"><input type="checkbox" id="stsand"> Mod ujian (dev.toyyibpay.com, tiada wang sebenar)</label>
 <h3>C. Shopee</h3>
 <label class="row" style="font-weight:500"><input type="checkbox" id="spshop"> Tunjuk butang "Beli di Shopee" (untuk buku yang ada link Shopee)</label>
 <h3>Log masuk pembeli</h3>
 <label class="row" style="font-weight:500"><input type="checkbox" id="reqCode"> Pembeli perlu masukkan kod akses selain email</label>
 <button class="btn gold" id="saveSettings" style="margin-top:16px">Simpan tetapan</button>
</div>
<script>
let S = null;
const $ = (id) => document.getElementById(id);
const escH = (s) => String(s ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[c]);
const rm = (c) => "RM" + (Number(c || 0) / 100).toFixed(2);
function flash(t, ok = true){ $("flash").innerHTML = '<div class="msg ' + (ok ? "ok" : "err") + '">' + escH(t) + "</div>"; window.scrollTo({ top: 0, behavior: "smooth" }); setTimeout(() => $("flash").innerHTML = "", 7000); }
async function api(path, body){ const r = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}) });
  const d = await r.json().catch(() => ({})); if (!r.ok || d.error) throw new Error(d.error || ("HTTP " + r.status)); return d; }
async function load(){ const r = await fetch("/admin/api/state"); if (r.status === 401) return location.reload(); S = await r.json(); render(); }
function bookTitle(id){ return (S.books.find(b => b.id === id) || {}).title || id; }
function waLink(phone, text){ let p = String(phone || "").replace(/[^0-9]/g, ""); if (!p) return ""; if (p[0] === "0") p = "6" + p; return "https://wa.me/" + p + "?text=" + encodeURIComponent(text); }
function message(b){ const lines = ["Terima kasih kerana membeli e-book kami!", "", "Baca atau muat turun di:", S.origin + "/masuk", "", "Email: " + b.email];
  if (S.settings.require_code === "1") lines.push("Kod akses: " + b.code);
  lines.push("", "Buku anda: " + (b.books.map(bookTitle).join(", ") || "-"), "", "Untuk kegunaan sendiri sahaja ya. Selamat membaca!"); return lines.join("\\n"); }
function showMsg(b, phone){ $("msgOut").value = b ? message(b) : ""; const w = b ? waLink(phone, message(b)) : "";
  $("waMsg").style.display = w ? "" : "none"; if (w) $("waMsg").href = w; }
function pick(email, phone){ const b = S.buyers.find(x => x.email === email); $("em").value = email; $("note").value = b ? b.note || "" : "";
  document.querySelectorAll("#bookChecks input").forEach(c => c.checked = !!(b && b.books.includes(c.value)));
  showMsg(b, phone); }
const ST = { pending: "Menunggu", paid: "Dibayar", rejected: "Ditolak" };
function render(){
  const st = S.settings;
  $("sname").value = st.site_name; $("stag").value = st.site_tagline; $("spman").checked = st.pay_manual === "1"; $("sminfo").value = st.manual_info;
  $("sptoy").checked = st.pay_toyyib === "1"; $("stcat").value = st.toyyib_category; $("stsand").checked = st.toyyib_sandbox === "1";
  $("stsec").placeholder = st.toyyib_secret_set ? "(sudah disimpan, kosongkan untuk kekal)" : "dari dashboard ToyyibPay";
  $("spshop").checked = st.pay_shopee === "1"; $("reqCode").checked = st.require_code === "1";
  if (st.has_qr) { $("qrprev").src = "/site/qr?v=" + Date.now(); $("qrprev").style.display = ""; }
  const pending = S.orders.filter(o => o.status === "pending").length;
  $("ocount").textContent = pending ? "(" + pending + " menunggu)" : "";
  $("orders").innerHTML = S.orders.map(o => "<tr><td><b>" + escH(o.id) + '</b><div class="hint" style="margin:0">' + escH(o.created_at) + "</div></td><td>" + escH(o.email) +
    (o.name ? '<div class="hint" style="margin:0">' + escH(o.name) + "</div>" : "") + (o.phone ? '<div class="hint" style="margin:0">' + escH(o.phone) + "</div>" : "") +
    "</td><td>" + escH(bookTitle(o.book_id)) + "</td><td>" + rm(o.amount_cents) + '<div class="hint" style="margin:0">' + (o.method === "manual" ? "Manual" : "FPX") + "</div></td>" +
    '<td><span class="chip st-' + escH(o.status) + '">' + (ST[o.status] || escH(o.status)) + "</span>" + (o.note ? '<div class="hint" style="margin:0">' + escH(o.note) + "</div>" : "") + '</td><td style="white-space:nowrap">' +
    (o.has_receipt ? '<a class="btn line small" href="/admin/resit/' + escH(o.id) + '" target="_blank">Resit</a> ' : "") +
    (o.status === "pending" && o.method === "toyyibpay" ? '<button class="btn line small" data-check="' + escH(o.id) + '">Semak FPX</button> ' : "") +
    (o.status === "pending" ? '<button class="btn gold small" data-approve="' + escH(o.id) + '">Lulus</button> <button class="btn danger small" data-reject="' + escH(o.id) + '">Tolak</button>' : "") +
    (o.status === "paid" ? '<button class="btn line small" data-pick="' + escH(o.email) + '" data-phone="' + escH(o.phone) + '">Mesej</button>' : "") +
    "</td></tr>").join("") || '<tr><td colspan="6" class="hint">Belum ada pesanan.</td></tr>';
  $("bookChecks").innerHTML = S.books.filter(b => !b.bundle).map(b => '<label><input type="checkbox" value="' + escH(b.id) + '"> ' + escH(b.title) + "</label>").join("") || '<span class="hint">Tiada buku lagi.</span>';
  const q = $("filter").value.trim().toLowerCase();
  const list = S.buyers.filter(b => !q || b.email.includes(q) || (b.note || "").toLowerCase().includes(q));
  $("count").textContent = "(" + S.buyers.length + ")";
  $("buyers").innerHTML = list.map(b => "<tr><td>" + escH(b.email) + '</td><td class="code">' + escH(b.code) + "</td><td>" +
    (b.books.map(id => '<span class="chip">' + escH(bookTitle(id)) + "</span>").join("") || '<span class="hint">-</span>') +
    '</td><td class="hide-sm">' + escH(b.note || "") + '</td><td style="white-space:nowrap"><button class="btn line small" data-pick="' + escH(b.email) +
    '">Pilih</button> <button class="btn line small" data-reset="' + escH(b.email) + '">Kod baru</button> <button class="btn danger small" data-del="' + escH(b.email) + '">Padam</button></td></tr>').join("") ||
    '<tr><td colspan="5" class="hint">Belum ada pembeli.</td></tr>';
  const tick = (v) => v ? '<span class="ok">&#10003;</span>' : '<span class="bad">&#10007;</span>';
  $("books").innerHTML = S.books.map(b => "<tr><td><b>" + escH(b.title) + '</b><div class="hint" style="margin:0">' + escH(b.id) + (b.bundle ? " &middot; pakej" : "") + (b.visible ? "" : " &middot; tersembunyi") + "</div></td><td>" + rm(b.price_cents) + "</td>" +
    (b.bundle ? '<td colspan="2" class="hint">ikut buku dalam pakej</td>' : "<td>" + tick(b.has_pdf) + "</td><td>" + tick(b.has_epub) + "</td>") + "<td>" + tick(b.has_cover) + '</td><td><div class="row">' +
    (b.bundle ? "" : '<label class="btn line small">PDF<input type="file" accept="application/pdf" hidden data-up="' + escH(b.id) + '" data-type="pdf"></label>' +
    '<label class="btn line small">EPUB<input type="file" accept=".epub,application/epub+zip" hidden data-up="' + escH(b.id) + '" data-type="epub"></label>') +
    '<label class="btn line small">Kulit (JPG)<input type="file" accept="image/jpeg" hidden data-up="' + escH(b.id) + '" data-type="cover"></label>' +
    '<button class="btn line small" data-editbook="' + escH(b.id) + '">Ubah</button> <button class="btn danger small" data-delbook="' + escH(b.id) + '">Padam</button></div></td></tr>').join("");
}
$("filter").oninput = render;
$("em").addEventListener("change", () => { const e = $("em").value.trim().toLowerCase(); if (S.buyers.some(b => b.email === e)) pick(e); });
$("clearForm").onclick = () => { $("em").value = ""; $("note").value = ""; showMsg(null); document.querySelectorAll("#bookChecks input").forEach(c => c.checked = false); };
$("saveBuyer").onclick = async () => {
  try { const books = [...document.querySelectorAll("#bookChecks input:checked")].map(c => c.value);
    const d = await api("/admin/api/buyer", { email: $("em").value, note: $("note").value, books });
    await load(); pick(d.buyer.email); flash("Akses disimpan untuk " + d.buyer.email + ". Salin mesej dan hantar kepada pembeli.");
  } catch (e) { flash(e.message, false); } };
$("copyMsg").onclick = async () => { try { await navigator.clipboard.writeText($("msgOut").value); flash("Mesej disalin."); } catch { $("msgOut").select(); } };
$("saveBook").onclick = async () => { try { await api("/admin/api/book", { id: $("bid").value, title: $("btitle").value, subtitle: $("bsub").value, price: $("bprice").value, sort: $("bsort").value,
  description: $("bdesc").value, shopee_url: $("bshopee").value, bundle: $("bbundle").value, visible: $("bvisible").checked }); await load(); flash("Buku disimpan."); } catch (e) { flash(e.message, false); } };
$("saveSettings").onclick = async () => { try { await api("/admin/api/settings", { site_name: $("sname").value, site_tagline: $("stag").value, pay_manual: $("spman").checked, manual_info: $("sminfo").value,
  pay_toyyib: $("sptoy").checked, toyyib_secret: $("stsec").value, toyyib_category: $("stcat").value, toyyib_sandbox: $("stsand").checked, pay_shopee: $("spshop").checked, require_code: $("reqCode").checked });
  $("stsec").value = ""; await load(); flash("Tetapan disimpan."); } catch (e) { flash(e.message, false); } };
$("qrfile").onchange = async (ev) => { const f = ev.target.files[0]; if (!f) return; try { const r = await fetch("/admin/api/qr", { method: "PUT", headers: { "Content-Type": f.type }, body: f });
  const d = await r.json(); if (!r.ok) throw new Error(d.error || "Gagal"); await load(); flash("QR disimpan."); } catch (e) { flash(e.message, false); } ev.target.value = ""; };
document.addEventListener("click", async (ev) => {
  const t = ev.target.closest("button"); if (!t) return;
  try {
    if (t.dataset.pick) { pick(t.dataset.pick, t.dataset.phone); $("em").scrollIntoView({ behavior: "smooth" }); }
    if (t.dataset.approve && confirm("Luluskan pesanan " + t.dataset.approve + "? Pembeli terus dapat akses.")) { const d = await api("/admin/api/order/approve", { id: t.dataset.approve }); await load(); pick(d.order.email, d.order.phone); flash("Pesanan diluluskan. Pembeli boleh lihat kod di halaman pesanan dia, atau hantar mesej di bawah."); }
    if (t.dataset.reject) { const note = prompt("Sebab ditolak (pembeli akan nampak):", "Pembayaran tidak dijumpai."); if (note === null) return; await api("/admin/api/order/reject", { id: t.dataset.reject, note }); await load(); flash("Pesanan ditolak."); }
    if (t.dataset.check) { const d = await api("/admin/api/order/check", { id: t.dataset.check }); await load(); flash(d.order && d.order.status === "paid" ? "Bayaran disahkan." : "Belum dibayar di ToyyibPay.", d.order && d.order.status === "paid"); }
    if (t.dataset.reset && confirm("Buat kod baru untuk " + t.dataset.reset + "? Kod lama tidak boleh dipakai lagi.")) { await api("/admin/api/buyer/reset", { email: t.dataset.reset }); await load(); pick(t.dataset.reset); flash("Kod baru dibuat."); }
    if (t.dataset.del && confirm("Padam pembeli " + t.dataset.del + " dan semua aksesnya?")) { await api("/admin/api/buyer/delete", { email: t.dataset.del }); await load(); flash("Pembeli dipadam."); }
    if (t.dataset.editbook) { const b = S.books.find(x => x.id === t.dataset.editbook); $("bid").value = b.id; $("btitle").value = b.title; $("bsub").value = b.subtitle || ""; $("bprice").value = (b.price_cents / 100).toFixed(2);
      $("bsort").value = b.sort; $("bdesc").value = b.description || ""; $("bshopee").value = b.shopee_url || ""; $("bbundle").value = b.bundle || ""; $("bvisible").checked = !!b.visible; $("bookForm").open = true; $("bookForm").scrollIntoView({ behavior: "smooth" }); }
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
</script></main>`);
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
    let S = DEFAULTS;
    try {
      S = await getSettings(env);
      S.has_qr = S.pay_manual === "1" ? await hasQr(env) : false;
      let m;

      // ---- public store ----
      if (path === "/" && method === "GET") return catalogPage(request, env, S);
      if ((m = path.match(/^\/e\/([a-z0-9-]+)$/))) {
        const book = await env.DB.prepare("SELECT * FROM books WHERE id = ?").bind(m[1]).first();
        if (!book || !book.visible) return page(S, "Tiada", `${topBar(S)}<main><div class="card empty">E-book tidak dijumpai. <a href="/">Ke kedai</a></div></main>`, { status: 404 });
        return bookPage(request, env, S, book);
      }
      if ((m = path.match(/^\/cover\/([a-z0-9-]+)$/))) {
        const book = await env.DB.prepare("SELECT * FROM books WHERE id = ?").bind(m[1]).first();
        return book ? serveFile(env, book, "cover", false) : new Response("Tiada", { status: 404 });
      }
      if (path === "/site/qr") {
        const { value, metadata } = await env.FILES.getWithMetadata("site:qr", { type: "stream" });
        if (!value) return new Response("Tiada", { status: 404 });
        return new Response(value, { headers: { "Content-Type": metadata?.ct || "image/png", "Cache-Control": "public, max-age=300" } });
      }

      // ---- checkout ----
      if ((m = path.match(/^\/beli\/([a-z0-9-]+)\/(manual|fpx)$/))) {
        const book = await buyableBook(env, S, m[1], m[2] === "fpx" ? "toyyib" : "manual");
        if (!book) return redirect(`/e/${m[1]}`);
        if (m[2] === "manual") return manualPage(S, book);
        if (method === "GET") return fpxPage(S, book);
        const f = Object.fromEntries(await request.formData());
        f.email = normEmail(f.email);
        if (!validEmail(f.email)) return fpxPage(S, book, "Email tidak sah.", f);
        if (!String(f.name || "").trim()) return fpxPage(S, book, "Sila isi nama.", f);
        if (normPhone(f.phone).length < 9) return fpxPage(S, book, "Sila isi no. telefon yang betul.", f);
        const order = await createOrder(env, book, "toyyibpay", f);
        try {
          const code = await createToyyibBill(env, S, order, book, url.origin);
          await env.DB.prepare("UPDATE orders SET bill_code = ? WHERE id = ?").bind(code, order.id).run();
          return redirect(`${toyyibBase(env, S)}/${code}`);
        } catch (e) {
          await env.DB.prepare("UPDATE orders SET status = 'rejected', note = ? WHERE id = ?").bind(String(e.message).slice(0, 200), order.id).run();
          return fpxPage(S, book, "Bayaran FPX tidak dapat dimulakan sekarang. Cuba lagi atau pilih cara bayar lain.", f);
        }
      }
      if (path === "/api/order" && method === "POST") {
        const f = await request.json().catch(() => ({}));
        if (f.method !== "manual") return json({ error: "Cara bayar tidak sah." }, 400);
        const book = await buyableBook(env, S, String(f.book || ""), "manual");
        if (!book) return json({ error: "E-book ini tidak boleh dibeli dengan cara ini." }, 400);
        if (!validEmail(normEmail(f.email))) return json({ error: "Email tidak sah." }, 400);
        const recent = await env.DB.prepare("SELECT count(*) AS n FROM orders WHERE email = ? AND status = 'pending'").bind(normEmail(f.email)).first();
        if (recent.n >= 5) return json({ error: "Terlalu banyak pesanan menunggu untuk email ini." }, 429);
        const order = await createOrder(env, book, "manual", f);
        return json({ id: order.id, token: order.token });
      }
      if ((m = path.match(/^\/api\/order\/([A-Z0-9]+)\/receipt$/)) && method === "PUT") {
        const order = await env.DB.prepare("SELECT * FROM orders WHERE id = ?").bind(m[1]).first();
        if (!order || !sameString(order.token, url.searchParams.get("t") || "")) return json({ error: "Pesanan tiada." }, 404);
        if (order.method !== "manual" || order.status !== "pending") return json({ error: "Pesanan ini tidak perlukan resit." }, 400);
        const ct = request.headers.get("Content-Type") || "";
        if (!/^image\/|^application\/pdf/.test(ct)) return json({ error: "Resit mesti gambar atau PDF." }, 400);
        const size = Number(request.headers.get("Content-Length") || 0);
        if (!size || size > MAX_RECEIPT) return json({ error: "Fail resit mesti bawah 4 MB." }, 400);
        await env.FILES.put(`receipt:${order.id}`, await request.arrayBuffer(), { metadata: { ct, size } });
        await env.DB.prepare("UPDATE orders SET has_receipt = 1 WHERE id = ?").bind(order.id).run();
        return json({ ok: true });
      }
      if (path === "/api/toyyibpay/callback" && method === "POST") {
        const f = Object.fromEntries(await request.formData().catch(() => new FormData()));
        const order = await env.DB.prepare("SELECT * FROM orders WHERE id = ? AND bill_code = ?").bind(String(f.order_id || ""), String(f.billcode || "")).first();
        if (order) await verifyToyyib(env, S, order);
        return new Response("OK");
      }
      if ((m = path.match(/^\/order\/([A-Z0-9]+)$/))) {
        let order = await env.DB.prepare("SELECT * FROM orders WHERE id = ?").bind(m[1]).first();
        if (!order || !sameString(order.token, url.searchParams.get("t") || "")) {
          return page(S, "Tiada", `${topBar(S)}<main><div class="card empty">Pesanan tidak dijumpai.</div></main>`, { status: 404 });
        }
        order = await verifyToyyib(env, S, order);
        return orderPage(request, env, S, order);
      }

      // ---- buyer area ----
      if ((path === "/masuk" || path === "/login") && method === "GET") {
        if (await buyerSession(request, env)) return redirect("/buku");
        return loginPage(S, "", "", S.require_code === "1");
      }
      if (path === "/login" && method === "POST") return handleLogin(request, env, S);
      if (path === "/logout") return redirect("/", { "Set-Cookie": setCookie("u", "", 0) });
      if (path === "/buku" || path.startsWith("/baca/") || path.startsWith("/fail/")) {
        const buyer = await buyerSession(request, env);
        if (!buyer) return path.startsWith("/fail/") ? new Response("Sila log masuk.", { status: 401 }) : redirect("/masuk");
        if (path === "/buku") return shelfPage(env, S, buyer);
        m = path.match(/^\/(baca|fail)\/([a-z0-9-]+)(?:\/(pdf|epub))?$/);
        if (!m) return new Response("Tiada", { status: 404 });
        const book = await env.DB.prepare("SELECT * FROM books WHERE id = ?").bind(m[2]).first();
        if (!book || !(await hasAccess(env, buyer.email, book.id))) {
          return page(S, "Tiada akses", `${topBar(S, `<a href="/buku">Buku saya</a>`)}<main><div class="card empty">Anda tiada akses ke buku ini.</div></main>`, { status: 403 });
        }
        if (m[1] === "baca") return readerPage(book);
        if (!m[3]) return new Response("Tiada", { status: 404 });
        return serveFile(env, book, m[3], url.searchParams.has("dl"));
      }

      // ---- admin ----
      if (path === "/admin/login" && method === "POST") {
        const pw = String((await request.formData()).get("password") || "");
        if (!env.ADMIN_PASSWORD || !sameString(pw, env.ADMIN_PASSWORD)) return adminLogin(S, "Kata laluan salah.");
        const token = await signToken(env, { admin: true, x: Date.now() + 7 * 864e5 });
        return redirect("/admin", { "Set-Cookie": setCookie("a", token, 7 * 86400) });
      }
      if (path === "/admin/logout") return redirect("/admin", { "Set-Cookie": setCookie("a", "", 0) });
      if (path === "/admin" || path.startsWith("/admin/")) {
        if (!(await isAdmin(request, env))) return path.startsWith("/admin/api/") ? json({ error: "Sila log masuk." }, 401) : adminLogin(S);
        if (path === "/admin") return adminPage(S);
        if ((m = path.match(/^\/admin\/resit\/([A-Z0-9]+)$/))) {
          const { value, metadata } = await env.FILES.getWithMetadata(`receipt:${m[1]}`, { type: "stream" });
          if (!value) return new Response("Tiada resit.", { status: 404 });
          return new Response(value, { headers: { "Content-Type": metadata?.ct || "application/octet-stream", "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" } });
        }
        return adminApi(request, env, path);
      }
      return page(S, "Tiada", `${topBar(S)}<main><div class="card empty">Halaman tidak dijumpai. <a href="/">Ke kedai</a></div></main>`, { status: 404 });
    } catch (err) {
      console.error(err);
      if (path.startsWith("/admin/api/") || path.startsWith("/api/")) return json({ error: String(err.message || err) }, 500);
      return page(S, "Ralat", `${topBar(S)}<main><div class="card empty">Ada masalah. Cuba lagi sebentar.</div></main>`, { status: 500 });
    }
  },
};
