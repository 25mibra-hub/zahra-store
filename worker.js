// ZAHRA store worker: serves the static site + records orders + CSV download.
// Orders are stored in the ORDERS KV namespace (private to the store owner's Cloudflare account).
// CSV download is protected by a secret key in the URL (set as ORDER_KEY var/secret).

// --- security: response headers, https redirect, admin-path hiding, rate limit ---
const SEC_HEADERS = {
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data: https:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; script-src 'self' 'unsafe-inline' https://connect.facebook.net https://challenges.cloudflare.com; connect-src 'self' https://www.facebook.com https://connect.facebook.net https://challenges.cloudflare.com; frame-src https://challenges.cloudflare.com; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self' https://wa.me"
};
function secure(res) {
  const r = new Response(res.body, res);
  for (const k in SEC_HEADERS) r.headers.set(k, SEC_HEADERS[k]);
  return r;
}

// Files that are part of the repo, not of the shop.
const HIDDEN_PATHS = new Set(['/worker.js', '/wrangler.toml', '/README.md', '/.assetsignore', '/.gitignore', '/package.json', '/package-lock.json', '/.git/HEAD', '/.git/config', '/.wrangler']);

const ROBOTS_TXT = 'User-agent: *\nAllow: /\nDisallow: /stock/\nDisallow: /api/\nDisallow: /admin\n\nSitemap: https://zahra-store.t9qk1b.workers.dev/sitemap.xml\n';

// Best-effort per-IP limit for order submissions (per isolate, no storage cost).
const RL_WINDOW_MS = 10 * 60 * 1000, RL_MAX = 15, RL = new Map();
function rateLimited(ip) {
  const now = Date.now();
  let hits = RL.get(ip);
  if (!hits) { hits = []; RL.set(ip, hits); }
  while (hits.length && now - hits[0] > RL_WINDOW_MS) hits.shift();
  if (hits.length >= RL_MAX) return true;
  hits.push(now);
  if (RL.size > 20000) for (const [k, v] of RL) { if (!v.length || now - v[v.length - 1] > RL_WINDOW_MS) RL.delete(k); }
  return false;
}

// Same idea for the analytics counter, but with its own bucket: it must never be able to
// burn the KV write quota that customer orders depend on.
const STATS_WRITE_CAP = 400;
const RL_E_WINDOW_MS = 10 * 60 * 1000, RL_E_MAX = 120, RL_E = new Map();
function rateLimitedEvents(ip) {
  const now = Date.now();
  let hits = RL_E.get(ip);
  if (!hits) { hits = []; RL_E.set(ip, hits); }
  while (hits.length && now - hits[0] > RL_E_WINDOW_MS) hits.shift();
  if (hits.length >= RL_E_MAX) return true;
  hits.push(now);
  if (RL_E.size > 20000) for (const [k, v] of RL_E) { if (!v.length || now - v[v.length - 1] > RL_E_WINDOW_MS) RL_E.delete(k); }
  return false;
}

async function turnstileOk(token, ip, env) {
  if (!env.TURNSTILE_SECRET) return true; // not configured: never break the shop
  if (!token) return false;
  try {
    const body = new URLSearchParams();
    body.set('secret', env.TURNSTILE_SECRET);
    body.set('response', String(token).slice(0, 2048));
    if (ip && ip !== 'unknown') body.set('remoteip', ip);
    const r = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body });
    const j = await r.json();
    return j && j.success === true;
  } catch (e) { return false; }
}

function foreignRequest(request) {
  const origin = request.headers.get('origin');
  if (origin) {
    try { if (new URL(origin).host !== 'zahra-store.t9qk1b.workers.dev') return true; } catch { return true; }
  }
  const site = request.headers.get('sec-fetch-site');
  if (site && site !== 'same-origin' && site !== 'none') return true;
  return false;
}

function csvCell(v) {
  let s = String(v == null ? '' : v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function cleanItems(items) {
  if (!Array.isArray(items)) return [];
  return items.slice(0, 60).map(it => ({
    name: String((it && it.name) || '').slice(0, 160),
    qty: Math.max(1, Math.min(999, Math.floor(Number(it && it.qty)) || 1)),
    price: Number(it && it.price) || 0
  })).filter(it => it.name);
}

// Items for the CSV, one line per cart line joined with " | ".
// Telegram orders store ready-made text lines; store orders store {name, qty, price}.
function itemsText(items) {
  if (items == null || items === '') return '';
  if (typeof items === 'string') return items.replace(/^\s*[•·\-]\s*/, '');
  if (!Array.isArray(items)) return '';
  return items.map(it => {
    if (typeof it === 'string') return it.replace(/^\s*[•·\-]\s*/, '');
    if (!it || typeof it !== 'object') return '';
    const name = it.name || '';
    const qty = Number(it.qty) || 1, price = Number(it.price) || 0;
    return name ? name + ' × ' + qty + (price ? ' = ' + (price * qty) + ' جنيه' : '') : '';
  }).filter(Boolean).join(' | ');
}

// 20% individual-product promo window (Cairo): Dec 5 00:00 to Dec 7 23:59, 2026.
function inPromoWindow() { const t = Date.now(); return t >= Date.parse('2026-12-05T00:00:00+02:00') && t <= Date.parse('2026-12-07T23:59:59+02:00'); }
function promoPct(o) { return Number(o.discount_pct) === 20 && Number(o.discount) > 0 ? 20 : 0; }

async function recordOrder(request, env, ip) {
  let o;
  try { o = await request.json(); } catch { return new Response('bad json', { status: 400 }); }
  if (!(await turnstileOk(o.turnstile_token, ip, env))) return new Response('captcha required', { status: 403 });
  const clip = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
  const name = clip(o.name, 80);
  const phone = clip(o.phone, 20);
  if (!name || !phone) return new Response('name and phone required', { status: 400 });
  const rec = {
    name, phone,
    phone2: clip(o.phone2, 20),
    city: clip(o.city, 60), address: clip(o.address, 300), notes: clip(o.notes, 500),
    ts: o.ts || new Date().toISOString(),
    ref: '',
    items: cleanItems(o.items),
    total: Number(o.total) || 0,
    source: 'store',
    subtotal: Number(o.subtotal) || 0,
    discount_pct: promoPct(o),
    discount: promoPct(o) ? Math.max(0, Number(o.discount) || 0) : 0,
    discount_ok: promoPct(o) ? inPromoWindow() : null
  };
  const id = Date.now() + '-' + Math.random().toString(36).slice(2, 8);
  rec.ref = id.split('-').pop().toUpperCase();
  await env.ORDERS.put(id, JSON.stringify(rec));
  return Response.json({ ok: true });
}

const STATUS_LABELS = { new: 'جديد', confirmed: 'تم التواصل', shipped: 'تم الشحن', cancelled: 'ملغي' };

async function downloadCsv(url, env) {
  if (!env.ORDER_KEY || url.searchParams.get('key') !== env.ORDER_KEY) {
    return new Response('not found', { status: 404 });
  }
  const rows = [['التاريخ', 'الاسم', 'الموبايل', 'موبايل إضافي', 'المحافظة/المدينة', 'العنوان', 'ملاحظات', 'رقم الطلب', 'المنتجات', 'الإجمالي', 'المصدر', 'نسبة الخصم', 'قيمة الخصم', 'الحالة']];
  const recs = [];
  let cursor;
  do {
    const list = await env.ORDERS.list(cursor ? { cursor } : {});
    for (const k of list.keys) {
      if (/^[cm]:/.test(k.name)) continue;
      const v = await env.ORDERS.get(k.name, 'json');
      if (v) { v._key = k.name; recs.push(v); }
    }
    cursor = list.list_complete ? null : list.cursor;
  } while (cursor);
  recs.sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
  for (const r of recs) {
    if (r.deleted_at) continue;
    rows.push([r.ts, r.name, r.phone, r.phone2 || '', r.city, r.address, r.notes, String(r.ref || String(r._key || '').split('-').pop()).toUpperCase(), itemsText(r.items), r.total != null && r.total !== '' && r.total !== 0 ? r.total : '', r.source || 'store', r.discount_pct ? r.discount_pct + '%' : '', r.discount_pct && r.discount ? r.discount : '', STATUS_LABELS[r.status] || STATUS_LABELS.new]);
  }
  const csv = '\uFEFF' + rows.map(r => r.map(csvCell).join(',')).join('\n');
  return new Response(csv, {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="zahra-orders.csv"'
    }
  });
}

function cairoDay() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

// Private usage counter. Stores only per-day totals (page opens, product views, add-to-cart taps,
// WhatsApp taps per product id). No IP, no user agent, no cookies, no per-visitor data.
async function recordEvent(request, env) {
  if (!env.STATS) return new Response(null, { status: 204 });
  let b;
  try {
    const txt = await request.text();
    if (txt.length > 4000) return new Response(null, { status: 204 });
    b = JSON.parse(txt);
  } catch { return new Response(null, { status: 204 }); }
  const clean = (o) => {
    const r = {};
    for (const [k, v] of Object.entries(o || {})) {
      const id = Number(k), n = Number(v);
      if (Number.isInteger(id) && id >= 0 && id < 500 && Number.isFinite(n) && n > 0) r[id] = Math.min(Math.floor(n), 20);
    }
    return r;
  };
  const add = { v: clean(b.v), a: clean(b.a), w: clean(b.w), n: b.n ? 1 : 0 };
  if (!Object.keys(add.v).length && !Object.keys(add.a).length && !Object.keys(add.w).length && !add.n) {
    return new Response(null, { status: 204 });
  }
  const key = 'd:' + cairoDay();
  const cur = (await env.STATS.get(key, 'json')) || { n: 0, v: {}, a: {}, w: {} };
  // Hard daily cap on counter writes: the KV free plan allows 1,000 writes a day for the
  // whole account, and customer orders come out of the same pot. Once the counter has spent
  // its share, it goes quiet instead of starving the order writes.
  if ((cur.writes || 0) >= STATS_WRITE_CAP) return new Response(null, { status: 204 });
  cur.writes = (cur.writes || 0) + 1;
  cur.n = (cur.n || 0) + add.n;
  for (const f of ['v', 'a', 'w']) {
    cur[f] = cur[f] || {};
    for (const [id, c] of Object.entries(add[f])) cur[f][id] = (cur[f][id] || 0) + c;
  }
  await env.STATS.put(key, JSON.stringify(cur), { expirationTtl: 60 * 60 * 24 * 400 });
  return new Response(null, { status: 204 });
}

const STATS_HTML = `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>إحصائيات زهرة</title>
<style>body{font-family:system-ui,Tahoma,sans-serif;background:#f6f3ef;color:#222;margin:0;padding:16px;max-width:760px;margin-inline:auto}h1{font-size:1.2rem}h2{font-size:1rem;margin:22px 0 8px}
.cards{display:grid;grid-template-columns:repeat(2,1fr);gap:10px}.c{background:#fff;border-radius:12px;padding:12px}.c b{display:block;font-size:1.5rem;color:#2f7a5a}
table{width:100%;border-collapse:collapse;background:#fff;border-radius:12px;overflow:hidden}td,th{padding:8px 10px;border-bottom:1px solid #eee;text-align:right;font-size:.9rem}th{background:#eef5f1}td.n{text-align:center;width:64px}
.r{display:flex;gap:8px;margin:8px 0}.r button{border:0;background:#fff;border-radius:999px;padding:8px 14px;font-size:.9rem}.r button.on{background:#2f7a5a;color:#fff}.note{color:#777;font-size:.8rem;margin-top:18px}</style></head><body>
<h1>إحصائيات متجر زهرة 🌿</h1><div class="r" id="rng"></div><div id="out">جاري التحميل...</div>
<p class="note">الأرقام تقريبية (بتتحسب من غير أي بيانات شخصية). "فتح الصفحة" = كل مرة حد يفتح المتجر. "مشاهدات" = فتح صفحة المنتج. "أضيف للسلة" بتتحسب كل مرة بتتضغط. "واتساب" = ضغطة زر الطلب على واتساب من صفحة المنتج.</p>
<script>
const DATA=__DATA__;
let days=7;
function el(h){return h}
async function products(){
  const t=await (await fetch('/')).text();
  const m=t.match(/const CATEGORIES = (\\[.*\\]);/);
  const cats=JSON.parse(m[1]);const P=[];
  [false,true].forEach(late=>cats.forEach(c=>c.items.forEach(p=>{if(!!p.late===late)P.push(p.name)})));
  return P;
}
function sum(f,from){const r={};for(const d of DATA){if(d.day<from)continue;for(const[k,v]of Object.entries(d[f]||{}))r[k]=(r[k]||0)+v}return r}
async function draw(){
  const P=await products();
  const from=days>=9999?'0000':new Date(Date.now()-(days-1)*864e5+2*36e5).toISOString().slice(0,10);
  const v=sum('v',from),a=sum('a',from),w=sum('w',from);
  const visits=DATA.filter(d=>d.day>=from).reduce((s,d)=>s+(d.n||0),0);
  const tot=o=>Object.values(o).reduce((s,x)=>s+x,0);
  const ids=[...new Set([...Object.keys(v),...Object.keys(a),...Object.keys(w)])].sort((x,y)=>(v[y]||0)+(a[y]||0)*2-(v[x]||0)-(a[x]||0)*2);
  let h='<div class="cards"><div class="c"><b>'+visits+'</b>فتح الصفحة</div><div class="c"><b>'+tot(v)+'</b>مشاهدات منتجات</div><div class="c"><b>'+tot(a)+'</b>أضيف للسلة</div><div class="c"><b>'+tot(w)+'</b>ضغطات واتساب</div></div>';
  h+='<h2>المنتجات (الأكتر اهتمامًا الأول)</h2><table><tr><th>المنتج</th><th>مشاهدات</th><th>سلة</th><th>واتساب</th></tr>';
  for(const i of ids)h+='<tr><td>'+(P[i]||('منتج '+i)).replace(/</g,'&lt;')+'</td><td class="n">'+(v[i]||0)+'</td><td class="n">'+(a[i]||0)+'</td><td class="n">'+(w[i]||0)+'</td></tr>';
  h+='</table>';if(!ids.length)h+='<p>لسه مفيش بيانات في الفترة دي.</p>';
  h+='<h2>حسب اليوم</h2><table><tr><th>اليوم</th><th>فتح</th><th>مشاهدات</th><th>سلة</th></tr>';
  for(const d of DATA.filter(d=>d.day>=from).sort((x,y)=>y.day.localeCompare(x.day)))h+='<tr><td>'+d.day+'</td><td class="n">'+(d.n||0)+'</td><td class="n">'+tot(d.v||{})+'</td><td class="n">'+tot(d.a||{})+'</td></tr>';
  document.getElementById('out').innerHTML=h+'</table>';
  document.getElementById('rng').innerHTML=[[1,'النهارده'],[7,'٧ أيام'],[30,'٣٠ يوم'],[9999,'الكل']].map(([n,l])=>'<button class="'+(n===days?'on':'')+'" onclick="days='+n+';draw()">'+l+'</button>').join('');
}
draw();
</script></body></html>`;

async function statsPage(url, env) {
  if (!env.ORDER_KEY || url.searchParams.get('key') !== env.ORDER_KEY) {
    return new Response('not found', { status: 404 });
  }
  const data = [];
  if (env.STATS) {
    const list = await env.STATS.list({ prefix: 'd:' });
    for (const k of list.keys) {
      const v = await env.STATS.get(k.name, 'json');
      if (v) data.push({ day: k.name.slice(2), ...v });
    }
  }
  return new Response(STATS_HTML.replace('__DATA__', JSON.stringify(data).replace(/</g, '\\u003c')), {
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' }
  });
}

// ===================== private admin panel =====================
// Products live in KV under 'c:catalog:v1' and are injected into index.html on the way out, so a
// price change shows on the next page load with no redeploy. If KV is empty or unreadable the
// catalog built into index.html stays in place, so a storage problem can never take the shop down.
// Order keys are the plain '<ms>-<rand>' keys the storefront and the Telegram bot write; anything
// with a 'c:' or 'm:' prefix is panel storage and never an order.
const CATALOG_KEY = 'c:catalog:v1';
const CATALOG_PREV = 'c:catalog:prev';
const ADMIN_COOKIE = 'zh_admin';
const ADMIN_DAYS = 30;
const STOCK_KEY = 'stock:v1';
const CATALOG_RE = /const CATEGORIES = \[[\s\S]*?\];\n/;

function jsonOut(obj, status, headers) {
  const h = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
  if (headers) for (const k in headers) h[k] = headers[k];
  return new Response(JSON.stringify(obj), { status: status || 200, headers: h });
}

async function sha256hex(s) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
}

function safeEq(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

function readCookie(request, name) {
  const raw = request.headers.get('cookie') || '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return '';
}

async function adminHash(env) {
  if (!env.ADMIN_KEY) return '';
  return sha256hex('zh-admin-v1|' + env.ADMIN_KEY);
}

async function isAdmin(request, env) {
  const want = await adminHash(env);
  if (!want) return false;
  return safeEq(readCookie(request, ADMIN_COOKIE), want);
}

// Login attempts per IP, in memory, same idea as the order limiter.
const RL_L_WINDOW_MS = 15 * 60 * 1000, RL_L_MAX = 8, RL_L = new Map();
function loginLimited(ip) {
  const now = Date.now();
  let hits = RL_L.get(ip);
  if (!hits) { hits = []; RL_L.set(ip, hits); }
  while (hits.length && now - hits[0] > RL_L_WINDOW_MS) hits.shift();
  if (hits.length >= RL_L_MAX) return true;
  hits.push(now);
  if (RL_L.size > 20000) for (const [k, v] of RL_L) { if (!v.length || now - v[v.length - 1] > RL_L_WINDOW_MS) RL_L.delete(k); }
  return false;
}

// ---- catalog ----
async function readCatalog(env) {
  if (!env.STATS) return null;
  try {
    const raw = await env.STATS.get(CATALOG_KEY);
    if (!raw) return null;
    const cat = JSON.parse(raw);
    return Array.isArray(cat) && cat.length ? cat : null;
  } catch (e) { return null; }
}

// The catalog shipped inside index.html, used until the panel saves one.
async function bakedCatalog(env, origin) {
  try {
    const res = await env.ASSETS.fetch(new Request(origin + '/'));
    const html = await res.text();
    const m = html.match(/const CATEGORIES = (\[[\s\S]*?\]);\n/);
    return m ? JSON.parse(m[1]) : null;
  } catch (e) { return null; }
}

// True when the page we serve still has the CATEGORIES slot the panel writes into. If a future
// edit to index.html removes it, saving products would silently stop showing on the store.
async function storefrontWired(env, origin) {
  try {
    const res = await env.ASSETS.fetch(new Request(origin + '/'));
    const html = await res.text();
    return CATALOG_RE.test(html);
  } catch (e) { return false; }
}

function cleanCatalog(cat) {
  if (!Array.isArray(cat) || !cat.length || cat.length > 40) return null;
  const out = [];
  let total = 0;
  for (const c of cat) {
    const label = String((c && c.label) || '').trim().slice(0, 60);
    if (!label) return null;
    const items = [];
    for (const it of (Array.isArray(c.items) ? c.items : []).slice(0, 300)) {
      const name = String((it && it.name) || '').trim().slice(0, 160);
      if (!name) continue;
      const price = Number(it && it.price);
      const o = { name, price: Number.isFinite(price) ? Math.max(0, Math.round(price * 100) / 100) : 0 };
      if (it.photo) o.photo = String(it.photo).trim().slice(0, 500);
      if (it.detail) o.detail = String(it.detail).slice(0, 300);
      if (it.desc) o.desc = String(it.desc).slice(0, 6000);
      if (it.late) o.late = true;
      if (it.hidden) o.hidden = true;
      const sort = Number(it.sort);
      if (Number.isFinite(sort) && sort) o.sort = Math.round(sort);
      items.push(o);
      total++;
    }
    out.push({ label, items });
  }
  if (!total) return null;
  return out;
}

// ---- orders ----
function cleanItemsLoose(items) {
  if (!Array.isArray(items)) return [];
  const out = [];
  for (const it of items.slice(0, 60)) {
    if (typeof it === 'string') {
      const s = it.trim().slice(0, 240);
      if (s) out.push(s);
      continue;
    }
    const name = String((it && it.name) || '').trim().slice(0, 160);
    if (!name) continue;
    out.push({
      name,
      qty: Math.max(1, Math.min(999, Math.floor(Number(it && it.qty)) || 1)),
      price: Math.max(0, Number(it && it.price) || 0)
    });
  }
  return out;
}

function cleanOrderInput(o, prev) {
  const clip = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
  const rec = prev ? Object.assign({}, prev) : {};
  rec.name = clip(o.name, 80);
  rec.phone = clip(o.phone, 20);
  rec.phone2 = clip(o.phone2, 20);
  rec.city = clip(o.city, 60);
  rec.address = clip(o.address, 300);
  rec.notes = clip(o.notes, 500);
  rec.items = cleanItemsLoose(o.items);
  rec.total = Math.max(0, Number(o.total) || 0);
  rec.subtotal = Math.max(0, Number(o.subtotal) || 0);
  rec.discount_pct = Math.max(0, Math.min(100, Number(o.discount_pct) || 0));
  rec.discount = Math.max(0, Number(o.discount) || 0);
  rec.status = STATUS_LABELS[o.status] ? o.status : ((prev && prev.status) || 'new');
  if (o.ts) { const t = Date.parse(o.ts); if (!isNaN(t)) rec.ts = new Date(t).toISOString(); }
  rec.edited_at = new Date().toISOString();
  return rec;
}

async function listOrders(env, includeDeleted) {
  const out = [];
  let cursor;
  do {
    const page = await env.ORDERS.list(cursor ? { cursor } : {});
    for (const k of page.keys) {
      if (/^[cm]:/.test(k.name)) continue;
      const v = await env.ORDERS.get(k.name, 'json');
      if (!v) continue;
      v._key = k.name;
      if (v.deleted_at && !includeDeleted) continue;
      out.push(v);
    }
    cursor = page.list_complete ? null : page.cursor;
  } while (cursor);
  out.sort((a, b) => String(b.ts || '').localeCompare(String(a.ts || '')));
  return out;
}

// ---- media (product photos added from the panel) ----
const MEDIA_MAX = 2 * 1024 * 1024;

async function saveMedia(request, env) {
  const ct = String(request.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (ct !== 'image/jpeg' && ct !== 'image/png' && ct !== 'image/webp') {
    return jsonOut({ error: 'unsupported type' }, 415);
  }
  const buf = await request.arrayBuffer();
  if (!buf || buf.byteLength > MEDIA_MAX) return jsonOut({ error: 'too large' }, 413);
  if (buf.byteLength < 32) return jsonOut({ error: 'empty' }, 400);
  const id = 'm:' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  await env.STATS.put(id, buf, { metadata: { ct } });
  // no leading slash: the storefront, the panel and the Telegram bot all resolve it against the
  // site root, and the bot would build a double slash from an absolute path
  return jsonOut({ url: 'media/' + id.slice(2) });
}

async function mediaResponse(env, url) {
  const id = 'm:' + url.pathname.slice('/media/'.length).replace(/[^A-Za-z0-9]/g, '');
  if (!env.STATS || id.length < 6) return new Response('not found', { status: 404 });
  const got = await env.STATS.getWithMetadata(id, { type: 'arrayBuffer' });
  if (!got || !got.value) return new Response('not found', { status: 404 });
  return new Response(got.value, {
    headers: {
      'Content-Type': (got.metadata && got.metadata.ct) || 'image/jpeg',
      'Cache-Control': 'public, max-age=31536000, immutable'
    }
  });
}

// ---- product pages (/p/<id>) and the sitemap ----
// Kept from the 20 December build: real URLs per product, with title, description, canonical,
// OG tags and Product structured data, plus a sitemap listing them. The catalog is read from
// KV first (the panel's copy), so these pages show what the storefront shows.
const SITE = 'https://zahra-store.t9qk1b.workers.dev';
const NOT_FOUND_HTML = '<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="robots" content="noindex"><title>المنتج غير موجود | زهرة</title></head><body style="font-family:Tahoma,sans-serif;text-align:center;padding:40px"><h1>المنتج ده مش موجود</h1><p><a href="/">ارجع للمتجر</a></p></body></html>';

function escAttr(v) {
  return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
async function catalogFor(env, url) {
  const res = await env.ASSETS.fetch(new Request(new URL('/index.html', url).toString()));
  let html = await res.text();
  let cats = await readCatalog(env);
  if (cats && CATALOG_RE.test(html)) html = html.replace(CATALOG_RE, () => 'const CATEGORIES = ' + JSON.stringify(cats) + ';\n');
  if (!cats) {
    const m = html.match(/const CATEGORIES = (\[[\s\S]*?\]);\n/);
    if (!m) throw new Error('catalog not found');
    cats = JSON.parse(m[1]);
  }
  const products = [];
  [false, true].forEach(late => cats.forEach(c => (c.items || []).forEach(p => {
    if (!!p.late === late) products.push({ id: products.length, name: p.name, price: p.price, photo: p.photo, desc: p.desc || '', detail: p.detail || '', cat: c.label });
  })));
  return { at: Date.now(), html: html, products: products };
}
function productPage(html, p) {
  const pageUrl = SITE + '/p/' + p.id;
  const img = SITE + '/' + String(p.photo || 'zahra-logo.png').replace(/^\/+/, '');
  const raw = String(p.desc || p.detail || '').replace(/\s+/g, ' ').trim();
  const desc = (raw ? p.name + ' – ' + raw : p.name + ' من زهرة للمنتجات الطبيعية بـ ' + p.price + ' جنيه.').slice(0, 300);
  const ld = {
    '@context': 'https://schema.org',
    '@type': 'Product',
    name: p.name,
    image: [img],
    description: raw || p.name,
    category: p.cat,
    brand: { '@type': 'Brand', name: 'ZAHRA NATURAL PRODUCTS' },
    offers: { '@type': 'Offer', price: String(p.price), priceCurrency: 'EGP', availability: 'https://schema.org/InStock', url: pageUrl }
  };
  let h = html;
  // The storefront uses relative asset paths (photos/..., media/..., the logo). On /p/<id> those
  // would resolve under /p/ and every image would 404. The site's CSP forbids <base> (base-uri
  // 'none'), so the paths are made root-absolute here instead.
  h = h.replace(/"photo":"(?!\/|https?:)/g, '"photo":"/');
  h = h.replace('src="zahra-logo.png"', 'src="/zahra-logo.png"');
  h = h.replace('src="photos/zahra-botanical.png"', 'src="/photos/zahra-botanical.png"');
  h = h.replace('<title>ZAHRA NATURAL PRODUCTS</title>', '<title>' + escAttr(p.name) + ' | ZAHRA NATURAL PRODUCTS</title>');
  h = h.replace(/<meta name="description" content="[^"]*">/, '<meta name="description" content="' + escAttr(desc) + '">');
  h = h.replace('<link rel="canonical" href="' + SITE + '/">', '<link rel="canonical" href="' + pageUrl + '">');
  h = h.replace('<meta property="og:title" content="ZAHRA NATURAL PRODUCTS">', '<meta property="og:title" content="' + escAttr(p.name) + ' | ZAHRA NATURAL PRODUCTS">');
  h = h.replace('<meta property="og:url" content="' + SITE + '/">', '<meta property="og:url" content="' + pageUrl + '">');
  h = h.replace('<meta property="og:image" content="' + SITE + '/zahra-logo.png">', '<meta property="og:image" content="' + img + '">');
  h = h.replace('<meta property="og:type" content="website">', '<meta property="og:type" content="product">');
  h = h.replace('</head>', '<meta property="og:description" content="' + escAttr(desc) + '">\n<meta name="twitter:card" content="summary_large_image">\n<script type="application/ld+json">' + JSON.stringify(ld).replace(/</g, '\\u003c') + '</script>\n</head>');
  // Open the product in the storefront UI, so /p/<id> shows the product itself, not just the grid.
  h = h.replace('</body>', '<script>document.addEventListener("DOMContentLoaded",function(){try{var m=location.pathname.match(/^\\/p\\/(\\d+)\\/?$/);if(m&&!location.hash){location.hash="p"+m[1];}}catch(e){}});<\/script></body>');
  return h;
}
function sitemapXml(products, today) {
  const urls = [SITE + '/'].concat(products.map(p => SITE + '/p/' + p.id));
  return '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'
    + urls.map((u, i) => '  <url>\n    <loc>' + u + '</loc>\n    <lastmod>' + today + '</lastmod>\n    <changefreq>' + (i === 0 ? 'weekly' : 'monthly') + '</changefreq>\n    <priority>' + (i === 0 ? '1.0' : '0.8') + '</priority>\n  </url>').join('\n')
    + '\n</urlset>\n';
}

// ---- the storefront: inject the live catalog into the page ----
async function serveStorefront(request, env) {
  const res = await env.ASSETS.fetch(request);
  const ct = String(res.headers.get('content-type') || '');
  if (!ct.includes('text/html') || request.method !== 'GET') return res;
  const html = await res.text();
  let out = html;
  if (CATALOG_RE.test(html)) {
    const cat = await readCatalog(env);
    if (cat) {
      const json = JSON.stringify(cat);
      out = html.replace(CATALOG_RE, () => 'const CATEGORIES = ' + json + ';\n');
    }
  }
  const h = new Headers(res.headers);
  h.set('Cache-Control', 'no-store');
  h.delete('ETag');
  h.delete('Last-Modified');
  return new Response(out, { status: res.status, headers: h });
}

async function adminPage(env, url) {
  const res = await env.ASSETS.fetch(new Request(url.origin + '/admin.html', { method: 'GET' }));
  if (!res.ok) return new Response('not found', { status: 404 });
  const h = new Headers(res.headers);
  h.set('Cache-Control', 'no-store');
  h.set('X-Robots-Tag', 'noindex, nofollow');
  h.set('Content-Type', 'text/html; charset=utf-8');
  return new Response(await res.text(), { status: 200, headers: h });
}

// ---- admin API ----
async function adminApi(request, env, url) {
  const path = url.pathname;
  const method = request.method;
  const ip = request.headers.get('cf-connecting-ip') || 'unknown';

  if (path === '/api/admin/login') {
    if (method !== 'POST') return jsonOut({ error: 'method' }, 405);
    if (foreignRequest(request)) return jsonOut({ error: 'forbidden' }, 403);
    if (loginLimited(ip)) return jsonOut({ error: 'too many attempts, try again later' }, 429);
    let body = {};
    try { body = await request.json(); } catch (e) { return jsonOut({ error: 'bad json' }, 400); }
    if (!env.ADMIN_KEY) return jsonOut({ error: 'panel password not set' }, 503);
    const given = String((body && body.password) || '');
    const a = await sha256hex('zh-admin-v1|' + given);
    const b = await adminHash(env);
    if (!safeEq(a, b)) return jsonOut({ error: 'wrong password' }, 401);
    const cookie = ADMIN_COOKIE + '=' + b + '; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=' + (ADMIN_DAYS * 86400);
    return jsonOut({ ok: true }, 200, { 'Set-Cookie': cookie });
  }

  if (path === '/api/admin/logout') {
    return jsonOut({ ok: true }, 200, { 'Set-Cookie': ADMIN_COOKIE + '=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0' });
  }

  if (!(await isAdmin(request, env))) return jsonOut({ error: 'unauthorized' }, 401);

  if (path === '/api/admin/me' && method === 'GET') {
    return jsonOut({ ok: true, orders_ready: !!env.ORDERS, catalog_ready: !!env.STATS });
  }

  if (path === '/api/admin/orders' && method === 'GET') {
    const includeDeleted = url.searchParams.get('deleted') === '1';
    const orders = await listOrders(env, includeDeleted);
    return jsonOut({ ok: true, orders });
  }

  if (path === '/api/admin/orders/save' && method === 'POST') {
    if (foreignRequest(request)) return jsonOut({ error: 'forbidden' }, 403);
    let body = {};
    try { body = await request.json(); } catch (e) { return jsonOut({ error: 'bad json' }, 400); }
    const key = String((body && body.key) || '');
    if (key) {
      if (/^[cm]:/.test(key)) return jsonOut({ error: 'bad key' }, 400);
      const prev = await env.ORDERS.get(key, 'json');
      if (!prev) return jsonOut({ error: 'order not found' }, 404);
      const rec = cleanOrderInput(body.order || {}, prev);
      if (!rec.name || !rec.phone) return jsonOut({ error: 'name and phone required' }, 400);
      await env.ORDERS.put(key, JSON.stringify(rec));
      rec._key = key;
      return jsonOut({ ok: true, order: rec });
    }
    const rec = cleanOrderInput(body.order || {}, null);
    if (!rec.name || !rec.phone) return jsonOut({ error: 'name and phone required' }, 400);
    const id = Date.now() + '-' + Math.random().toString(36).slice(2, 8);
    rec.ref = id.split('-').pop().toUpperCase();
    rec.source = 'manual';
    rec.ts = rec.ts || new Date().toISOString();
    await env.ORDERS.put(id, JSON.stringify(rec));
    rec._key = id;
    return jsonOut({ ok: true, order: rec });
  }

  if (path === '/api/admin/orders/delete' && method === 'POST') {
    if (foreignRequest(request)) return jsonOut({ error: 'forbidden' }, 403);
    let body = {};
    try { body = await request.json(); } catch (e) { return jsonOut({ error: 'bad json' }, 400); }
    const key = String((body && body.key) || '');
    if (!key || /^[cm]:/.test(key)) return jsonOut({ error: 'bad key' }, 400);
    const rec = await env.ORDERS.get(key, 'json');
    if (!rec) return jsonOut({ error: 'order not found' }, 404);
    if (body.undo) { delete rec.deleted_at; }
    else { rec.deleted_at = new Date().toISOString(); }
    await env.ORDERS.put(key, JSON.stringify(rec));
    return jsonOut({ ok: true });
  }

  if (path === '/api/admin/catalog' && method === 'GET') {
    const live = await readCatalog(env);
    if (live) return jsonOut({ ok: true, source: 'saved', catalog: live, wired: await storefrontWired(env, url.origin) });
    const baked = await bakedCatalog(env, url.origin);
    return jsonOut({ ok: true, source: 'built-in', catalog: baked || [], wired: true });
  }

  if (path === '/api/admin/catalog' && method === 'POST') {
    if (foreignRequest(request)) return jsonOut({ error: 'forbidden' }, 403);
    let body = {};
    try { body = await request.json(); } catch (e) { return jsonOut({ error: 'bad json' }, 400); }
    const clean = cleanCatalog(body && body.catalog);
    if (!clean) return jsonOut({ error: 'catalog rejected' }, 400);
    const before = await env.STATS.get(CATALOG_KEY);
    if (before) await env.STATS.put(CATALOG_PREV, before);
    await env.STATS.put(CATALOG_KEY, JSON.stringify(clean));
    return jsonOut({ ok: true, catalog: clean });
  }

  if (path === '/api/admin/media' && method === 'POST') {
    if (foreignRequest(request)) return jsonOut({ error: 'forbidden' }, 403);
    return saveMedia(request, env);
  }

  return jsonOut({ error: 'not found' }, 404);
}

// ---- stock app: server copy of the stock JSON (materials, products, moves) ----
// Authenticated with the same ADMIN_KEY as the panel: either the panel cookie or an
// X-Stock-Key header from the stock app. Last write wins; a stale basedOn gets a 409
// with the current server copy so the app can show it instead of overwriting silently.
async function stockKeyOk(request, env) {
  const want = await adminHash(env);
  if (!want) return false;
  if (safeEq(readCookie(request, ADMIN_COOKIE), want)) return true;
  const given = String(request.headers.get('x-stock-key') || '');
  if (!given) return false;
  return safeEq(await sha256hex('zh-admin-v1|' + given), want);
}

async function stockApi(request, env, url) {
  if (!env.STATS) return jsonOut({ ok: false, error: 'no storage' }, 503);
  if (!(await stockKeyOk(request, env))) return jsonOut({ ok: false, error: 'unauthorized' }, 401);

  if (request.method === 'GET') {
    const cur = await env.STATS.get(STOCK_KEY, 'json');
    if (!cur) return jsonOut({ ok: true, empty: true, updated: null, device: '', data: null });
    return jsonOut({ ok: true, updated: cur.updated || null, device: cur.device || '', data: cur.data || null });
  }

  if (request.method === 'PUT' || request.method === 'POST') {
    if (foreignRequest(request)) return jsonOut({ ok: false, error: 'forbidden' }, 403);
    let body = null;
    try { body = await request.json(); } catch (e) { return jsonOut({ ok: false, error: 'bad json' }, 400); }
    const data = body && body.data;
    if (!data || typeof data !== 'object' || !Array.isArray(data.items) || !Array.isArray(data.moves)) {
      return jsonOut({ ok: false, error: 'bad data' }, 400);
    }
    const raw = JSON.stringify(data);
    if (raw.length > 2 * 1024 * 1024) return jsonOut({ ok: false, error: 'too large' }, 413);
    const cur = await env.STATS.get(STOCK_KEY, 'json');
    const basedOn = (body && body.basedOn) || null;
    if (cur && cur.updated && basedOn !== cur.updated) {
      return jsonOut({ ok: false, conflict: true, current: { updated: cur.updated, device: cur.device || '', data: cur.data || null } }, 409);
    }
    const updated = new Date().toISOString();
    const rec = { updated: updated, device: String((body && body.device) || '').slice(0, 60), data: data };
    await env.STATS.put(STOCK_KEY, JSON.stringify(rec));
    return jsonOut({ ok: true, updated: updated });
  }

  return jsonOut({ ok: false, error: 'method' }, 405);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.protocol === 'http:') {
      return new Response(null, { status: 301, headers: { Location: 'https://' + url.host + url.pathname + url.search } });
    }
    if (HIDDEN_PATHS.has(url.pathname) || url.pathname.startsWith('/.git/') || url.pathname.startsWith('/.wrangler/')) return new Response('not found', { status: 404 });
    if (url.pathname.startsWith('/api/admin/')) return secure(await adminApi(request, env, url));
    if (url.pathname === '/api/stock') return secure(await stockApi(request, env, url));
    if (url.pathname === '/admin' || url.pathname === '/admin/') return secure(await adminPage(env, url));
    if (url.pathname.startsWith('/media/')) return secure(await mediaResponse(env, url));
    if (url.pathname === '/robots.txt' && (request.method === 'GET' || request.method === 'HEAD')) {
      return secure(new Response(ROBOTS_TXT, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } }));
    }
    if (url.pathname === '/google9fdfea4b04787c83.html' && (request.method === 'GET' || request.method === 'HEAD')) {
      return new Response('google-site-verification: google9fdfea4b04787c83.html', { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    }
    if (url.pathname === '/api/order' && request.method === 'POST') {
      if (foreignRequest(request)) return secure(new Response('forbidden', { status: 403 }));
      const ip = request.headers.get('cf-connecting-ip') || 'unknown';
      if (rateLimited(ip)) return secure(new Response('too many requests', { status: 429 }));
      return secure(await recordOrder(request, env, ip));
    }
    if (url.pathname === '/api/e' && request.method === 'POST') {
      if (foreignRequest(request)) return secure(new Response(null, { status: 204 }));
      const ip = request.headers.get('cf-connecting-ip') || 'unknown';
      if (rateLimitedEvents(ip)) return secure(new Response(null, { status: 429 }));
      return secure(await recordEvent(request, env));
    }
    if (url.pathname === '/stats' && request.method === 'GET') {
      return secure(await statsPage(url, env));
    }
    if (url.pathname === '/orders.csv' && request.method === 'GET') {
      return secure(await downloadCsv(url, env));
    }
    if ((url.pathname === '/sitemap.xml' || url.pathname === '/sitemap') && (request.method === 'GET' || request.method === 'HEAD')) {
      try {
        const cat = await catalogFor(env, url);
        return secure(new Response(sitemapXml(cat.products, cairoDay()), {
          headers: { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'public, max-age=3600' }
        }));
      } catch (e) { return secure(await env.ASSETS.fetch(request)); }
    }
    const pm = url.pathname.match(/^\/p\/(\d+)(\/)?$/);
    if (pm) {
      if (pm[2]) return new Response(null, { status: 301, headers: { Location: '/p/' + pm[1] } });
      try {
        const cat = await catalogFor(env, url);
        const p = cat.products[Number(pm[1])];
        if (!p) return secure(new Response(NOT_FOUND_HTML, { status: 404, headers: { 'Content-Type': 'text/html; charset=utf-8' } }));
        return secure(new Response(productPage(cat.html, p), {
          // The page embeds the live catalog, so it must not be served stale after a panel edit.
          headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache, must-revalidate' }
        }));
      } catch (e) { return secure(await env.ASSETS.fetch(request)); }
    }
    return secure(await serveStorefront(request, env));
  }
};
