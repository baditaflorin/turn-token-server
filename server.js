'use strict';

// ─────────────────────────────────────────────────────────────────────────────
//  turn-token-server
//
//  Issues time-limited HMAC TURN credentials. Zero npm dependencies.
//  Pure Node.js built-ins (http, crypto). ~200 lines.
//
//  Pairs with:
//    • coturn-hetzner       https://github.com/baditaflorin/coturn-hetzner
//    • signaling-server     https://github.com/baditaflorin/signaling-server
//    • anon-conf-poll       https://github.com/baditaflorin/anon-conf-poll
//
//  Endpoints:
//    GET /credentials   → fresh HMAC credentials (CORS-gated, optional API key)
//    GET /health        → liveness probe (no auth)
//    GET /metrics       → Prometheus exposition (no auth — restrict via nginx)
//    GET /              → banner
// ─────────────────────────────────────────────────────────────────────────────

const http   = require('http');
const crypto = require('crypto');

// ── Config ───────────────────────────────────────────────────────────────────
const SECRET = process.env.TURN_SECRET;
if (!SECRET) {
  console.error(JSON.stringify({ level: 'error', msg: 'FATAL: TURN_SECRET environment variable is required' }));
  process.exit(1);
}
const TTL       = parseInt(process.env.TURN_TTL ?? '3600', 10);
const PORT      = parseInt(process.env.PORT     ?? '3000', 10);
const HOST      = process.env.HOST              ?? '0.0.0.0';
const URIS      = (process.env.TURN_URIS        ?? '').split(',').filter(Boolean);
const ORIGINS   = (process.env.ALLOWED_ORIGINS  ?? '*').split(',').map(s => s.trim()).filter(Boolean);
const API_KEY   = process.env.API_KEY           ?? '';
const LOG_LEVEL = (process.env.LOG_LEVEL        ?? 'info').toLowerCase();

const startTime = Date.now();

// ── Metrics ──────────────────────────────────────────────────────────────────
const metrics = {
  credentialsIssuedTotal: 0,
  credentialsDeniedTotal: { origin: 0, apikey: 0, method: 0 },
  healthChecksTotal: 0,
  metricsScrapesTotal: 0,
  requestsTotal: 0,
  errorsTotal: 0,
};

// ── Logging ──────────────────────────────────────────────────────────────────
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const levelThreshold = LEVELS[LOG_LEVEL] ?? LEVELS.info;
function log(level, msg, extra = {}) {
  if ((LEVELS[level] ?? 0) < levelThreshold) return;
  const line = JSON.stringify({ ts: new Date().toISOString(), level, msg, ...extra });
  if (level === 'error') console.error(line); else console.log(line);
}

// ── HMAC credential generation (coturn use-auth-secret mode) ─────────────────
//   username = unix_timestamp_of_expiry
//   password = base64(HMAC-SHA1(TURN_SECRET, username))
function generateCredentials() {
  const username = String(Math.floor(Date.now() / 1000) + TTL);
  const password = crypto.createHmac('sha1', SECRET).update(username).digest('base64');
  return { username, password, ttl: TTL, uris: URIS };
}

// ── CORS helpers ─────────────────────────────────────────────────────────────
function allowedOrigin(requestOrigin) {
  if (!requestOrigin) return ORIGINS.includes('*') ? '*' : null;
  if (ORIGINS.includes('*')) return requestOrigin;
  return ORIGINS.includes(requestOrigin) ? requestOrigin : null;
}

// ── Prometheus exposition ────────────────────────────────────────────────────
function renderPrometheus() {
  const m = metrics;
  return [
    '# HELP turn_token_credentials_issued_total Total successful /credentials responses',
    '# TYPE turn_token_credentials_issued_total counter',
    `turn_token_credentials_issued_total ${m.credentialsIssuedTotal}`,
    '# HELP turn_token_credentials_denied_total /credentials requests rejected',
    '# TYPE turn_token_credentials_denied_total counter',
    `turn_token_credentials_denied_total{reason="origin"}  ${m.credentialsDeniedTotal.origin}`,
    `turn_token_credentials_denied_total{reason="api_key"} ${m.credentialsDeniedTotal.apikey}`,
    `turn_token_credentials_denied_total{reason="method"}  ${m.credentialsDeniedTotal.method}`,
    '# HELP turn_token_health_checks_total /health probes received',
    '# TYPE turn_token_health_checks_total counter',
    `turn_token_health_checks_total ${m.healthChecksTotal}`,
    '# HELP turn_token_metrics_scrapes_total /metrics scrapes received',
    '# TYPE turn_token_metrics_scrapes_total counter',
    `turn_token_metrics_scrapes_total ${m.metricsScrapesTotal}`,
    '# HELP turn_token_requests_total Total HTTP requests received',
    '# TYPE turn_token_requests_total counter',
    `turn_token_requests_total ${m.requestsTotal}`,
    '# HELP turn_token_errors_total Internal errors',
    '# TYPE turn_token_errors_total counter',
    `turn_token_errors_total ${m.errorsTotal}`,
    '# HELP turn_token_ttl_seconds Configured credential TTL',
    '# TYPE turn_token_ttl_seconds gauge',
    `turn_token_ttl_seconds ${TTL}`,
    '# HELP turn_token_uptime_seconds Seconds since server start',
    '# TYPE turn_token_uptime_seconds counter',
    `turn_token_uptime_seconds ${Math.round((Date.now() - startTime) / 1000)}`,
    '',
  ].join('\n');
}

// ── HTTP server ──────────────────────────────────────────────────────────────
const server = http.createServer((req, res) => {
  metrics.requestsTotal++;

  let pathname = '/';
  try { pathname = new URL(req.url, 'http://localhost').pathname; } catch {}

  // ── /health (no CORS, no auth) ─────────────────────────────────────────────
  if (pathname === '/health' || pathname === '/healthz') {
    metrics.healthChecksTotal++;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      status: 'ok',
      uptime_seconds: Math.round((Date.now() - startTime) / 1000),
      ttl: TTL,
      uris_configured: URIS.length,
    }));
    return;
  }

  // ── /metrics (no CORS, restrict via nginx) ─────────────────────────────────
  if (pathname === '/metrics') {
    metrics.metricsScrapesTotal++;
    res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4' });
    res.end(renderPrometheus());
    return;
  }

  // ── CORS headers for browser-facing endpoints ──────────────────────────────
  const origin = allowedOrigin(req.headers.origin ?? '');
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  if (req.method !== 'GET') {
    metrics.credentialsDeniedTotal.method++;
    res.writeHead(405, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'method not allowed' }));
    return;
  }

  // Block requests from disallowed origins (browser fetch)
  if (!origin && ORIGINS[0] !== '*') {
    metrics.credentialsDeniedTotal.origin++;
    log('warn', 'origin-denied', { origin: req.headers.origin ?? null });
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'origin not allowed' }));
    return;
  }

  // Optional bearer token
  if (API_KEY) {
    const auth = req.headers.authorization ?? '';
    if (auth !== `Bearer ${API_KEY}`) {
      metrics.credentialsDeniedTotal.apikey++;
      log('warn', 'apikey-denied', {});
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
  }

  if (pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(`turn-token-server
GET /credentials  - issue fresh HMAC TURN credentials
GET /health       - liveness + summary
GET /metrics      - Prometheus exposition
Source: https://github.com/baditaflorin/turn-token-server
`);
    return;
  }

  if (pathname !== '/credentials') {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
    return;
  }

  // ── Issue credentials ──────────────────────────────────────────────────────
  try {
    const creds = generateCredentials();
    metrics.credentialsIssuedTotal++;
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'no-store');
    res.writeHead(200);
    res.end(JSON.stringify(creds));
  } catch (err) {
    metrics.errorsTotal++;
    log('error', 'credentials-error', { err: err.message });
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'internal error' }));
  }
});

// ── Graceful shutdown ────────────────────────────────────────────────────────
function shutdown(signal) {
  log('info', 'shutdown', { signal });
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 5000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT',  () => shutdown('SIGINT'));

server.listen(PORT, HOST, () => {
  log('info', 'listen', {
    host: HOST,
    port: PORT,
    ttl_seconds: TTL,
    uris: URIS,
    origins: ORIGINS,
    api_key_required: !!API_KEY,
  });
});
