'use strict';
/**
 * AI provider chain. Order:
 *   1) your own keys (GEMINI_API_KEY, GROQ_API_KEY, OPENROUTER_API_KEY) — whichever you set
 *   2) the built-in default endpoint (same one the WhatsApp bot uses) — unless DEFAULT_AI=off
 * If one fails, the next one is tried.
 */
const TIMEOUT = Number(process.env.AI_TIMEOUT_MS) || 20000;

// the default AI endpoint only accepts uid made of letters, digits, _ and - (3-80 chars)
function safeUid(u) {
    let s = String(u || 'tg').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80);
    if (s.length < 3) s = ('tg_' + s).slice(0, 80);
    return s;
}

async function postJson(url, body, headers = {}) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), TIMEOUT);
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
        if (!res.ok) throw new Error(`HTTP ${res.status} ${String(data.error?.message || data.error || data.message || raw).slice(0, 120)}`);
        return data;
    } finally {
        clearTimeout(t);
    }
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
        const model = process.env.GEMINI_MODEL || 'gemini-2.0-flash';
        list.push({
            name: 'gemini',
            run: async ({ system, messages }) => {
                const data = await postJson(
                    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
                    {
                        systemInstruction: { parts: [{ text: system }] },
                        contents: messages.map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })),
                        generationConfig: { maxOutputTokens: 400, temperature: 0.7 }
                    },
                    { 'x-goog-api-key': g }
                );
                return data.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('');
            }
        });
    }
    if (process.env.GROQ_API_KEY) {
        list.push(openAiCompat('groq', 'https://api.groq.com/openai/v1/chat/completions',
            process.env.GROQ_API_KEY, process.env.GROQ_MODEL || 'llama-3.3-70b-versatile'));
    }
    if (process.env.OPENROUTER_API_KEY) {
        list.push(openAiCompat('openrouter', 'https://openrouter.ai/api/v1/chat/completions',
            process.env.OPENROUTER_API_KEY, process.env.OPENROUTER_MODEL || 'meta-llama/llama-3.3-70b-instruct:free'));
    }
    if (String(process.env.DEFAULT_AI || 'on').toLowerCase() !== 'off') {
        const base = String(process.env.BACKUP_AI_URL || process.env.MAHIRU_AI_API_URL || 'https://mahiru-shiina-ai.vercel.app').replace(/\/+$/, '');
        list.push({
            name: 'default',
            run: async ({ system, messages, uid }) => {
                const data = await postJson(`${base}/api/chat`, {
                    uid: safeUid(uid),
                    messages: [{ role: 'system', content: system }, ...messages]
                });
                return data.reply || data.answer || data.response;
            }
        });
    }
    return list;
}

const providers = buildProviders();

async function ask({ system, messages, uid }) {
    if (!providers.length) throw new Error('কোনো AI প্রোভাইডার চালু নেই (key দাও বা DEFAULT_AI=off সরাও)');
    let lastErr;
    for (const p of providers) {
        try {
            const out = String((await p.run({ system, messages, uid })) || '').trim();
            if (out) return out.slice(0, 3500);
            lastErr = new Error(`${p.name}: খালি উত্তর`);
        } catch (e) {
            lastErr = new Error(`${p.name}: ${e.message}`);
            console.warn('[ai] fail', lastErr.message);
        }
    }
    throw lastErr;
}

module.exports = { ask, providerNames: () => providers.map((p) => p.name) };
