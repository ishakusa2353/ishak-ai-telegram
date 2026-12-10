# Ishak Ai — Telegram

Powered By Ishak Nayeem.

## Variables (Railway)
- `TG_API_ID`, `TG_API_HASH` — from my.telegram.org
- `ADMIN_PASSWORD` — protects the web login page
- Optional: `PROFILE` (who you are / what you do), `GEMINI_API_KEY`, `GROQ_API_KEY`, `OPENROUTER_API_KEY`,
  `HANDOFF_MINUTES` (30), `HISTORY_LIMIT` (25), `ONLY_CONTACTS` (true/false), `HOLD_MESSAGE`, `AI_ORDER` (e.g. groq,gemini), `AI_TIMEOUT_MS` (30000), `DEFAULT_AI` (on/off), `GEMINI_MODEL`, `OWNER_CHAT` (on/off), `DEBUG` (1 = print why a message was skipped)
- Volume mounted at `/app/data` keeps logins across redeploys.

Commands are typed from your own account (see `.help` in Saved Messages).
