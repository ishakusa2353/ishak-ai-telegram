'use strict';
const { Api } = require('telegram');
const store = require('./store');
const ai = require('./ai');
const { errCode } = require('./accounts');

const PREFIX = process.env.PREFIX || '.';
const HANDOFF_MIN = Number(process.env.HANDOFF_MINUTES ?? 30);        // you typed manually -> AI stays quiet this long
const MAX_PER_HOUR = Number(process.env.MAX_REPLIES_PER_CHAT_HOUR || 30);
const HISTORY_LIMIT = Math.min(60, Number(process.env.HISTORY_LIMIT) || 25);
const ONLY_CONTACTS = String(process.env.ONLY_CONTACTS || 'false').toLowerCase() === 'true';
const HOLD_MESSAGE = String(process.env.HOLD_MESSAGE || '').trim();   // optional text sent when AI asks you (default: silent)
const ENV_PROFILE = String(process.env.PROFILE || '').trim();         // who you are / what you do (primary account)
const MAX_AGE_SEC = 180;
const OWNER_CHAT = String(process.env.OWNER_CHAT || 'on').toLowerCase() !== 'off'; // plain text in Saved Messages -> AI assistant answers you
const DEBUG = String(process.env.DEBUG || '') === '1';

const ADMIN_CMDS = new Set(['addbot', 'delbot', 'bots', 'code', 'pass']);
const CHAT_CMDS = new Set(['on', 'off', 'status', 'help', 'profile', 'say', 'tell', 'skip']);

const HELP = [
    '🤖 Ishak Ai — কমান্ড (লেখার পর মেসেজ মুছে যায়, উত্তর Saved Messages-এ আসে)',
    '',
    `${PREFIX}off / ${PREFIX}on — এই চ্যাটে AI বন্ধ / চালু`,
    `${PREFIX}status — এই চ্যাটের অবস্থা`,
    `${PREFIX}profile <লেখা> — তুমি কে, কী করো (AI এটা জেনে উত্তর দেয়)`,
    '',
    'AI না বুঝলে Saved Messages-এ প্রশ্ন আসে (#নম্বর সহ):',
    `${PREFIX}say 5 <উত্তর> — হুবহু এই লেখা পাঠাবে`,
    `${PREFIX}tell 5 <নির্দেশ> — নির্দেশ মেনে AI লিখে পাঠাবে`,
    `${PREFIX}skip 5 — উত্তর দেব না`,
    '',
    'অ্যাকাউন্ট (শুধু মূল অ্যাকাউন্ট থেকে):',
    `${PREFIX}addbot 01XXXXXXXXX — যোগ, তারপর ${PREFIX}code 1 2 3 4 5 (ফাঁক দিয়ে)`,
    `${PREFIX}pass <পাসওয়ার্ড> — ২-ধাপ পাসওয়ার্ড লাগলে`,
    `${PREFIX}bots — তালিকা`,
    `${PREFIX}delbot 01XXXXXXXXX — বাদ`
].join('\n');

function displayName(u) {
    return [u?.firstName, u?.lastName].filter(Boolean).join(' ') || (u?.username ? '@' + u.username : String(u?.id || 'অজানা'));
}

function normalizeMessages(list) {
    const out = [];
    for (const m of list) {
        const last = out[out.length - 1];
        if (last && last.role === m.role) last.content += '\n' + m.content;
        else out.push({ ...m });
    }
    // some providers need the first turn to be a user turn: keep the owner's early messages (style examples)
    if (out.length && out[0].role !== 'user') out.unshift({ role: 'user', content: '(আগের কথোপকথন)' });
    return out;
}

function parseDecision(raw) {
    let s = String(raw || '').trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
    const a = s.indexOf('{'), b = s.lastIndexOf('}');
    if (a >= 0 && b > a) {
        try { const j = JSON.parse(s.slice(a, b + 1)); if (j && typeof j === 'object') return j; } catch { /* fall through */ }
    }
    if (a === -1 && s && !/"action"/.test(s)) return { action: 'reply', text: s };
    return { action: 'ask', question: 'AI-এর উত্তর ঠিকমতো বোঝা যায়নি, তুমি দেখো।' };
}

module.exports = function makeHandler({ accounts }) {
    const state = store.load('state.json', {});
    for (const k of ['off', 'on', 'profiles', 'pending']) state[k] = state[k] || {};
    state.counter = state.counter || 0;
    const saveState = () => store.save('state.json', state);

    const paused = new Map();
    const lastReply = new Map();
    const hourly = new Map();
    const sending = new Map();
    const sentIds = new Set();
    const busy = new Set();
    const savedIds = new Set();      // messages the bot itself wrote into Saved Messages
    const savedSending = new Map();  // phone -> in-flight sends to Saved Messages
    const ownerHist = new Map();     // key -> short chat history with you in Saved Messages
    const aboutCache = new Map(); // "phone:userId" -> { about, ts }

    const enabled = (key, isGroup) => (isGroup ? !!state.on[key] : !state.off[key]);

    function rememberSent(key, id) {
        sentIds.add(`${key}:${id}`);
        if (sentIds.size > 800) sentIds.delete(sentIds.values().next().value);
    }

    async function toSaved(acct, message) {
        savedSending.set(acct.phone, (savedSending.get(acct.phone) || 0) + 1);
        try {
            const r = await acct.client.sendMessage('me', { message });
            if (r?.id) {
                savedIds.add(`${acct.phone}:${r.id}`);
                if (savedIds.size > 800) savedIds.delete(savedIds.values().next().value);
            }
        } catch { /* ignore */ }
        finally { savedSending.set(acct.phone, Math.max(0, (savedSending.get(acct.phone) || 1) - 1)); }
    }

    accounts.onAdded = async (acct) => {
        await toSaved(acct, `✅ Ishak Ai এই অ্যাকাউন্টে (${acct.phone}) চালু হয়েছে।\nএখানে (Saved Messages) ${PREFIX}help লিখে কমান্ড দেখো, আর ${PREFIX}profile দিয়ে এই অ্যাকাউন্টের মালিকের পরিচয় লিখে দাও। AI-র প্রশ্ন ও উত্তর এই চ্যাটেই আসবে।`);
    };

    function underHourlyCap(key) {
        const now = Date.now();
        const h = hourly.get(key);
        if (!h || now - h.start > 3600000) { hourly.set(key, { start: now, n: 1 }); return true; }
        if (h.n >= MAX_PER_HOUR) return false;
        h.n += 1;
        return true;
    }

    async function aboutOf(acct, entity, cacheKey) {
        const c = aboutCache.get(cacheKey);
        if (c && Date.now() - c.ts < 24 * 3600 * 1000) return c.about;
        let about = '';
        try {
            const inp = await acct.client.getInputEntity(entity);
            const r = await acct.client.invoke(new Api.users.GetFullUser({ id: inp }));
            about = String(r?.fullUser?.about || '').trim();
        } catch { /* ignore */ }
        aboutCache.set(cacheKey, { about, ts: Date.now() });
        return about;
    }

    function ownerProfile(acct) {
        return String(state.profiles[acct.phone] || (accounts.isPrimary(acct) ? ENV_PROFILE : '') || '').trim();
    }

    async function buildSystem(acct, sender, mode, guidance) {
        const me = acct.me;
        const name = displayName(me);
        const myAbout = await aboutOf(acct, 'me', `${acct.phone}:me`);
        const theirAbout = sender ? await aboutOf(acct, sender, `${acct.phone}:${sender.id}`) : '';
        const prof = ownerProfile(acct);
        const lines = [
            `তুমি "${name}"-এর হয়ে তাঁর ব্যক্তিগত টেলিগ্রামের মেসেজের উত্তর লিখছ। উত্তর প্রথম পুরুষে ("আমি") লেখো, ঠিক ${name}-এর নিজের মতো: স্বাভাবিক, ছোট (১-৩ বাক্য), আন্তরিক, মানুষের ভঙ্গিতে।`,
            `চ্যাটে "assistant" মানে ${name} নিজে — তাঁর আগের মেসেজের ভাষা, ধরন, ইমোজি, বানান ও সম্বোধনের ধাঁচ হুবহু অনুসরণ করো। যে ভাষায় (বাংলা/ইংরেজি/বাংলিশ) মেসেজ এসেছে সেই ভাষায় উত্তর দাও।`,
            'রোবটের মতো ফর্মাল কথা, "আমি একটি AI/সহকারী", বা "কীভাবে সাহায্য করতে পারি?" জাতীয় বাক্য বলবে না।',
            '',
            `মালিকের তথ্য: নাম: ${name}` + (me.username ? `; ইউজারনেম: @${me.username}` : '') + (myAbout ? `; টেলিগ্রাম বায়ো: ${myAbout}` : ''),
            prof ? `মালিকের পরিচয় ও কাজ: ${prof}` : 'মালিকের পেশা/কাজের বিস্তারিত দেওয়া নেই — জানা না থাকলে বানিয়ে বলবে না।',
            sender
                ? `যার সাথে কথা: ${displayName(sender)}` + (sender.username ? ` (@${sender.username})` : '') + (sender.contact ? '; মালিকের কন্টাক্ট লিস্টে আছে' : '; কন্টাক্টে নেই') + (theirAbout ? `; তার বায়ো: ${theirAbout}` : '')
                : '',
            '',
            'কঠোর নিয়ম:',
            `১) সত্যবাদিতা: কেউ আন্তরিকভাবে জিজ্ঞেস করলে তুমি AI/বট/রোবট কি না, কখনো অস্বীকার করবে না। সংক্ষেপে সত্যি বলো যে তুমি ${name}-এর এআই সহকারী যে মেসেজ দেখে দিচ্ছ, আর ${name} নিজে পরে দেখবেন; সাথে "notify": true দাও।`,
            '২) কোনো তথ্য, ঘটনা, প্রতিশ্রুতি বা মতামত বানাবে না। প্রোফাইলে বা চ্যাটে যা নেই তা জানা না থাকলে "ask" করো।',
            '৩) এসব ক্ষেত্রে সবসময় "ask": টাকা/ধার/পেমেন্ট/লেনদেন, OTP/পাসওয়ার্ড/সন্দেহজনক লিংক, ঠিকানা বা ব্যক্তিগত তথ্য, মিটিং/সময়/কথা দেওয়া/সিদ্ধান্ত, আইনি-স্বাস্থ্য-গুরুতর আবেগের বিষয়, অচেনা প্রসঙ্গ, বা তুমি নিশ্চিত না।',
            `৪) "ok", "👍", ধন্যবাদ-জাতীয় মেসেজ যেখানে উত্তর লাগে না: "none"।`,
            `৫) কেউ ${name}-এর নাম, পরিচয়, কাজ বা "তুমি কে/কী করো" জিজ্ঞেস করলে উপরের "মালিকের তথ্য" থেকে প্রথম পুরুষে উত্তর দাও। "চিনি না" বলবে না। তুমি অন্য কোনো AI/চরিত্রের নাম (Mahiru, Xrahat ইত্যাদি) বলবে না।`
        ];
        if (mode === 'json') {
            lines.push('', 'আউটপুট: শুধু একটি JSON অবজেক্ট, আর কিছু নয়:',
                '{"action":"reply","text":"পাঠানোর উত্তর"}  অথবা  {"action":"ask","question":"মালিককে বাংলায় কী জিজ্ঞেস করতে চাও"}  অথবা  {"action":"none"}',
                'ঐচ্ছিক: "notify": true (মালিককে জানানো দরকার হলে)।');
        } else {
            lines.push('', `মালিকের নির্দেশ: ${guidance}`, 'এই নির্দেশ মেনে শুধু পাঠানোর উত্তরটুকু লেখো (JSON নয়, কোটেশন নয়, ব্যাখ্যা নয়)।');
        }
        return lines.filter((l) => l !== undefined).join('\n');
    }

    async function loadTranscript(acct, peer, fallbackText) {
        let t = [];
        try {
            const arr = await acct.client.getMessages(peer, { limit: HISTORY_LIMIT });
            for (const x of [...arr].reverse()) {
                const body = String(x.message || '').trim() || (x.media ? '[মিডিয়া/ফাইল]' : '');
                if (body) t.push({ role: x.out ? 'assistant' : 'user', content: body.slice(0, 800) });
            }
        } catch (e) { console.warn('[context] ইতিহাস পড়া যায়নি:', errCode(e)); }
        if (!t.length && fallbackText) t = [{ role: 'user', content: fallbackText }];
        return normalizeMessages(t);
    }

    async function peerFor(acct, chatId) {
        const id = Number(chatId);
        try { return await acct.client.getInputEntity(id); }
        catch {
            try { await acct.client.getDialogs({ limit: 150 }); } catch { /* ignore */ }
            return await acct.client.getInputEntity(id);
        }
    }

    async function sendHuman(acct, key, peer, text, replyTo) {
        const client = acct.client;
        try { await client.invoke(new Api.messages.SetTyping({ peer, action: new Api.SendMessageTypingAction() })); } catch { /* ignore */ }
        await new Promise((r) => setTimeout(r, Math.min(6000, 900 + text.length * 25)));
        sending.set(key, (sending.get(key) || 0) + 1);
        try {
            const sent = await client.sendMessage(peer, replyTo ? { message: text, replyTo } : { message: text });
            if (sent?.id) rememberSent(key, sent.id);
        } finally {
            sending.set(key, Math.max(0, (sending.get(key) || 1) - 1));
        }
    }

    function openPendingFor(acct, chatId) {
        const now = Date.now();
        return Object.values(state.pending).find((p) => p.phone === acct.phone && p.chatId === chatId && now - p.ts < 30 * 60000);
    }

    function addPending(acct, chatId, name, text) {
        state.counter += 1;
        state.pending[state.counter] = { phone: acct.phone, chatId, name, text: text.slice(0, 300), ts: Date.now() };
        const ids = Object.keys(state.pending);
        if (ids.length > 100) for (const id of ids.slice(0, ids.length - 100)) delete state.pending[id];
        saveState();
        return state.counter;
    }

    async function autoReply(acct, m, text, key, isGroup, sender) {
        const peer = await m.getInputChat();
        const transcript = await loadTranscript(acct, peer, text);
        if (!transcript.length || transcript[transcript.length - 1].role !== 'user') return; // you already replied meanwhile

        let decision;
        try {
            const system = await buildSystem(acct, sender, 'json');
            decision = parseDecision(await ai.ask({ system, messages: transcript, uid: key }));
        } catch (e) {
            console.warn('[reply] AI ব্যর্থ:', errCode(e));
            // do not leave the person unanswered silently: tell the owner so they can answer with .say / .tell
            if (!openPendingFor(acct, String(m.chatId))) {
                const n = addPending(acct, String(m.chatId), displayName(sender), text);
                await toSaved(acct,
                    `⚠️ #${n} — ${displayName(sender)} লিখেছে:\n"${text.slice(0, 300)}"\n\nAI উত্তর দিতে পারেনি (${errCode(e).slice(0, 150)})।\n\n` +
                    `${PREFIX}say ${n} <উত্তর>  — হুবহু পাঠাবে\n${PREFIX}tell ${n} <নির্দেশ>  — AI আবার চেষ্টা করে লিখে পাঠাবে\n${PREFIX}skip ${n}  — উত্তর দেব না`);
            }
            return;
        }
        const action = String(decision.action || '').toLowerCase();

        if (action === 'none') return;

        if (action === 'ask') {
            if (openPendingFor(acct, String(m.chatId))) return; // already waiting for you in this chat
            const n = addPending(acct, String(m.chatId), displayName(sender), text);
            console.log(`[reply] তোমাকে জিজ্ঞেস করা হয়েছে (#${n}) ← ${displayName(sender)}`);
            await toSaved(acct,
                `❓ #${n} — ${displayName(sender)}${sender?.username ? ' (@' + sender.username + ')' : ''} লিখেছে:\n"${text.slice(0, 300)}"\n\n` +
                `AI-এর প্রশ্ন: ${String(decision.question || 'কী উত্তর দেব?').slice(0, 300)}\n\n` +
                `${PREFIX}say ${n} <উত্তর>  — হুবহু পাঠাবে\n${PREFIX}tell ${n} <নির্দেশ>  — AI লিখে পাঠাবে\n${PREFIX}skip ${n}  — উত্তর দেব না`);
            if (HOLD_MESSAGE) await sendHuman(acct, key, peer, HOLD_MESSAGE, isGroup ? m.id : undefined);
            return;
        }

        const reply = String(decision.text || '').trim().replace(/^["“]|["”]$/g, '').slice(0, 1500);
        if (!reply) return;
        await sendHuman(acct, key, peer, reply, isGroup ? m.id : undefined);
        console.log(`[reply] পাঠানো হয়েছে → ${displayName(sender)}`);
        if (decision.notify) {
            await toSaved(acct, `ℹ️ ${displayName(sender)} জানতে চেয়েছিল এটা AI কি না — সত্যি বলা হয়েছে। চ্যাটটা দেখে নিও।`);
        }
    }

    async function ownerChat(acct, m, text, key) {
        if (busy.has(key)) return;
        busy.add(key);
        try {
            let h = ownerHist.get(key);
            if (!h) { h = []; ownerHist.set(key, h); }
            h.push({ role: 'user', content: text.slice(0, 1500) });
            while (h.length > 10) h.shift();
            const name = displayName(acct.me);
            const myAbout = await aboutOf(acct, 'me', `${acct.phone}:me`);
            const prof = ownerProfile(acct);
            const system = [
                `তুমি "Ishak Ai", ${name}-এর ব্যক্তিগত AI সহকারী। এখন ${name} নিজে Saved Messages-এ তোমার সাথে কথা বলছেন।`,
                'সংক্ষেপে, বন্ধুসুলভ বাংলায় (বা তিনি যে ভাষায় লেখেন) উত্তর দাও। তুমি নিজে থেকে অন্য কাউকে মেসেজ পাঠাতে পারো না।',
                `তিনি কমান্ড জানতে চাইলে বলো ${PREFIX}help লিখতে। অন্য AI/চরিত্রের নাম (Mahiru, Xrahat ইত্যাদি) বলবে না।`,
                `মালিকের তথ্য: ${name}` + (acct.me.username ? ` (@${acct.me.username})` : '') + (myAbout ? `; বায়ো: ${myAbout}` : '') + (prof ? `; পরিচয়: ${prof}` : '')
            ].join('\n');
            let reply;
            try { reply = await ai.ask({ system, messages: normalizeMessages(h), uid: key + '_owner' }); }
            catch (e) { h.pop(); await toSaved(acct, '❌ AI উত্তর দিতে পারেনি: ' + errCode(e)); return; }
            h.push({ role: 'assistant', content: reply.slice(0, 1500) });
            await toSaved(acct, reply);
        } finally { busy.delete(key); }
    }

    async function handleCommand(acct, m, text, key) {
        const body = text.slice(PREFIX.length).trim();
        const parts = body.split(/\s+/);
        const cmd = (parts.shift() || '').toLowerCase();
        const isAdmin = ADMIN_CMDS.has(cmd);
        if (!isAdmin && !CHAT_CMDS.has(cmd)) return false;
        const peer = await m.getInputChat().catch(() => null);
        try { await acct.client.deleteMessages(peer || m.chatId, [m.id], { revoke: true }); } catch { /* ignore */ }

        if (isAdmin && !accounts.isPrimary(acct)) {
            await toSaved(acct, '⛔ এই কমান্ড শুধু মূল (প্রাইমারি) অ্যাকাউন্ট থেকে চলে।');
            return true;
        }
        const isGroup = !!m.isGroup;
        const rest = body.replace(/^\S+\s*/, '');
        try {
            if (cmd === 'help') { await toSaved(acct, HELP); }
            else if (cmd === 'off') {
                state.off[key] = true; delete state.on[key]; saveState();
                await toSaved(acct, `🔕 এই চ্যাটে AI বন্ধ। (চ্যাট: ${m.chatId})`);
            } else if (cmd === 'on') {
                delete state.off[key]; if (isGroup) state.on[key] = true; saveState(); paused.delete(key);
                await toSaved(acct, `🔔 এই চ্যাটে AI চালু। (চ্যাট: ${m.chatId})`);
            } else if (cmd === 'status') {
                await toSaved(acct, `ℹ️ চ্যাট ${m.chatId}: AI ${enabled(key, isGroup) ? 'চালু' : 'বন্ধ'}\nপ্রোভাইডার: ${ai.providerNames().join(' → ') || 'নেই'}\nপ্রোফাইল: ${ownerProfile(acct) ? 'দেওয়া আছে' : 'দেওয়া নেই (' + PREFIX + 'profile দিয়ে দাও)'}`);
            } else if (cmd === 'profile') {
                if (rest) { state.profiles[acct.phone] = rest.slice(0, 1500); saveState(); await toSaved(acct, '✅ প্রোফাইল সেভ হয়েছে। AI এখন এটা জেনে উত্তর দেবে।'); }
                else await toSaved(acct, ownerProfile(acct) ? `📝 বর্তমান প্রোফাইল:\n${ownerProfile(acct)}` : `কোনো প্রোফাইল নেই। লেখো: ${PREFIX}profile আমি ... করি, ...`);
            } else if (cmd === 'say' || cmd === 'tell' || cmd === 'skip') {
                const mm = rest.match(/^#?(\d+)\s*([\s\S]*)$/);
                const p = mm && state.pending[mm[1]];
                if (!p || p.phone !== acct.phone) { await toSaved(acct, `❌ এই নম্বরের কোনো অপেক্ষমাণ প্রশ্ন নেই। ব্যবহার: ${PREFIX}${cmd} <নম্বর> ...`); return true; }
                if (cmd === 'skip') {
                    delete state.pending[mm[1]]; saveState();
                    await toSaved(acct, `⏭️ #${mm[1]} বাদ দেওয়া হলো।`); return true;
                }
                if (!mm[2].trim()) { await toSaved(acct, `❌ লেখা দাও: ${PREFIX}${cmd} ${mm[1]} <${cmd === 'say' ? 'উত্তর' : 'নির্দেশ'}>`); return true; }
                const target = await peerFor(acct, p.chatId);
                const tkey = `${acct.phone}:${p.chatId}`;
                let toSend = mm[2].trim();
                if (cmd === 'tell') {
                    const transcript = await loadTranscript(acct, target, p.text);
                    const senderEnt = await acct.client.getEntity(target).catch(() => null);
                    const system = await buildSystem(acct, senderEnt, 'text', mm[2].trim());
                    toSend = String(await ai.ask({ system, messages: transcript.length ? transcript : [{ role: 'user', content: p.text }], uid: tkey })).trim().replace(/^["“]|["”]$/g, '');
                }
                await sendHuman(acct, tkey, target, toSend, undefined);
                delete state.pending[mm[1]]; saveState();
                await toSaved(acct, `✅ #${mm[1]}-এ পাঠানো হয়েছে (${p.name}):\n${toSend.slice(0, 500)}`);
            } else if (cmd === 'bots') {
                const l = accounts.list();
                await toSaved(acct, l.length ? '👥 যুক্ত অ্যাকাউন্ট:\n' + l.map((a, i) => `${i + 1}. ${a.phone} — ${a.name}${a.primary ? ' (মূল)' : ''}`).join('\n') : 'কোনো অ্যাকাউন্ট নেই');
            } else if (cmd === 'addbot') {
                if (!parts[0]) { await toSaved(acct, `ব্যবহার: ${PREFIX}addbot 01XXXXXXXXX`); return true; }
                const r = await accounts.beginLogin(parts[0]);
                await toSaved(acct, `📨 ${r.phone}-এর টেলিগ্রামে লগইন কোড গেছে${r.viaApp ? ' (অ্যাপের "Telegram" চ্যাটে দেখো)' : ' (SMS-এ)'}।\nএখন লেখো:\n${PREFIX}code 1 2 3 4 5\n(সংখ্যা ফাঁক দিয়ে লেখো। কোড ১০ মিনিট চলে।)`);
            } else if (cmd === 'code') {
                const r = await accounts.submitCode('', parts.join(' '));
                if (r.need === 'password') await toSaved(acct, `🔐 ${r.phone}-এ ২-ধাপ পাসওয়ার্ড আছে। লেখো: ${PREFIX}pass <পাসওয়ার্ড>`);
                else await toSaved(acct, `✅ যুক্ত হয়েছে: ${r.phone}। এখন ওই অ্যাকাউন্টেও একই সিস্টেমে চলবে। ওই অ্যাকাউন্টের Saved Messages-এ ${PREFIX}profile দিয়ে তার পরিচয় লিখে দাও।`);
            } else if (cmd === 'pass') {
                const r = await accounts.submitPassword('', rest);
                await toSaved(acct, `✅ যুক্ত হয়েছে: ${r.phone}।`);
            } else if (cmd === 'delbot') {
                if (!parts[0]) { await toSaved(acct, `ব্যবহার: ${PREFIX}delbot 01XXXXXXXXX`); return true; }
                const p = await accounts.remove(parts[0]);
                await toSaved(acct, `🗑️ বাদ দেওয়া হয়েছে: ${p}`);
            }
        } catch (e) {
            await toSaved(acct, '❌ ' + errCode(e));
        }
        return true;
    }

    return async function onEvent(acct, event) {
        const m = event.message;
        if (!m) return;
        const text = String(m.message || '').trim();
        const chatId = String(m.chatId);
        const key = `${acct.phone}:${chatId}`;
        const isGroup = !!m.isGroup;
        const meId = String(acct.me.id);
        const dbg = (why) => { if (DEBUG) console.log(`[skip] ${why} | ${acct.phone} chat=${chatId}`); };
        // "from me" = outgoing flag OR sender is my own id (Saved Messages can arrive either way)
        const fromMe = !!m.out || String(m.senderId ?? '') === meId;
        const inSaved = !!m.isPrivate && chatId === meId;

        if (fromMe) {
            if (inSaved) {
                if (savedIds.has(`${acct.phone}:${m.id}`) || (savedSending.get(acct.phone) || 0) > 0) return; // the bot's own note
            } else {
                if (sentIds.has(`${key}:${m.id}`)) return;
                if ((sending.get(key) || 0) > 0) return;
            }
            if (text.startsWith(PREFIX) && await handleCommand(acct, m, text, key)) return;
            if (inSaved) {
                if (OWNER_CHAT && text && enabled(key, false)) await ownerChat(acct, m, text, key);
                return;
            }
            if (m.isPrivate && text && HANDOFF_MIN > 0) paused.set(key, Date.now() + HANDOFF_MIN * 60000);
            return;
        }

        if (!text) return dbg('খালি/মিডিয়া মেসেজ');
        if (!(m.isPrivate || isGroup)) return dbg('চ্যানেল');
        if (Date.now() / 1000 - Number(m.date || 0) > MAX_AGE_SEC) return dbg('পুরোনো মেসেজ');
        if (!enabled(key, isGroup)) return dbg('এই চ্যাটে AI বন্ধ');
        if ((paused.get(key) || 0) > Date.now()) return dbg('তুমি নিজে লিখেছ, AI অপেক্ষায়');

        const sender = await m.getSender().catch(() => null);
        if (!sender) return dbg('প্রেরক অজানা');
        if (sender.bot) return dbg('বট');
        const sid = String(sender.id);
        if (sid === '777000' || sid === meId) return dbg('টেলিগ্রাম সার্ভিস/নিজে');
        if (ONLY_CONTACTS && !sender.contact) return dbg('কন্টাক্ট নয়');

        if (isGroup) {
            const un = acct.me.username ? '@' + acct.me.username.toLowerCase() : '';
            if (!(m.mentioned || (un && text.toLowerCase().includes(un)))) return dbg('গ্রুপে মেনশন নেই');
        }

        const now = Date.now();
        if (now - (lastReply.get(key) || 0) < 2000) return dbg('খুব তাড়াতাড়ি');
        if (busy.has(key)) return dbg('আগের উত্তর তৈরি হচ্ছে');
        if (!underHourlyCap(key)) return dbg('ঘণ্টার সীমা');
        lastReply.set(key, now);
        busy.add(key);
        if (DEBUG) console.log(`[incoming] ${acct.phone} ← ${displayName(sender)}`);
        try { await autoReply(acct, m, text, key, isGroup, sender); }
        finally { busy.delete(key); }
    };
};
