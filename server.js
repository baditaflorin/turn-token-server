'use strict';

// Zero dependencies — pure Node.js built-ins only.

const http = require('http');
const crypto = require('crypto');

// ── Config ────────────────────────────────────────────────────────────────────

const SECRET = process.env.TURN_SECRET;
if (!SECRET) {
  console.error('FATAL: TURN_SECRET environment variable is required');
  process.exit(1);
}

const TTL         = parseInt(process.env.TURN_TTL        ?? '3600', 10);
const PORT        = parseInt(process.env.PORT            ?? '3000', 10);
const URIS        = (process.env.TURN_URIS              ?? '').split(',').filter(Boolean);
const ORIGINS     = (process.env.ALLOWED_ORIGINS        ?? '*').split(',').map(s => s.trim()).filter(Boolean);
const API_KEY     = process.env.API_KEY                 ?? '';

// ── HMAC credential generation ────────────────────────────────────────────────
//
// coturn's "use-auth-secret" mode:
//   username = unix timestamp when the credential expires
//   password = base64( HMAC-SHA1( TURN_SECRET, username ) )
//
// The secret never leaves this server. Clients get a token that expires.

function generateCredentials() {
  const username = String(Math.floor(Date.now() / 1000) + TTL);
  const password = crypto.createHmac('sha1', SECRET).update(username).digest('base64');
  return { username, password, ttl: TTL, uris: URIS };
}

// ── HTTP server ───────────────────────────────────────────────────────────────

function allowedOrigin(requestOrigin) {
  if (!requestOrigin) return ORIGINS.includes('*') ? '*' : null;
  if (ORIGINS.includes('*')) return requestOrigin;
  return ORIGINS.includes(requestOrigin) ? requestOrigin : null;
}

const server = http.createServer((req, res) => {
  const { pathname } = new URL(req.url, 'http://localhost');

  // Health check endpoint — no CORS or auth required
  if (pathname === '/health') {
    res.setHeader('Content-Type', 'application/json');
    res.writeHead(200);
    res.end(JSON.stringify({ status: 'ok' }));
    return;
  }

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

  // Block requests from disallowed origins (browser fetch)
  if (!origin && ORIGINS[0] !== '*') {
    res.writeHead(403);
    res.end(JSON.stringify({ error: 'origin not allowed' }));
    return;
  }

  // Optional bearer token — set API_KEY to require it
  if (API_KEY) {
    const auth = req.headers.authorization ?? '';
    if (auth !== `Bearer ${API_KEY}`) {
      res.writeHead(401);
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
  }

  if (pathname !== '/credentials' && pathname !== '/') {
    res.writeHead(404);
    res.end(JSON.stringify({ error: 'not found' }));
    return;
  }

  const creds = generateCredentials();
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  res.writeHead(200);
  res.end(JSON.stringify(creds));
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`turn-token-server  port=${PORT}  ttl=${TTL}s`);
  console.log(`uris:    ${URIS.join(', ') || '(none — set TURN_URIS)'}`);
  console.log(`origins: ${ORIGINS.join(', ')}`);
  console.log(`api key: ${API_KEY ? 'required' : 'not set (open endpoint)'}`);
});
