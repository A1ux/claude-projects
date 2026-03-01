/**
 * IPTV VLC Proxy — v2
 * ─────────────────────────────────────────────────────────────────
 *  Handles ALL HLS playlist types:
 *    • Master playlists  (#EXT-X-STREAM-INF  → sub-playlist URLs)
 *    • Media playlists   (#EXTINF            → .ts segment URLs)
 *    • Mixed / single-level playlists
 *    • EXT-X-KEY, EXT-X-MAP URI attributes
 *
 *  VLC opens:  http://<your-ip>:<PORT>/stream.m3u8
 *  Proxy:      fetches UPSTREAM_URL with correct headers,
 *              rewrites every URL in the playlist recursively,
 *              pipes .ts segments back transparently.
 *
 *  Usage:
 *    1. Edit .env → set UPSTREAM_URL
 *    2. node proxy.js
 *    3. VLC → Media → Open Network → http://YOUR_IP:8888/stream.m3u8
 *
 *  Zero npm dependencies — pure Node.js built-ins only.
 * ─────────────────────────────────────────────────────────────────
 */

'use strict';

const http  = require('http');
const https = require('https');
const fs    = require('fs');
const path  = require('path');
const zlib  = require('zlib');
const os    = require('os');

// ── Load .env (no dotenv dep) ──────────────────────────────────────
function loadEnv(filePath) {
  if (!fs.existsSync(filePath)) return;
  for (const raw of fs.readFileSync(filePath, 'utf8').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const key = line.substring(0, eq).trim();
    const val = line.substring(eq + 1).trim();
    process.env[key] = val; // always overwrite so /reload picks up changes
  }
}

const ENV_PATH = path.join(__dirname, '.env');
loadEnv(ENV_PATH);

// ── Config (re-read on every call so /reload works live) ──────────
function cfg() {
  return {
    UPSTREAM_URL: process.env.UPSTREAM_URL || '',
    HOST:         process.env.HOST         || '0.0.0.0',
    PORT:         parseInt(process.env.PORT || '8888', 10),
    LOG_LEVEL:    (process.env.LOG_LEVEL   || 'info').toLowerCase(),
    HEADERS: {
      'User-Agent':         process.env.UA                   || 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36',
      'Origin':             process.env.ORIGIN               || 'http://localhost',
      'Referer':            process.env.REFERER              || 'http://localhost/',
      'Accept':             '*/*',
      'Accept-Language':    'en-US,en;q=0.9',
      'Accept-Encoding':    'gzip, deflate, br',
      'Connection':         'keep-alive',
      'Sec-Fetch-Mode':     'cors',
      'Sec-Fetch-Site':     'cross-site',
      'Sec-Fetch-Dest':     'empty',
      'Sec-Ch-Ua':          process.env.SEC_CH_UA            || '"Chromium";v="145", "Not:A-Brand";v="99"',
      'Sec-Ch-Ua-Mobile':   process.env.SEC_CH_UA_MOBILE     || '?0',
      'Sec-Ch-Ua-Platform': process.env.SEC_CH_UA_PLATFORM   || '"macOS"',
      'Priority':           'u=1, i',
    },
  };
}

// ── Logging ────────────────────────────────────────────────────────
const ts = () => new Date().toTimeString().substring(0, 8);
const log = {
  info:  (...a) => cfg().LOG_LEVEL !== 'silent' && console.log (`[${ts()}] INFO  `, ...a),
  debug: (...a) => cfg().LOG_LEVEL === 'debug'  && console.log (`[${ts()}] DEBUG `, ...a),
  warn:  (...a) => cfg().LOG_LEVEL !== 'silent' && console.warn(`[${ts()}] WARN  `, ...a),
  error: (...a) =>                                 console.error(`[${ts()}] ERROR `, ...a),
};

// ── URL helpers ────────────────────────────────────────────────────

/** Resolve a line from a playlist relative to its playlist URL */
function resolveUrl(line, base) {
  const t = line.trim();
  try {
    if (t.startsWith('http://') || t.startsWith('https://')) return t;
    if (t.startsWith('//')) return new URL('https:' + t).href;
    return new URL(t, base).href;
  } catch {
    const dir = base.substring(0, base.lastIndexOf('/') + 1);
    return dir + t;
  }
}

/** Return the proxy URL for an absolute upstream URL */
function proxyUrl(absoluteUrl, proxyBase) {
  const lower = absoluteUrl.toLowerCase().split('?')[0];
  const isList = lower.endsWith('.m3u8') || lower.endsWith('.m3u');
  return `${proxyBase}/${isList ? 'pl' : 'seg'}?url=${encodeURIComponent(absoluteUrl)}`;
}

/**
 * Rewrite every URL in an M3U8 text:
 *  - Non-comment lines (segment / sub-playlist paths)
 *  - URI="…" attributes inside tag lines (EXT-X-KEY, EXT-X-MAP, etc.)
 */
function rewriteM3U8(text, playlistUrl, proxyBase) {
  return text.split('\n').map(line => {
    const t = line.trim();

    // Rewrite URI="…" inside tag lines
    if (t.startsWith('#') && t.includes('URI="')) {
      return t.replace(/URI="([^"]+)"/g, (_, uri) => {
        try {
          return `URI="${proxyUrl(resolveUrl(uri, playlistUrl), proxyBase)}"`;
        } catch { return _; }
      });
    }

    // Skip other comments / tags
    if (!t || t.startsWith('#')) return line;

    // Rewrite segment / sub-playlist line
    try {
      return proxyUrl(resolveUrl(t, playlistUrl), proxyBase);
    } catch { return line; }
  }).join('\n');
}

// ── Get local LAN IPs ──────────────────────────────────────────────
function getLocalIPs() {
  const ips = [];
  for (const ifaces of Object.values(os.networkInterfaces())) {
    for (const i of (ifaces || [])) {
      if (i.family === 'IPv4' && !i.internal) ips.push(i.address);
    }
  }
  return ips.length ? ips : ['localhost'];
}

// ── Core: fetch upstream and respond to VLC ────────────────────────
function fetchUpstream(targetUrl, clientRes, { isSegment }) {
  let parsed;
  try { parsed = new URL(targetUrl); }
  catch (e) {
    log.error('Invalid URL:', targetUrl, e.message);
    if (!clientRes.headersSent) clientRes.writeHead(400);
    clientRes.end('Invalid upstream URL');
    return;
  }

  const isHttps = parsed.protocol === 'https:';
  const lib     = isHttps ? https : http;
  const config  = cfg();

  const options = {
    hostname: parsed.hostname,
    port:     parsed.port || (isHttps ? 443 : 80),
    path:     parsed.pathname + parsed.search,
    method:   'GET',
    headers:  { ...config.HEADERS, 'Host': parsed.host },
    timeout:  25000,
  };

  const req = lib.request(options, upRes => {
    const status = upRes.statusCode || 500;

    // Follow redirects
    if (status >= 300 && status < 400 && upRes.headers.location) {
      const redir = resolveUrl(upRes.headers.location, targetUrl);
      log.info(`  → redirect ${redir.substring(0, 80)}`);
      upRes.resume();
      fetchUpstream(redir, clientRes, { isSegment });
      return;
    }

    if (status >= 400) {
      log.warn(`Upstream HTTP ${status} for ${targetUrl.substring(0, 70)}`);
      if (!clientRes.headersSent) clientRes.writeHead(status);
      clientRes.end(`Upstream returned HTTP ${status}`);
      return;
    }

    // Decompression
    const enc = (upRes.headers['content-encoding'] || '').toLowerCase();
    let stream = upRes;
    if      (enc === 'gzip')    stream = upRes.pipe(zlib.createGunzip());
    else if (enc === 'br')      stream = upRes.pipe(zlib.createBrotliDecompress());
    else if (enc === 'deflate') stream = upRes.pipe(zlib.createInflate());

    if (isSegment) {
      // ── .ts — pipe directly (zero buffering) ──────────────────
      clientRes.writeHead(status, {
        'Content-Type':                upRes.headers['content-type'] || 'video/mp2t',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control':               'no-cache',
        'Transfer-Encoding':           'chunked',
      });
      stream.pipe(clientRes);
      stream.on('error', err => { log.warn('Seg pipe err:', err.message); clientRes.end(); });

    } else {
      // ── playlist — buffer → rewrite → send ────────────────────
      const chunks = [];
      stream.on('data',  c  => chunks.push(c));
      stream.on('error', err => {
        log.error('Playlist read err:', err.message);
        if (!clientRes.headersSent) clientRes.writeHead(502);
        clientRes.end(err.message);
      });
      stream.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');

        // Detect playlist
        if (!raw.includes('#EXTM3U') && !raw.includes('#EXT-X-') && !raw.includes('#EXTINF')) {
          log.warn('Response is not M3U8 — passing through raw');
          clientRes.writeHead(status, { 'Content-Type': upRes.headers['content-type'] || 'text/plain' });
          clientRes.end(raw);
          return;
        }

        // Build proxyBase using the first LAN IP so VLC on other devices works
        const { HOST, PORT } = config;
        const ip      = HOST === '0.0.0.0' ? (getLocalIPs()[0] || 'localhost') : HOST;
        const base    = `http://${ip}:${PORT}`;
        const rewritten = rewriteM3U8(raw, targetUrl, base);
        const buf     = Buffer.from(rewritten, 'utf8');

        log.debug(`Playlist rewritten: ${raw.split('\n').length} lines, ${buf.length} bytes`);

        clientRes.writeHead(status, {
          'Content-Type':                'application/vnd.apple.mpegurl',
          'Content-Length':              buf.length,
          'Access-Control-Allow-Origin': '*',
          'Cache-Control':               'no-cache, no-store, must-revalidate',
          'Pragma':                      'no-cache',
          'Expires':                     '0',
        });
        clientRes.end(buf);
      });
    }
  });

  req.on('error', err => {
    log.error(`Request error [${targetUrl.substring(0, 60)}…]:`, err.message);
    if (!clientRes.headersSent) clientRes.writeHead(502);
    clientRes.end(`Upstream error: ${err.message}`);
  });
  req.on('timeout', () => {
    log.warn('Timeout:', targetUrl.substring(0, 60));
    req.destroy(new Error('Upstream timeout'));
  });
  req.end();
}

// ── HTTP server ────────────────────────────────────────────────────
const server = http.createServer((req, clientRes) => {
  let parsed;
  try { parsed = new URL(req.url, 'http://localhost'); }
  catch { clientRes.writeHead(400); clientRes.end('Bad request'); return; }

  const { pathname, searchParams } = parsed;

  clientRes.setHeader('Access-Control-Allow-Origin',  '*');
  clientRes.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS, HEAD');
  clientRes.setHeader('Access-Control-Allow-Headers', '*');
  if (req.method === 'OPTIONS' || req.method === 'HEAD') {
    clientRes.writeHead(204); clientRes.end(); return;
  }

  // /stream.m3u8  →  VLC entry point ────────────────────────────
  if (pathname === '/stream.m3u8' || pathname === '/stream') {
    const { UPSTREAM_URL } = cfg();
    if (!UPSTREAM_URL) { clientRes.writeHead(500); clientRes.end('UPSTREAM_URL not set in .env'); return; }
    log.info('▶ VLC → /stream.m3u8');
    fetchUpstream(UPSTREAM_URL, clientRes, { isSegment: false });
    return;
  }

  // /pl?url=…  →  proxied sub-playlist (quality levels) ─────────
  if (pathname === '/pl') {
    const rawUrl = searchParams.get('url');
    if (!rawUrl) { clientRes.writeHead(400); clientRes.end('Missing ?url='); return; }
    let target;
    try { target = decodeURIComponent(rawUrl); } catch { clientRes.writeHead(400); clientRes.end('Bad URL encoding'); return; }
    log.info(`  ↳ sub-playlist ${target.substring(0, 80)}`);
    fetchUpstream(target, clientRes, { isSegment: false });
    return;
  }

  // /seg?url=…  →  proxied .ts segment ──────────────────────────
  if (pathname === '/seg') {
    const rawUrl = searchParams.get('url');
    if (!rawUrl) { clientRes.writeHead(400); clientRes.end('Missing ?url='); return; }
    let target;
    try { target = decodeURIComponent(rawUrl); } catch { clientRes.writeHead(400); clientRes.end('Bad URL encoding'); return; }
    log.debug(`  ↳ segment ${target.substring(0, 80)}`);
    fetchUpstream(target, clientRes, { isSegment: true });
    return;
  }

  // /reload  →  hot-reload .env ─────────────────────────────────
  if (pathname === '/reload') {
    loadEnv(ENV_PATH);
    const { UPSTREAM_URL } = cfg();
    log.info('Reloaded .env →', UPSTREAM_URL.substring(0, 80));
    clientRes.writeHead(200, { 'Content-Type': 'text/plain' });
    clientRes.end(`OK\nUPSTREAM_URL: ${UPSTREAM_URL}\n`);
    return;
  }

  // /status  →  JSON info ────────────────────────────────────────
  if (pathname === '/status' || pathname === '/') {
    const { UPSTREAM_URL, PORT, HEADERS } = cfg();
    const ips = getLocalIPs();
    clientRes.writeHead(200, { 'Content-Type': 'application/json' });
    clientRes.end(JSON.stringify({
      status:     'running',
      upstream:   UPSTREAM_URL,
      vlc_urls:   [...ips.map(ip => `http://${ip}:${PORT}/stream.m3u8`), `http://localhost:${PORT}/stream.m3u8`],
      user_agent: HEADERS['User-Agent'],
      endpoints:  { '/stream.m3u8': 'VLC entry', '/pl?url=': 'sub-playlist', '/seg?url=': '.ts segment', '/reload': 'reload .env', '/status': 'this page' },
    }, null, 2));
    return;
  }

  clientRes.writeHead(404); clientRes.end('Not found');
});

// ── Start ──────────────────────────────────────────────────────────
const { UPSTREAM_URL, HOST, PORT, HEADERS } = cfg();

if (!UPSTREAM_URL) {
  console.error('\n  ✗  UPSTREAM_URL not set in .env!\n');
  process.exit(1);
}

server.listen(PORT, HOST, () => {
  const ips     = getLocalIPs();
  const upShort = UPSTREAM_URL.length > 62 ? UPSTREAM_URL.substring(0, 62) + '…' : UPSTREAM_URL;
  const uaShort = HEADERS['User-Agent'].substring(0, 55) + '…';
  const W = 60;
  const pad = s => `  ║  ${s.padEnd(W - 2)}║`;
  const bar = c => `  ${c}${'═'.repeat(W)}${c === '╔' ? '╗' : c === '╠' ? '╣' : '╝'}`;

  console.log('');
  console.log(bar('╔'));
  console.log(`  ║${'  IPTV VLC Proxy  v2  —  Running'.padStart(38).padEnd(W)}║`);
  console.log(bar('╠'));
  console.log(pad('Upstream:'));
  console.log(pad('  ' + upShort));
  console.log(bar('╠'));
  console.log(pad('Open in VLC → Media → Open Network Stream:'));
  ips.forEach(ip => console.log(pad(`  http://${ip}:${PORT}/stream.m3u8`)));
  console.log(pad(`  http://localhost:${PORT}/stream.m3u8`));
  console.log(bar('╠'));
  console.log(pad(`Status: http://localhost:${PORT}/status`));
  console.log(pad(`Reload: http://localhost:${PORT}/reload  (update URL without restart)`));
  console.log(bar('╠'));
  console.log(pad('UA: ' + uaShort));
  console.log(bar('╚'));
  console.log('');
  console.log('  Waiting for VLC…  (Ctrl+C to stop)');
  console.log('');
});

server.on('error', err => {
  if (err.code === 'EADDRINUSE') console.error(`\n  ✗  Port ${PORT} already in use — change PORT in .env\n`);
  else console.error('\n  ✗ ', err.message, '\n');
  process.exit(1);
});