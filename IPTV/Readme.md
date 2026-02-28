# 📺 IPTV Visualizer

A local IPTV player with a Node.js proxy that injects the correct `User-Agent`
and headers so your stream server accepts the requests.

## Why a proxy?
Browsers **cannot spoof the `User-Agent` header** on video/fetch requests — it's a
security restriction. The proxy runs locally on your machine and forwards every
request (M3U8 playlist + `.ts` segments) with the exact headers your stream server expects.

---

## Quick Start

**Requirements:** Node.js 14+ (no npm install needed — uses only built-in modules)

```bash
# 1. Start the proxy server
node proxy.js

# 2. Open the player in your browser
open http://localhost:3000
# or just navigate to http://localhost:3000 manually
```

---

## Usage

1. Open **http://localhost:3000** in your browser
2. Paste your M3U8 stream URL in the input field  
   e.g. `https://edgestreams.pro/hls/377qj1h2727.m3u8`
3. Click **▶ LOAD**
4. Click any channel to start watching

---

## How it works

```
Browser  ──fetch──▶  localhost:3000/proxy?url=<stream_url>
                              │
                    Node proxy rewrites headers:
                    - User-Agent: Mozilla/5.0 (Macintosh...)
                    - Origin: http://localhost
                    - Referer: http://localhost/
                    - Sec-Ch-Ua, Sec-Fetch-* etc.
                              │
                     ◀── streams back to browser ──▶  edgestreams.pro
```

For `.m3u8` playlists, the proxy also **rewrites all relative segment URLs**
so they too pass through the proxy with the correct headers.

---

## Changing the User-Agent

Edit the `UPSTREAM_UA` constant at the top of `proxy.js`:

```js
const UPSTREAM_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ...';
```

---

## Files

| File | Purpose |
|------|---------|
| `proxy.js` | Node.js proxy server (no dependencies) |
| `index.html` | Frontend player UI |
| `package.json` | Project metadata |