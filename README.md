# turn-token-server

Tiny Node.js server (zero npm dependencies) that hands out time-limited HMAC-SHA1 TURN credentials. The shared secret never reaches the browser — only expiring tokens do.

## Where this fits

This service is one of three independently-deployable pieces that together give you a self-hosted WebRTC infrastructure:

| Repo | Role | Listens on |
|---|---|---|
| **turn-token-server** (this) | Issues HMAC TURN credentials to browsers | `:3000/credentials` |
| [coturn-hetzner](https://github.com/baditaflorin/coturn-hetzner) | TURN relay (the actual UDP/TCP relay) | `:3478` UDP/TCP + `:49152-65535` UDP relay range |
| [signaling-server](https://github.com/baditaflorin/signaling-server) | y-webrtc compatible WebSocket signaling | `:4444` ws |

Example consumer: [anon-conf-poll](https://github.com/baditaflorin/anon-conf-poll).

Any of these can be hosted independently. They communicate **only through the browser** — coturn validates the HMAC computed against the same `TURN_SECRET` as this server, and signaling doesn't know about either. No backend RPC, no shared database.

---

## Why this exists

Static TURN credentials (user:pass in your frontend JS) can be extracted by anyone and abused to relay arbitrary traffic through your server at your cost.

This server fixes that:

```
Browser                   turn-token-server          coturn
  |                              |                      |
  |-- GET /credentials --------> |                      |
  |<- { username, password } --- |                      |
  |      (expires in 1h)         |                      |
  |                              |                      |
  |-- WebRTC TURN request -----------------------> |
  |      coturn validates HMAC, allows if not expired   |
```

The `TURN_SECRET` is only ever on your servers. A leaked credential is useless after its TTL.

## How coturn HMAC auth works

```
username = unix_timestamp_when_credential_expires
password = base64( HMAC-SHA1( TURN_SECRET, username ) )
```

coturn recomputes this on every connection attempt. No database, no state.

---

## Endpoints

| Path | Auth | Purpose |
|---|---|---|
| `GET /credentials` | CORS allowlist + optional Bearer | Returns `{username, password, ttl, uris}` |
| `GET /health`      | none                              | Liveness probe — `{status, uptime_seconds, ttl, uris_configured}` |
| `GET /metrics`     | none (restrict via nginx)         | Prometheus exposition |
| `GET /`            | none                              | Plain-text banner |

### `GET /credentials` — sample response

```json
{
  "username": "1735000000",
  "password": "base64encodedhmac==",
  "ttl": 3600,
  "uris": ["turn:turn.example.com:3478", "turns:turn.example.com:5349"]
}
```

With an API key set:

```sh
curl -H "Authorization: Bearer your-api-key" https://turn.example.com/credentials
```

### `GET /metrics`

```
turn_token_credentials_issued_total       counter
turn_token_credentials_denied_total{reason="origin|api_key|method"} counter
turn_token_health_checks_total            counter
turn_token_metrics_scrapes_total          counter
turn_token_requests_total                 counter
turn_token_errors_total                   counter
turn_token_ttl_seconds                    gauge
turn_token_uptime_seconds                 counter
```

Prometheus scrape config:

```yaml
scrape_configs:
  - job_name: turn-token-server
    static_configs:
      - targets: ['turn.example.com']
    metrics_path: /metrics
    scheme: https
```

---

## Deploy from zero

```sh
# 1. SSH to a Docker host
ssh root@your-server

# 2. Clone + configure
git clone https://github.com/baditaflorin/turn-token-server.git
cd turn-token-server
cp .env.example .env
nano .env
```

Generate a strong secret (must match coturn's `static-auth-secret`):

```sh
make secret   # prints a random hex-32 string
```

Put it in `.env`:

```env
TURN_SECRET=<output from make secret>
TURN_URIS=turn:turn.example.com:3478,turns:turn.example.com:5349
ALLOWED_ORIGINS=https://yourapp.example.com
API_KEY=                    # leave empty or set a bearer token
```

Start it:

```sh
make up
make test   # should print a JSON credential object
```

### Front with TLS

The server binds to `127.0.0.1:3000`. See `nginx.example.conf` in this repo for a complete TLS-terminated reverse proxy config (Let's Encrypt-compatible). Or use Caddy:

```caddyfile
turn.example.com {
    reverse_proxy /credentials localhost:3000
    reverse_proxy /health      localhost:3000
    @prometheus_scraper remote_ip 10.0.0.5
    reverse_proxy /metrics localhost:3000 {
        @prometheus_scraper
    }
}
```

### Configure coturn to use HMAC mode

In your coturn config (or docker-compose `command:`):

```
use-auth-secret
static-auth-secret=<same value as TURN_SECRET>
```

The full coturn docker-compose lives in [coturn-hetzner](https://github.com/baditaflorin/coturn-hetzner). The relevant command snippet:

```yaml
command: >
  -n
  --listening-port=3478
  --fingerprint
  --use-auth-secret
  --static-auth-secret=${TURN_SECRET}
  --realm=${TURN_DOMAIN}
  --external-ip=${SERVER_IP}
  --min-port=49152
  --max-port=65535
  --no-multicast-peers
  --no-cli
  --log-file=stdout
  --prometheus
```

`--prometheus` exposes coturn's own metrics on `:9641`. See coturn-hetzner's README for scraping it.

---

## Use in a browser client

Instead of hardcoding TURN credentials, fetch them on load:

```js
const res = await fetch('https://turn.example.com/credentials', {
  credentials: 'omit',
});
const { username, password, uris } = await res.json();

const iceServers = [
  { urls: 'stun:stun.l.google.com:19302' },
  ...uris.map(uri => ({ urls: uri, username, credential: password })),
];

// pass iceServers to RTCPeerConnection or y-webrtc peerOpts.config.iceServers
```

For a complete example using y-webrtc, see [anon-conf-poll's `src/features/sync/iceConfig.ts`](https://github.com/baditaflorin/anon-conf-poll/blob/main/src/features/sync/iceConfig.ts).

---

## Environment variables

| Variable | Required | Default | Description |
|---|---|---|---|
| `TURN_SECRET` | Yes | — | Shared secret with coturn |
| `TURN_URIS` | Yes | — | Comma-separated TURN URIs to return |
| `TURN_TTL` | No | `3600` | Credential lifetime in seconds |
| `ALLOWED_ORIGINS` | No | `*` | Comma-separated allowed browser origins. `*` allows any |
| `API_KEY` | No | `""` | If set, require `Authorization: Bearer <key>` |
| `PORT` | No | `3000` | Listen port |
| `HOST` | No | `0.0.0.0` | Bind address |
| `LOG_LEVEL` | No | `info`  | `debug` / `info` / `warn` / `error` |

---

## Commands

| Command | What it does |
|---|---|
| `make up`     | Build and start in background |
| `make down`   | Stop |
| `make logs`   | Tail logs (structured JSON) |
| `make test`   | Fetch credentials and pretty-print |
| `make secret` | Generate a random `TURN_SECRET` |

---

## Operational notes

- **Memory.** Single Node process, a few MB resident. Stateless.
- **CPU.** One HMAC-SHA1 computation per request — negligible.
- **Persistence.** None.
- **Scaling.** Embarrassingly horizontal — every instance generates valid credentials independently as long as they share the same `TURN_SECRET`.
- **Rotation.** Rotating `TURN_SECRET` requires coordinated restart of this service AND coturn. In-flight credentials become invalid at coturn the moment coturn restarts with the new secret.

---

## Security notes

- `TURN_SECRET` must match exactly between this server and coturn — treat it like a private key.
- Set `ALLOWED_ORIGINS` to your exact app origin in production. `*` lets any website fetch credentials from browsers.
- Set `API_KEY` if you want to prevent curl/script access in addition to browser CORS.
- Credentials expire after `TURN_TTL` seconds — a leaked token is useless after that.
- No built-in rate limiting — add nginx `limit_req` or Caddy `rate_limit` in front for production.
- `/metrics` reveals request volume. Restrict it to your Prometheus scraper IP in nginx (see `nginx.example.conf`).

---

## License

MIT.
