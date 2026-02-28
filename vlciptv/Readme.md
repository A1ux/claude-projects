# 📺 IPTV VLC Proxy

A zero-dependency Node.js proxy that lets **VLC** play protected HLS streams
by injecting the correct `User-Agent` and browser headers on every request.

---

## How it works

```
VLC  ──────────────────────────────────────────────────────────────────
  opens: http://YOUR_IP:8888/stream.m3u8

Proxy (this server)  ──────────────────────────────────────────────────
  fetches UPSTREAM_URL with:
    User-Agent: Mozilla/5.0 (Macintosh…) Chrome/145
    Origin: http://localhost
    Referer: http://localhost/
    Sec-Ch-Ua, Sec-Fetch-* etc.

  rewrites all .ts segment URLs in the playlist from:
    377qj1h2727-10821.ts
  to:
    http://YOUR_IP:8888/seg?url=https%3A%2F%2Fedgestreams.pro%2Fhls%2F377qj1h2727-10821.ts

  streams each .ts segment back to VLC with the same headers

VLC plays the stream ✓
```

---

## Quick Start

**Requirements:** Node.js 14+ (no `npm install` needed)

### 1. Edit `.env`

```env
UPSTREAM_URL=https://edgestreams.pro/hls/377qj1h2727.m3u8?st=YOUR_TOKEN&e=YOUR_EXPIRY
PORT=8888
```

### 2. Start the proxy

```bash
node proxy.js
```

You'll see output like:
```
  ╔═════════════════════════════════════════╗
  ║         IPTV VLC Proxy — Running        ║
  ╠═════════════════════════════════════════╣
  ║  Open in VLC:                           ║
  ║  http://192.168.1.208:8888/stream.m3u8  ║
  ║  http://localhost:8888/stream.m3u8      ║
  ╚═════════════════════════════════════════╝
```

### 3. Open in VLC

- **macOS/Windows:** `Media → Open Network Stream…`
- **Linux:** `Media → Open Network…`
- Enter the URL shown in the terminal, e.g.:

```
http://192.168.1.208:8888/stream.m3u8
```

> Use `localhost` if VLC is on the same machine.  
> Use your LAN IP (e.g. `192.168.1.208`) if VLC is on a different device (TV, phone, etc.)

---

## Updating the stream URL (without restart)

Just edit `.env` and hit the reload endpoint:

```bash
curl http://localhost:8888/reload
```

No need to restart the proxy — the new `UPSTREAM_URL` is picked up instantly.

---

## Endpoints

| URL | Description |
|-----|-------------|
| `/stream.m3u8` | Main entry point — open this in VLC |
| `/seg?url=…` | Proxied `.ts` segments (used automatically) |
| `/reload` | Hot-reload `.env` without restarting |
| `/status` | JSON status + all VLC URLs |

---

## `.env` reference

```env
# Required: the real upstream stream URL
UPSTREAM_URL=https://example.com/hls/stream.m3u8?st=TOKEN&e=EXPIRY

# Network binding
HOST=0.0.0.0    # 0.0.0.0 = all interfaces (needed for other devices on LAN)
PORT=8888

# Headers injected on every request
UA=Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)...
ORIGIN=http://localhost
REFERER=http://localhost/

# Logging: info | debug | silent
LOG_LEVEL=info
```

---

## Files

| File | Purpose |
|------|---------|
| `proxy.js` | The proxy server (zero dependencies) |
| `.env` | Configuration (URL, port, headers) |
| `package.json` | Project metadata |