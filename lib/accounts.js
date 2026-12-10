'use strict';
const { TelegramClient, Api } = require('telegram');
const { StringSession } = require('telegram/sessions');
const { NewMessage } = require('telegram/events');
const store = require('./store');

const API_ID = Number(process.env.TG_API_ID);
const API_HASH = String(process.env.TG_API_HASH || '');
const PENDING_TTL_MS = 10 * 60 * 1000;

function normalizePhone(raw) {
    let d = String(raw || '').replace(/[^\d+]/g, '');
    if (d.startsWith('+')) return '+' + d.slice(1).replace(/\D/g, '');
    d = d.replace(/\D/g, '');
    if (/^01\d{9}$/.test(d)) return '+880' + d.slice(1); // Bangladesh local format
    if (d.startsWith('00')) return '+' + d.slice(2);
    return '+' + d;
}

function errCode(e) {
    return String(e?.errorMessage || e?.message || e || '');
}

function newClient(sessionString = '') {
    const client = new TelegramClient(new StringSession(sessionString), API_ID, API_HASH, {
        connectionRetries: 10,
        retryDelay: 2000,
        autoReconnect: true,
        deviceModel: 'Ishak Ai',
        appVersion: '1.0'
    });
    try { client.setLogLevel('error'); } catch { /* older versions */ }
    return client;
}

class Accounts {
    constructor() {
        const saved = store.load('accounts.json', { primary: '', sessions: {} });
        this.primary = saved.primary || '';
        this.sessions = saved.sessions || {};
        this.live = new Map();     // phone -> { phone, client, me }
        this.pending = new Map();  // phone -> { client, phoneCodeHash, stage, timer }
        this.lastPending = '';
        this.onMessage = null;
        this.onAdded = null; // called after a NEW account logs in (not on boot)
    }

    persist() {
        store.save('accounts.json', { primary: this.primary, sessions: this.sessions }, 0o600);
    }

    list() {
        return [...this.live.values()].map((a) => ({
            phone: a.phone,
            name: [a.me.firstName, a.me.lastName].filter(Boolean).join(' ') || a.me.username || String(a.me.id),
            primary: a.phone === this.primary
        }));
    }

    isPrimary(acct) { return acct.phone === this.primary; }

    async start(phone, sessionString) {
        if (this.live.has(phone)) return this.live.get(phone);
        const client = newClient(sessionString);
        await client.connect();
        if (!(await client.checkAuthorization())) {
            try { await client.disconnect(); } catch { /* ignore */ }
            throw new Error('সেশন অকার্যকর — আবার লগইন করো');
        }
        const me = await client.getMe();
        const realPhone = me.phone ? '+' + String(me.phone).replace(/\D/g, '') : phone;
        const acct = { phone: realPhone, client, me };
        this.live.set(realPhone, acct);
        client.addEventHandler((ev) => {
            if (this.onMessage) this.onMessage(acct, ev).catch((e) => console.warn('[handler]', errCode(e)));
        }, new NewMessage({}));
        if (!this.sessions[realPhone] || this.sessions[realPhone] !== client.session.save()) {
            this.sessions[realPhone] = client.session.save();
        }
        if (!this.primary) this.primary = realPhone;
        this.persist();
        console.log(`[accounts] চালু: ${realPhone} (${acct.me.firstName || ''})`);
        return acct;
    }

    async bootAll() {
        // TG_SESSION env = optional ready-made string session (first/primary account)
        if (process.env.TG_SESSION && !Object.keys(this.sessions).length) {
            try { await this.start('+unknown', process.env.TG_SESSION.trim()); }
            catch (e) { console.warn('[accounts] TG_SESSION ব্যর্থ:', errCode(e)); }
        }
        for (const [phone, s] of Object.entries(this.sessions)) {
            try { await this.start(phone, s); }
            catch (e) { console.warn(`[accounts] ${phone} চালু হয়নি:`, errCode(e)); }
        }
    }

    // ---------- login flow (used by .addbot and the web page) ----------
    async beginLogin(rawPhone) {
        if (!API_ID || !API_HASH) throw new Error('TG_API_ID / TG_API_HASH সেট নেই');
        const phone = normalizePhone(rawPhone);
        if (phone.length < 8) throw new Error('নম্বর ঠিক নয়');
        if (this.live.has(phone)) throw new Error('এই নম্বর আগেই যুক্ত আছে');
        this.dropPending(phone);
        const client = newClient('');
        await client.connect();
        let sent;
        try {
            sent = await client.sendCode({ apiId: API_ID, apiHash: API_HASH }, phone);
        } catch (e) {
            try { await client.disconnect(); } catch { /* ignore */ }
            throw new Error('কোড পাঠানো যায়নি: ' + errCode(e));
        }
        const timer = setTimeout(() => this.dropPending(phone), PENDING_TTL_MS);
        if (timer.unref) timer.unref();
        this.pending.set(phone, { client, phoneCodeHash: sent.phoneCodeHash, stage: 'code', timer });
        this.lastPending = phone;
        return { phone, viaApp: !!sent.isCodeViaApp };
    }

    dropPending(phone) {
        const p = this.pending.get(phone);
        if (!p) return;
        clearTimeout(p.timer);
        this.pending.delete(phone);
        p.client.disconnect().catch(() => {});
    }

    async submitCode(rawPhone, code) {
        const phone = rawPhone ? normalizePhone(rawPhone) : this.lastPending;
        const p = this.pending.get(phone);
        if (!p) throw new Error('কোনো অপেক্ষমাণ লগইন নেই (মেয়াদ শেষ?) — আবার শুরু করো');
        const phoneCode = String(code || '').replace(/\D/g, '');
        if (!phoneCode) throw new Error('কোড খালি');
        try {
            await p.client.invoke(new Api.auth.SignIn({ phoneNumber: phone, phoneCodeHash: p.phoneCodeHash, phoneCode }));
        } catch (e) {
            const c = errCode(e);
            console.log(`[login] ${phone} কোড-যাচাই ফলাফল: ${c}`);
            if (c.includes('SESSION_PASSWORD_NEEDED')) { p.stage = 'password'; return { phone, need: 'password' }; }
            if (c.includes('PHONE_CODE_INVALID')) throw new Error('কোড ভুল — আবার দাও');
            if (c.includes('PHONE_CODE_EXPIRED')) { this.dropPending(phone); throw new Error('কোডের মেয়াদ শেষ — নতুন করে শুরু করো'); }
            throw new Error('লগইন ব্যর্থ: ' + c);
        }
        return { phone, me: await this.finish(phone) };
    }

    async submitPassword(rawPhone, password) {
        const phone = rawPhone ? normalizePhone(rawPhone) : this.lastPending;
        const p = this.pending.get(phone);
        if (!p || p.stage !== 'password') throw new Error('এখন পাসওয়ার্ড লাগছে না');
        let inner = null;
        try {
            await p.client.signInWithPassword(
                { apiId: API_ID, apiHash: API_HASH },
                { password: async () => String(password), onError: async (e) => { inner = e; return true; } }
            );
        } catch (e) {
            const c = errCode(inner || e);
            if (c.includes('PASSWORD_HASH_INVALID')) throw new Error('২-ধাপ পাসওয়ার্ড ভুল');
            throw new Error('লগইন ব্যর্থ: ' + c);
        }
        return { phone, me: await this.finish(phone) };
    }

    async finish(phone) {
        const p = this.pending.get(phone);
        clearTimeout(p.timer);
        this.pending.delete(phone);
        const sessionString = p.client.session.save();
        try { await p.client.disconnect(); } catch { /* ignore */ }
        const acct = await this.start(phone, sessionString);
        this.sessions[acct.phone] = sessionString;
        this.persist();
        console.log(`[login] সফল → ${acct.phone}`);
        if (this.onAdded) { try { await this.onAdded(acct); } catch (e) { console.warn('[onAdded]', errCode(e)); } }
        return acct;
    }

    async remove(rawPhone) {
        const phone = normalizePhone(rawPhone);
        const a = this.live.get(phone);
        if (!a && !this.sessions[phone]) throw new Error('এই নম্বর যুক্ত নেই');
        if (phone === this.primary) throw new Error('প্রাইমারি (মূল) অ্যাকাউন্ট বাদ দেওয়া যায় না');
        if (a) {
            try { await a.client.invoke(new Api.auth.LogOut()); } catch { /* ignore */ }
            try { await a.client.disconnect(); } catch { /* ignore */ }
            this.live.delete(phone);
        }
        delete this.sessions[phone];
        this.persist();
        return phone;
    }
}

module.exports = { Accounts, normalizePhone, errCode };
