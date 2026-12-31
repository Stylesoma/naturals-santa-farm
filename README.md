# Naturals Santa Catch Farm — Telegram Mini App + Bot

Free multi-account Naturals Rewards "Santa Catch" auto-farm running as a single Render Web Service.

- **Mini App** (`/`): open from the Telegram bot (`@natural345_bot`), link numbers via WhatsApp OTP, auto-start farming on add, hourly auto-farm at :01 IST.
- **Bot**: long polling (`bot.mjs`) with public `/start` / `/app` welcome + Mini App button and owner admin commands.
- **Persistence**: JSON state (linked accounts, farm state, bot offset, per-user profiles) is snapshotted every 3 s to Render Postgres (`state-sync.mjs`), because Render's free web service disk is ephemeral.

## Run locally

```powershell
npm install
$env:TELEGRAM_BOT_TOKEN='...'; $env:TELEGRAM_CHAT_ID='...'
node render-entry.mjs   # or run bot.mjs and webapp-server.mjs separately
```

## Deploy on Render

1. Create a free Postgres (`naturals-santa-db`) and a free Node Web Service from this repo (Blueprint `render.yaml` does both).
2. Set secret env vars: `TELEGRAM_BOT_TOKEN`, and `BOOTSTRAP_STATE_B64` (gzipped base64url snapshot of the existing state; optional — only needed to seed a fresh database).
3. `DATABASE_URL` is wired from the database; `RENDER_EXTERNAL_URL` is used automatically as the public Mini App URL.
4. Keep the free service awake with an external monitor (e.g. UptimeRobot every 5 min) hitting `/api/health`; Render spins down free web services after 15 min without inbound traffic.

## Files

- `render-entry.mjs` — starts `webapp-server.mjs` + `bot.mjs`, restores/flushes state.
- `state-sync.mjs` — Postgres snapshot/restore + bootstrap encode/decode.
- `webapp-server.mjs` — Mini App HTTP server + Telegram initData auth + hourly scheduler + per-user farm jobs.
- `bot.mjs` — Telegram bot.
- `farm.mjs`, `sim.mjs`, `rollout.mjs`, `beam.mjs`, `action.mjs`, `state.mjs`, `auth.mjs`, `accounts.mjs`, `lock.mjs`, `notify.mjs`, `user-store.mjs` — farmer + shared modules.
- `miniapp/index.html` — single-file Mini App UI.
- `render.yaml` — Blueprint (free web service + free Postgres, Singapore).
