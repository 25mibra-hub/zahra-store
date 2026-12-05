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
const HIDDEN_PATHS = new Set(['/worker.js', '/wrangler.toml', '/README.md', '/.assetsignore', '/.gitignore', '/package.json', '/package-lock.json']);

const ROBOTS_TXT = 'User-agent: *\nAllow: /\nDisallow: /stock/\nDisallow: /api/\n\nSitemap: https://zahra-store.t9qk1b.workers.dev/sitemap.xml\n';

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

async function downloadCsv(url, env) {
  if (!env.ORDER_KEY || url.searchParams.get('key') !== env.ORDER_KEY) {
    return new Response('not found', { status: 404 });
  }
  const list = await env.ORDERS.list();
  const rows = [['التاريخ', 'الاسم', 'الموبايل', 'موبايل إضافي', 'المحافظة/المدينة', 'العنوان', 'ملاحظات', 'رقم الطلب', 'المنتجات', 'الإجمالي', 'المصدر', 'نسبة الخصم', 'قيمة الخصم']];
  const recs = [];
  for (const k of list.keys) {
    const v = await env.ORDERS.get(k.name, 'json');
    if (v) { v._key = k.name; recs.push(v); }
  }
  recs.sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
  for (const r of recs) {
    rows.push([r.ts, r.name, r.phone, r.phone2 || '', r.city, r.address, r.notes, String(r.ref || String(r._key || '').split('-').pop()).toUpperCase(), itemsText(r.items), r.total != null && r.total !== '' && r.total !== 0 ? r.total : '', r.source || 'store', r.discount_pct ? r.discount_pct + '%' : '', r.discount_pct && r.discount ? r.discount : '']);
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

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.protocol === 'http:') {
      return new Response(null, { status: 301, headers: { Location: 'https://' + url.host + url.pathname + url.search } });
    }
    if (HIDDEN_PATHS.has(url.pathname)) return new Response('not found', { status: 404 });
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
    return secure(await env.ASSETS.fetch(request));
  }
};
