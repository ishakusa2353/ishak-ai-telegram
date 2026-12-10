'use strict';
/**
 * AI provider chain. Order:
 *   1) your own keys (GEMINI_API_KEY, GROQ_API_KEY, OPENROUTER_API_KEY) — whichever you set
 *   2) the built-in default endpoint (same one the WhatsApp bot uses) — unless DEFAULT_AI=off
 * If one fails, the next one is tried.
 */
const TIMEOUT = Number(process.env.AI_TIMEOUT_MS) || 30000;

// the default AI endpoint only accepts uid made of letters, digits, _ and - (3-80 chars)
function safeUid(u) {
    let s = String(u || 'tg').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80);
    if (s.length < 3) s = ('tg_' + s).slice(0, 80);
    return s;
}

async function postJson(url, body, headers = {}, timeoutMs = TIMEOUT) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), timeoutMs);
    try {
        const res = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...headers },
            body: JSON.stringify(body),
            signal: ctl.signal
        });
        const raw = await res.text();
        let data = {};
        try { data = JSON.parse(raw); } catch { /* not json */ }
        if (!res.ok) throw new Error(`HTTP ${res.status} ${String(data.error?.message || data.error || data.message || raw).slice(0, 400)}`);
        return data;
    } finally {
        clearTimeout(t);
    }
}


// Ask Groq which chat models are available right now and pick the best-looking one (Groq renames/retires models often).
async function groqPickModel(key, avoid = '') {
    try {
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), 10000);
        const res = await fetch('https://api.groq.com/openai/v1/models', { headers: { Authorization: `Bearer ${key}` }, signal: ctl.signal });
        clearTimeout(timer);
        const data = await res.json();
        const bad = /whisper|guard|tts|embed|orpheus|safeguard|transcri|moderation/i;
        const ids = (data.data || []).filter((m) => m.active !== false).map((m) => m.id).filter((id) => id && id !== avoid && !bad.test(id));
        const prefs = [/llama-?3\.3.*70b/i, /llama-?4.*maverick/i, /gpt-oss-120b/i, /llama.*70b/i, /qwen.*(32b|3)/i, /kimi/i, /gpt-oss-20b/i, /llama.*(8b|instant)/i, /llama|qwen|gpt-oss|mixtral|gemma/i];
        for (const r of prefs) { const f = ids.find((id) => r.test(id)); if (f) return f; }
        if (ids[0]) return ids[0];
    } catch (e) { console.warn('[ai] groq মডেল-তালিকা আনা যায়নি:', e.message); }
    return 'llama-3.3-70b-versatile';
}

function openAiCompat(name, url, key, model, extraHeaders = {}) {
    return {
        name,
        run: async ({ system, messages }) => {
            const data = await postJson(url, {
                model,
                max_tokens: 400,
                temperature: 0.7,
                messages: [{ role: 'system', content: system }, ...messages]
            }, { Authorization: `Bearer ${key}`, ...extraHeaders });
            return data.choices?.[0]?.message?.content;
        }
    };
}

function buildProviders() {
    const list = [];
    const g = process.env.GEMINI_API_KEY;
    if (g) {
        // Google retires model names from time to time. Start with GEMINI_MODEL (or a recent default);
        // on "404 model no longer available" use the replacement Google suggests, then known fallbacks.
        let current = process.env.GEMINI_MODEL || 'gemini-3.8-flash';
        const fallbacks = ['gemini-flash-latest', 'gemini-2.5-flash'];
        list.push({
            name: 'gemini',
            run: async ({ system, messages }) => {
                const body = {
                    systemInstruction: { parts: [{ text: system }] },
                    contents: messages.map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })),
                    generationConfig: { maxOutputTokens: 1024, temperature: 0.7 }
                };
                const queue = [current, ...fallbacks];
                const tried = new Set();
                let lastErr;
                while (queue.length) {
                    const model = queue.shift();
                    if (!model || tried.has(model)) continue;
                    tried.add(model);
                    try {
                        const data = await postJson(
                            `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
                            body, { 'x-goog-api-key': g }, tried.size === 1 ? TIMEOUT : 15000);
                        if (model !== current) { console.log(`[ai] gemini মডেল বদলে ${model} ব্যবহার হচ্ছে`); current = model; }
                        return data.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('');
                    } catch (e) {
                        lastErr = e;
                        const msg = String(e.message || '');
                        if (!/HTTP 404|aborted/i.test(msg)) throw e;   // "model not found" or too slow -> try another model
                        const s = msg.match(/use models\/([A-Za-z0-9._-]+)/i);
                        if (s) queue.unshift(s[1]);
                    }
                }
                throw lastErr;
            }
        });
    }
    if (process.env.GROQ_API_KEY) {
        const key = process.env.GROQ_API_KEY;
        let model = process.env.GROQ_MODEL || '';
        list.push({
            name: 'groq',
            run: async ({ system, messages }) => {
                const call = async (m) => {
                    const data = await postJson('https://api.groq.com/openai/v1/chat/completions', {
                        model: m, max_tokens: 400, temperature: 0.7,
                        messages: [{ role: 'system', content: system }, ...messages]
                    }, { Authorization: `Bearer ${key}` });
                    return data.choices?.[0]?.message?.content;
                };
                if (!model) { model = await groqPickModel(key); console.log(`[ai] groq মডেল: ${model}`); }
                try { return await call(model); }
                catch (e) {
                    // model retired / renamed -> ask Groq which models exist now and retry once
                    if (!/HTTP (404|400)/.test(String(e.message)) || !/model/i.test(String(e.message))) throw e;
                    const fresh = await groqPickModel(key, model);
                    if (!fresh || fresh === model) throw e;
                    console.log(`[ai] groq মডেল বদলে ${fresh}`);
                    model = fresh;
                    return await call(model);
                }
            }
        });
    }
    if (process.env.OPENROUTER_API_KEY) {
        list.push(openAiCompat('openrouter', 'https://openrouter.ai/api/v1/chat/completions',
            process.env.OPENROUTER_API_KEY, process.env.OPENROUTER_MODEL || 'meta-llama/llama-3.3-70b-instruct:free'));
    }
    if (String(process.env.DEFAULT_AI || process.env.DEFAULT_API || 'on').toLowerCase() !== 'off') {
        const base = String(process.env.BACKUP_AI_URL || process.env.MAHIRU_AI_API_URL || 'https://mahiru-shiina-ai.vercel.app').replace(/\/+$/, '');
        list.push({
            name: 'default',
            run: async ({ system, messages, uid }) => {
                // the free default endpoint has its own built-in persona and tends to ignore a separate
                // "system" message, so everything is packed into ONE explicit user prompt.
                const convo = messages
                    .map((m) => `${m.role === 'assistant' ? 'আমি (মালিক)' : 'অপরপক্ষ'}: ${m.content}`)
                    .join('\n');
                const prompt = `${system}\n\n--- এ পর্যন্ত চ্যাট ---\n${convo}\n--- চ্যাট শেষ ---\nউপরের নির্দেশ মেনে এখন তোমার আউটপুট দাও (নিজের নাম/পরিচয় বানিয়ে বলবে না):`;
                const data = await postJson(`${base}/api/chat`, {
                    uid: safeUid(uid),
                    messages: [{ role: 'user', content: prompt }]
                });
                return data.reply || data.answer || data.response;
            }
        });
    }
    return list;
}

const providers = buildProviders();
// AI_ORDER=groq,gemini  -> try providers in that order (names: gemini, groq, openrouter, default)
const ORDER = String(process.env.AI_ORDER || '').toLowerCase().split(',').map((s) => s.trim()).filter(Boolean);
if (ORDER.length) {
    providers.sort((a, b) => {
        const ia = ORDER.indexOf(a.name), ib = ORDER.indexOf(b.name);
        return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    });
}
const LEAK = /mahiru|xrahat|shiina/i; // names of the free endpoint's built-in personas

async function ask({ system, messages, uid }) {
    if (!providers.length) throw new Error('কোনো AI প্রোভাইডার চালু নেই (key দাও বা DEFAULT_AI=off সরাও)');
    let lastErr;
    for (const p of providers) {
        const t0 = Date.now();
        try {
            const out = String((await p.run({ system, messages, uid })) || '').trim();
            console.log(`[ai] ${p.name} ${((Date.now() - t0) / 1000).toFixed(1)}s`);
            if (out && LEAK.test(out)) { lastErr = new Error(`${p.name}: অন্য AI-র পরিচয় বেরিয়ে এসেছে, বাদ`); console.warn('[ai] leak', p.name); continue; }
            if (out) return out.slice(0, 3500);
            lastErr = new Error(`${p.name}: খালি উত্তর`);
        } catch (e) {
            const aborted = /aborted/i.test(String(e.message));
            lastErr = new Error(`${p.name}: ${aborted ? 'সময় শেষ (' + Math.round(TIMEOUT / 1000) + 's-এর মধ্যে সাড়া পাওয়া যায়নি)' : e.message}`);
            console.warn(`[ai] fail ${lastErr.message} (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
        }
    }
    throw lastErr;
}

module.exports = { ask, providerNames: () => providers.map((p) => p.name) };
