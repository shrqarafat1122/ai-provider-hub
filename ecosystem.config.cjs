// PM2 process configuration for the production Express server.
// Start with: pm2 start ecosystem.config.cjs
//
// (.cjs is required: this repo uses "type": "module", so a .js ecosystem file
//  would be parsed as ESM and PM2 cannot consume ESM default exports.)
//
// Tips:
//   - `instances: 1` is the safe default (SSE/streaming works out of the box).
//     To scale horizontally, set `instances: N` AND `exec_mode: "cluster"` and
//     enable `ip_hash` in the Nginx upstream block (sticky connections so SSE
//     streams stay pinned to one worker).
//   - PM2 sends SIGINT and waits up to `kill_timeout` (must exceed the server's
//     graceful-shutdown grace period, default 30s).
module.exports = {
  apps: [
    {
      name: "ai-provider-hub",
      script: "dist-server/server.js",
      cwd: __dirname,
      interpreter: "node",
      instances: 1,
      exec_mode: "fork",
      autorestart: true,
      watch: false,
      max_memory_restart: "1G",
      kill_timeout: 35000,
      listen_timeout: 15000,
      time: true,
      env: {
        NODE_ENV: "production",
      },
      env_production: {
        NODE_ENV: "production",
      },
      out_file: "logs/pm2-out.log",
      error_file: "logs/pm2-error.log",
      merge_logs: true,
      log_date_format: "YYYY-MM-DD HH:mm:ss Z",
    },
  ],
};
