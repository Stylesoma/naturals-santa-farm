# Naturals Santa Catch Farm — Telegram Mini App + Bot

Free multi-account Naturals Rewards "Santa Catch" auto-farm running as a single Render Web Service.

- **Live Mini App / service**: https://naturals-santa-farm.onrender.com (health: `/api/health`)
- **Mini App** (`/`): open from the Telegram bot (`@natural345_bot`), link numbers via WhatsApp OTP, auto-start farming on add, hourly auto-farm at :01 IST.
- **Bot**: long polling (`bot.mjs`) with public `/start` / `/app` welcome + Mini App button and owner admin commands.
- **Persistence**: JSON state (linked accounts, farm state, bot offset, per-user profiles) is snapshotted every 3 s to Render Postgres (`state-sync.mjs`), because Render's free web service disk is ephemeral.

## Run locally

```powershell
npm install
$env:TELEGRAM_BOT_TOKEN='...'; $env:TELEGRAM_CHAT_ID='...'
node render-entry.mjs   # or run bot.mjs and webapp-server.mjs separately
```

## Deploy / re-host on Render (free)

1. Create a free Postgres (`naturals-santa-db`) and a free Node Web Service (`naturals-santa-farm`) from this repo (Blueprint `render.yaml` does both, or create them through the Render API/CLI with the same settings: plan `free`, region `singapore`, build `npm install --omit=dev`, start `node render-entry.mjs`, health check `/api/health`).
2. Set env vars: `NODE_VERSION=26.15.1`, `TELEGRAM_CHAT_ID=1766367374`, `TELEGRAM_SCHEDULER=on`, `BOT_USERNAME=natural345_bot`, `STATE_SYNC_MS=3000`, and the secrets `TELEGRAM_BOT_TOKEN` and `DATABASE_URL` (the Postgres internal connection string). `RENDER_EXTERNAL_URL` is used automatically as the public Mini App URL. `CAMPAIGN_END` is an optional hard cutoff (ISO date); leave it unset so the hourly scheduler keeps farming as long as the game reports `santa_catch.enabled: true` (the site stayed playable past the advertised 1 Jan 2027 end, so there is no fixed cutoff by default).
3. Optional first-boot seed: set `BOOTSTRAP_STATE_B64` (gzipped base64url snapshot of the local state, generated with `node render-bootstrap.mjs`). It is only applied when the `app_state` table is empty; afterwards Postgres is the source of truth. Remove the variable after the first successful boot if you don't want a stale fallback.
4. Keep the free service awake: `.github/workflows/keepalive.yml` pings `/api/health` every 5 minutes (two offset cron schedules), and `.github/workflows/keepalive-shift.yml` runs a ~21 h ping shift when manually dispatched (`gh workflow run keepalive-shift`). Render spins free web services down after 15 min without inbound traffic.
5. Free Postgres instances expire after 30 days — when the database expires, create a new free Postgres, update `DATABASE_URL` (and `BOOTSTRAP_STATE_B64` if you need to re-seed), and redeploy.

### Rebuild the deploy bundle

`render-prepare.mjs` copies the runtime-only file set (no `.env`, no accounts/state, secrets stripped) into `./render-deploy`, including extra files from `./deploy-extra` (the keepalive workflows live in `deploy-extra/.github/workflows/`). `publish-github.mjs` pushes `./render-deploy` to GitHub (`Stylesoma/naturals-santa-farm`) through the GitHub REST API — no local git needed.

```powershell
node render-bootstrap.mjs      # capture local state -> render-bootstrap.txt (BOOTSTRAP_STATE_B64)
node render-prepare.mjs        # rebuild ./render-deploy
node publish-github.mjs        # push to GitHub -> Render auto-deploys
```

## Files

- `render-entry.mjs` — starts `webapp-server.mjs` + `bot.mjs`, restores/flushes state.
- `state-sync.mjs` — Postgres snapshot/restore + bootstrap encode/decode.
- `webapp-server.mjs` — Mini App HTTP server + Telegram initData auth + hourly scheduler + per-user farm jobs.
- `bot.mjs` — Telegram bot.
- `farm.mjs`, `sim.mjs`, `rollout.mjs`, `beam.mjs`, `action.mjs`, `state.mjs`, `auth.mjs`, `accounts.mjs`, `lock.mjs`, `notify.mjs`, `user-store.mjs` — farmer + shared modules.
- `miniapp/index.html` — single-file Mini App UI.
- `render.yaml` — Blueprint (free web service + free Postgres, Singapore).
