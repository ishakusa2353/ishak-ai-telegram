'use strict';
const http = require('http');
const crypto = require('crypto');

const ADMIN_PASSWORD = String(process.env.ADMIN_PASSWORD || '');
const fails = new Map(); // ip -> { n, until }

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest();
function passwordOk(p) {
    if (!ADMIN_PASSWORD) return false;
    return crypto.timingSafeEqual(sha(p), sha(ADMIN_PASSWORD));
}

const PAGE = `<!doctype html><html lang="bn"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Ishak Ai • Telegram লগইন</title>
<style>
:root{--bg:#fff;--fg:#17171c;--mut:#666;--card:#f3f3f7;--ac:#5b3df5;--bd:#d8d8e2}
@media (prefers-color-scheme:dark){:root{--bg:#121216;--fg:#f1f1f6;--mut:#9a9aa8;--card:#1d1d24;--bd:#33333d}}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,sans-serif;padding:20px;max-width:460px;margin:auto}
h1{font-size:20px}.c{background:var(--card);border:1px solid var(--bd);border-radius:12px;padding:16px;margin:14px 0}
input,button{width:100%;box-sizing:border-box;padding:12px;margin:6px 0;border-radius:8px;border:1px solid var(--bd);font-size:16px;background:var(--bg);color:var(--fg)}
button{background:var(--ac);color:#fff;border:0;font-weight:600}p{color:var(--mut);margin:4px 0}#m{white-space:pre-wrap}
</style></head><body>
<h1>Ishak Ai • Telegram লগইন</h1>
<div class="c"><p>অ্যাডমিন পাসওয়ার্ড (Railway-তে যেটা ADMIN_PASSWORD দিয়েছ)</p>
<input id="pw" type="password" placeholder="অ্যাডমিন পাসওয়ার্ড" autocomplete="off">
<p>টেলিগ্রাম নম্বর (যেমন 01XXXXXXXXX বা +880...)</p>
<input id="ph" type="tel" placeholder="নম্বর"><button onclick="go('start')">কোড পাঠাও</button></div>
<div class="c"><p>টেলিগ্রামে আসা কোড</p><input id="cd" inputmode="numeric" placeholder="কোড"><button onclick="go('code')">লগইন</button></div>
<div class="c"><p>২-ধাপ পাসওয়ার্ড থাকলে (না থাকলে ফাঁকা)</p><input id="tp" type="password" placeholder="টেলিগ্রাম ২-ধাপ পাসওয়ার্ড"><button onclick="go('password')">নিশ্চিত করো</button></div>
<div class="c"><p id="m">অপেক্ষায়…</p></div>
<script>
async function go(step){
  const body={password:document.getElementById('pw').value,phone:document.getElementById('ph').value,
    code:document.getElementById('cd').value,tgPassword:document.getElementById('tp').value};
  const m=document.getElementById('m');m.textContent='অপেক্ষা করো…';
  try{const r=await fetch('/api/'+step,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  const j=await r.json();m.textContent=j.message||JSON.stringify(j);}catch(e){m.textContent='সংযোগ ব্যর্থ: '+e.message}
}
</script></body></html>`;

function readBody(req) {
    return new Promise((resolve, reject) => {
        let b = '';
        req.on('data', (c) => { b += c; if (b.length > 10000) { reject(new Error('too big')); req.destroy(); } });
        req.on('end', () => { try { resolve(JSON.parse(b || '{}')); } catch { resolve({}); } });
        req.on('error', reject);
    });
}

function startWeb(accounts) {
    const port = Number(process.env.PORT) || 3000;
    const server = http.createServer(async (req, res) => {
        const json = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(obj)); };
        if (req.method === 'GET' && (req.url === '/' || req.url === '/health')) {
            if (req.url === '/health') { res.writeHead(200); return res.end('ok'); }
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
            return res.end(PAGE);
        }
        if (req.method !== 'POST' || !req.url.startsWith('/api/')) { res.writeHead(404); return res.end(); }
        if (!ADMIN_PASSWORD) return json(403, { message: 'ADMIN_PASSWORD সেট করা নেই, তাই ওয়েব লগইন বন্ধ।' });

        const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
        const f = fails.get(ip);
        if (f && f.until > Date.now()) return json(429, { message: 'অনেকবার ভুল — কিছুক্ষণ পর চেষ্টা করো।' });

        let body;
        try { body = await readBody(req); } catch { return json(400, { message: 'ভুল অনুরোধ' }); }
        if (!passwordOk(body.password || '')) {
            const n = (f?.n || 0) + 1;
            fails.set(ip, { n, until: n >= 5 ? Date.now() + 15 * 60000 : 0 });
            return json(401, { message: 'পাসওয়ার্ড ভুল' });
        }
        fails.delete(ip);

        try {
            const step = req.url.replace('/api/', '');
            if (step === 'start') {
                const r = await accounts.beginLogin(body.phone);
                return json(200, { message: `${r.phone}-এর টেলিগ্রামে কোড গেছে${r.viaApp ? ' (অ্যাপে "Telegram" চ্যাট দেখো)' : ' (SMS)'}। নিচে কোড বসাও।` });
            }
            if (step === 'code') {
                const r = await accounts.submitCode(body.phone, body.code);
                if (r.need === 'password') return json(200, { message: 'এই অ্যাকাউন্টে ২-ধাপ পাসওয়ার্ড আছে — নিচের ঘরে দিয়ে নিশ্চিত করো।' });
                return json(200, { message: `✅ লগইন সফল: ${r.phone}। এখন টেলিগ্রামে বট চালু।` });
            }
            if (step === 'password') {
                const r = await accounts.submitPassword(body.phone, body.tgPassword);
                return json(200, { message: `✅ লগইন সফল: ${r.phone}।` });
            }
            return json(404, { message: 'অজানা ধাপ' });
        } catch (e) {
            return json(400, { message: '❌ ' + (e.message || e) });
        }
    });
    server.listen(port, () => console.log(`[web] লগইন পেজ চালু, পোর্ট ${port}`));
    return server;
}

module.exports = { startWeb };
