'use strict';
/**
 * Ishak Ai — Telegram personal AI assistant (userbot). Powered By Ishak Nayeem.
 * Runs on your own Telegram account(s): auto-replies to private chats, per-chat .off / .on,
 * and .addbot to attach more accounts.
 */
if (!process.env.TG_API_ID || !process.env.TG_API_HASH) {
    console.error('❌ TG_API_ID এবং TG_API_HASH দিতে হবে (my.telegram.org → API development tools)।');
    process.exit(1);
}

const { Accounts } = require('./lib/accounts');
const makeHandler = require('./lib/handler');
const { startWeb } = require('./lib/web');
const ai = require('./lib/ai');

// GramJS prints a harmless "TIMEOUT" from its update keep-alive loop every ~40s; hide only that noise.
const _origErr = console.error;
console.error = (...a) => {
    const s = a.map((x) => (x && x.stack) || String(x)).join(' ');
    if (/TIMEOUT/.test(s) && /updates\.js/.test(s)) return;
    _origErr(...a);
};

process.on('unhandledRejection', (e) => console.warn('[unhandledRejection]', e && (e.errorMessage || e.message || e)));
process.on('uncaughtException', (e) => console.warn('[uncaughtException]', e && (e.errorMessage || e.message || e)));

(async () => {
    console.log('✦ Ishak Ai (Telegram) — Powered By Ishak Nayeem');
    console.log('AI প্রোভাইডার:', ai.providerNames().join(' → ') || 'নেই');
    const accounts = new Accounts();
    accounts.onMessage = makeHandler({ accounts });
    startWeb(accounts);
    await accounts.bootAll();
    if (!accounts.live.size) {
        console.log('কোনো অ্যাকাউন্ট লগইন নেই — ব্রাউজারে সার্ভিসের পাবলিক ডোমেইন খুলে লগইন করো (ADMIN_PASSWORD লাগবে)।');
    }
})();
