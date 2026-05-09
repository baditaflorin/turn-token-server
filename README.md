# turn-token-server

Tiny Node.js server (zero npm dependencies) that hands out time-limited HMAC-SHA1 TURN credentials. The shared secret never reaches the browser — only expiring tokens do.

Pairs with [coturn-hetzner](https://github.com/baditaflorin/coturn-hetzner).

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

---

## How coturn HMAC auth works

```
username = unix_timestamp_when_credential_expires
password = base64( HMAC-SHA1( TURN_SECRET, username ) )
```

coturn recomputes this on every connection attempt. No database, no state.

---

## Deploy on your Docker host

### SSH in

```sh
ssh root@0docker.com
# then ProxyJump to your docker host if needed
ssh -J root@0docker.com root@dockerhost
```

### Clone and configure

```sh
git clone https://github.com/baditaflorin/turn-token-server.git
cd turn-token-server
cp .env.example .env
nano .env
```

Generate a strong secret:

```sh
make secret   # prints a random hex-32 string
```

Put it in `.env`:

```env
TURN_SECRET=<output from make secret>
TURN_URIS=turn:YOUR_TURN_SERVER_IP:3478,turns:turn.yourdomain.com:5349
ALLOWED_ORIGINS=https://baditaflorin.github.io
API_KEY=                    # leave empty or set a bearer token
```

### Start

```sh
make up
make test   # should print a JSON credential object
```

### Expose over HTTPS (required for browser fetch from HTTPS pages)

The server binds to `127.0.0.1:3000`. Put Caddy in front:

```sh
# /etc/caddy/Caddyfile
turn.yourdomain.com {
    reverse_proxy localhost:3000
}
```

Or nginx:

```nginx
server {
    listen 443 ssl;
    server_name turn.yourdomain.com;
    location /credentials {
        proxy_pass http://127.0.0.1:3000/credentials;
    }
}
```

---

## Configure coturn to use HMAC mode

In your coturn config (or docker-compose command), **replace** `lt-cred-mech` + `user=` with:

```
use-auth-secret
static-auth-secret=<same value as TURN_SECRET>
```

The `coturn-hetzner` repo docker-compose becomes:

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
```

---

## API

### `GET /credentials`

Returns a fresh credential pair.

**Response:**

```json
{
  "username": "1735000000",
  "password": "base64encodedhmac==",
  "ttl": 3600,
  "uris": [
    "turn:1.2.3.4:3478",
    "turns:turn.yourdomain.com:5349"
  ]
}
```

**With API key** (if `API_KEY` is set):

```sh
curl -H "Authorization: Bearer your-api-key" https://turn.yourdomain.com/credentials
```

---

## Use in anon-conf-poll

Instead of hardcoding TURN credentials, fetch them on load:

```js
const res = await fetch('https://turn.yourdomain.com/credentials');
const { username, password, uris } = await res.json();

const iceServers = uris.map(uri => ({ urls: uri, username, credential: password }));
// pass iceServers to WebrtcProvider peerOpts.config.iceServers
```

---

## Environment variables

| Variable | Required | Default | Description |
|---|---|---|---|
| `TURN_SECRET` | Yes | — | Shared secret with coturn |
| `TURN_URIS` | Yes | — | Comma-separated TURN URIs to return |
| `TURN_TTL` | No | `3600` | Credential lifetime in seconds |
| `ALLOWED_ORIGINS` | No | `*` | Comma-separated allowed browser origins |
| `API_KEY` | No | `""` | If set, require `Authorization: Bearer <key>` |
| `PORT` | No | `3000` | Listen port |

---

## Commands

| Command | What it does |
|---|---|
| `make up` | Build and start in background |
| `make down` | Stop |
| `make logs` | Tail logs |
| `make test` | Fetch credentials and pretty-print |
| `make secret` | Generate a random TURN_SECRET |

---

## Security notes

- `TURN_SECRET` must match exactly between this server and coturn — treat it like a private key
- Set `ALLOWED_ORIGINS` to your exact app origin in production — `*` lets any website fetch credentials from browsers
- Set `API_KEY` if you want to prevent curl/script access in addition to browser CORS
- Credentials expire after `TURN_TTL` seconds — a leaked token is useless after that
- This server has no rate limiting — add nginx `limit_req` or Caddy `rate_limit` in front for production
