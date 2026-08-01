# Deployment — Ubuntu VPS (Node.js + PM2 + Nginx + HTTPS)

AI Provider Hub is now a single Express.js server (`server/`) that replaces the
old Vercel serverless functions. It serves the built React frontend, all API
endpoints (`/api/*`), the OpenAI-compatible gateway (`/api/v1` and `/v1`), SSE
streaming, and file uploads — one process, one origin.

This document is the production runbook. Everything below was verified against
Node 22 on Ubuntu.

## Requirements

- Ubuntu 20.04+ / 22.04+ / 24.04+
- Node.js **22+**
- PM2
- Nginx
- A domain name pointed at your server (for HTTPS)

## 1. Install system packages

```bash
# Node 22 (NodeSource)
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs

# PM2 (global)
sudo npm install -g pm2

# Nginx
sudo apt-get install -y nginx
```

Verify: `node -v` (>= 22), `pm2 -v`, `nginx -v`.

## 2. Clone / upload the code

```bash
cd /opt
sudo git clone <your-repo-url> ai-provider-hub
sudo chown -R $USER:$USER ai-provider-hub
cd ai-provider-hub
```

## 3. Configure environment

```bash
cp .env.example .env
nano .env   # fill in Firebase vars + tune server vars (PORT=3000, etc.)
```

Required:
- `VITE_FIREBASE_*` — Firebase web SDK config (baked into the frontend build).
- `FIREBASE_SERVICE_ACCOUNT` — the full service-account JSON on one line.

Recommended defaults (already set in `.env.example`):
- `PORT=3000` — Nginx proxies to this.
- `TRUST_PROXY=true` — required behind Nginx so rate limiting sees real IPs.

## 4. Install + build

```bash
npm install
npm run build:all
```

- `npm run build` → frontend to `dist/` (Vite).
- `npm run build:server` → server to `dist-server/` (tsc, native ESM).
- `npm start` → `node dist-server/server.js` (for a quick smoke test).

## 5. Start with PM2

```bash
pm2 start ecosystem.config.cjs
pm2 save
pm2 startup   # prints a sudo command — run it to auto-start on reboot
```

Notes:
- The config file is `.cjs` because this repo uses `"type": "module"`; a `.js`
  ecosystem file would be parsed as ESM and PM2 cannot consume it.
- `kill_timeout: 35000` (> server `GRACE_SHUTDOWN_MS`) lets streams drain on
  restart. Reload with `pm2 reload ai-provider-hub`.
- To scale: set `instances: N` + `exec_mode: "cluster"` in the ecosystem file
  and enable `ip_hash` in the Nginx `upstream` block (see below) so SSE streams
  stay pinned to one worker.

Useful PM2 commands:

```bash
pm2 logs ai-provider-hub
pm2 monit
pm2 restart ai-provider-hub
pm2 reload ai-provider-hub
```

## 6. Nginx reverse proxy + HTTPS

```bash
sudo cp deploy/nginx.conf /etc/nginx/sites-available/ai-provider-hub
sudo ln -sf /etc/nginx/sites-available/ai-provider-hub /etc/nginx/sites-enabled/
# Remove the default site if it conflicts:
sudo rm /etc/nginx/sites-enabled/default
sudo nginx -t
sudo systemctl reload nginx
```

Replace every `your-domain.com` in `deploy/nginx.conf` with your real domain,
then get a Let's Encrypt certificate:

```bash
sudo apt-get install -y certbot python3-certbot-nginx
sudo certbot --nginx -d your-domain.com -d www.your-domain.com
sudo certbot renew --dry-run
```

The Nginx config already:
- Redirects HTTP → HTTPS.
- Proxies everything to `127.0.0.1:3000`.
- Disables buffering + sets long timeouts for SSE / streaming endpoints.
- Sets HSTS, SSL hardening, and a coarse per-IP rate limit.

## 7. Verify

```bash
curl -s https://your-domain.com/health        # {"status":"ok",...}
curl -s https://your-domain.com/ready         # 200 when Firebase reachable
curl -s https://your-domain.com/api/ping      # {"ok":true,"at":"api/ping"}
curl -s https://your-domain.com/v1/models \
  -H "Authorization: Bearer ah-…"             # gateway model list
```

Streaming smoke test (should stream `data: …` lines):

```bash
curl -N https://your-domain.com/v1/chat/completions \
  -H "Authorization: Bearer ah-…" \
  -H "Content-Type: application/json" \
  -d '{"model":"<your-model>","messages":[{"role":"user","content":"hi"}],"stream":true}'
```

## Architecture

```
Browser / OpenAI SDK / Claude Desktop
          │  HTTPS (443)
          ▼
        Nginx ── SSL termination, proxy_pass → http://127.0.0.1:3000
          │
          ▼
   Express server (PM2, dist-server/server.js)
      ├── /health, /ready            liveness / readiness probes
      ├── /api/ping                  ping
      ├── /api/proxy/:provider/*     browser proxy (OpenAI/Anthropic/Google/custom)
      ├── /api/v1/*  and  /v1/*      OpenAI-compatible gateway (ah- keys)
      ├── /api/data                  per-user KV (Firebase ID token auth)
      ├── /api/keys                  gateway key management
      ├── /api/upload + /uploads/*   multer uploads
      ├── /assets, static files      built frontend (dist/)
      └── SPA fallback → index.html
```

Key files:

```
server/
├── server.ts            entry: HTTP server, keep-alive/SSE tuning, graceful shutdown
├── app.ts               Express app: middleware + routes + static + SPA fallback
├── routes/              /api/proxy, /api/v1 (+ /v1), /api/data, /api/keys,
│                        /api/ping, /api/upload, /health + /ready
├── middleware/          helmet, cors, compression, morgan, rate-limit, error handler
├── providers/           proxy core + Google translation
├── utils/               CoreRequest/CoreResponse adapter (shared with Vite dev)
├── config/              env config + provider constants
├── services/            Firebase admin, KV, api-keys, auth, gateway core, routing
└── uploads/             multer upload destination (gitignored)
ecosystem.config.cjs     PM2 process config
deploy/nginx.conf        Nginx site config (SSL-ready)
```

## Dev mode (unchanged)

```bash
npm install
npm run dev       # Vite dev server serves the app + the same API via middleware
```

## Updating

```bash
cd /opt/ai-provider-hub
git pull
npm install
npm run build:all
pm2 reload ai-provider-hub
```

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `/ready` returns 503 | `FIREBASE_SERVICE_ACCOUNT` missing/invalid in `.env`; server restarted after `.env` change? (`pm2 restart`) |
| 429 Too many requests | Adjust `RATE_LIMIT_*` in `.env`, or the `limit_req` block in `deploy/nginx.conf` |
| SSE stops mid-stream | Check `proxy_buffering off` present in Nginx; Node `proxy_read_timeout` covers 1h |
| 502 from Nginx | Server down — check `pm2 status` / `pm2 logs ai-provider-hub`; confirm `PORT` matches Nginx `proxy_pass` |
| HTTP pages | `certbot renew` failed; run `sudo certbot --nginx` again |
