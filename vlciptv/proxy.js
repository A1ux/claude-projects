/**
 * IPTV VLC Proxy
 * ─────────────────────────────────────────────────────────────────
 *  VLC opens:  http://<your-ip>:<PORT>/stream.m3u8
 *  Proxy:      fetches UPSTREAM_URL with the correct User-Agent
 *              rewrites all .ts segment URLs back to this proxy
 *              streams every .ts segment back to VLC transparently
 *
 *  Usage:
 *    1. Edit .env  →  set UPSTREAM_URL to your real stream
 *    2. node proxy.js
 *    3. In VLC:  Media → Open Network → http://YOUR_IP:8888/stream.m3u8
 *
 *  No npm install needed — pure Node.js built-ins only.
 * ─────────────────────────────────────────────────────────────────
 */

'use strict';

const http  = require('http');
const https = require('https');
const url   = require('url');
const fs    = require('fs');
const path  = require('path');
const zlib  = require('zlib');
const os    = require('os');

// ── Load .env manually (no dotenv dependency) ──────────────────────
function loadEnv(filePath) {
  if (!fs.existsSync(filePath)) return;
  const lines = fs.readFileSync(filePath, 'utf8').split('\n');
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const key = line.substring(0, eq).trim();
    const val = line.substring(eq + 1).trim();
    if (!process.env[key]) process.env[key] = val;
  }
}

loadEnv(path.join(__dirname, '.env'));

// ── Config ─────────────────────────────────────────────────────────
const UPSTREAM_URL = process.env.UPSTREAM_URL || '';
const HOST         = process.env.HOST         || '0.0.0.0';
const PORT         = parseInt(process.env.PORT || '8888', 10);
const LOG_LEVEL    = (process.env.LOG_LEVEL    || 'info').toLowerCase();

const HEADERS = {
  'User-Agent':         process.env.UA              || 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36',
  'Origin':             process.env.ORIGIN          || 'http://localhost',
  'Referer':            process.env.REFERER          || 'http://localhost/',
  'Accept':             '*/*',
  'Accept-Language':    'en-US,en;q=0.9',
  'Accept-Encoding':    'gzip, deflate, br',
  'Connection':         'keep-alive',
  'Sec-Fetch-Mode':     'cors',
  'Sec-Fetch-Site':     'cross-site',
  'Sec-Fetch-Dest':     'empty',
  'Sec-Ch-Ua':          process.env.SEC_CH_UA        || '"Chromium";v="145", "Not:A-Brand";v="99"',
  'Sec-Ch-Ua-Mobile':   process.env.SEC_CH_UA_MOBILE || '?0',
  'Sec-Ch-Ua-Platform': process.env.SEC_CH_UA_PLATFORM || '"macOS"',
  'Priority':           'u=1, i',
};

// ── Logging ────────────────────────────────────────────────────────
const LOG = {
  info:  (...a) => LOG_LEVEL !== 'silent' && console.log (`[${ts()}] INFO  `, ...a),
  debug: (...a) => LOG_LEVEL === 'debug'  && console.log (`[${ts()}] DEBUG `, ...a),
  warn:  (...a) => LOG_LEVEL !== 'silent' && console.warn(`[${ts()}] WARN  `, ...a),
  error: (...a) =>                           console.error(`[${ts()}] ERROR `, ...a),
};
function ts() { return new Date().toTimeString().substring(0, 8); }

// ── Resolve a segment line relative to the playlist URL ───────────
function resolveUrl(line, base) {
  const t = line.trim();
  if (t.startsWith('http://') || t.startsWith('https://')) return t;
  if (t.startsWith('//')) return 'https:' + t;
  if (t.startsWith('/')) {
    const p = url.parse(base);
    return `${p.protocol}//${p.host}${t}`;
  }
  return base.substring(0, base.lastIndexOf('/') + 1) + t;
}

// ── Rewrite .m3u8 so all segment/playlist lines route through us ──
function rewriteM3U8(text, playlistUrl, proxyBase) {
  return text.split('\n').map(line => {
    const t = line.trim();
    if (!t || t.startsWith('#')) return line;
    const absolute = resolveUrl(t, playlistUrl);
    return `${proxyBase}/seg?url=${encodeURIComponent(absolute)}`;
  }).join('\n');
}

// ── Core upstream fetch + pipe ─────────────────────────────────────
function fetchAndPipe(targetUrl, clientRes, { isSegment = false } = {}) {
  const parsed  = url.parse(targetUrl);
  const isHttps = parsed.protocol === 'https:';
  const lib     = isHttps ? https : http;

  const reqHeaders = {
    ...HEADERS,
    'Host': parsed.host,
  };

  const options = {
    hostname: parsed.hostname,
    port:     parsed.port || (isHttps ? 443 : 80),
    path:     parsed.path,
    method:   'GET',
    headers:  reqHeaders,
    timeout:  20000,
  };

  const req = lib.request(options, upRes => {
    const enc    = (upRes.headers['content-encoding'] || '').toLowerCase();
    const isGzip = enc === 'gzip';
    const isBr   = enc === 'br';
    const isDef  = enc === 'deflate';

    if (isSegment) {
      // ── Stream .ts binary directly — no buffering ──
      clientRes.writeHead(upRes.statusCode, {
        'Content-Type':                  upRes.headers['content-type'] || 'video/mp2t',
        'Access-Control-Allow-Origin':   '*',
        'Cache-Control':                 'no-cache',
        'Transfer-Encoding':             'chunked',
      });

      let stream = upRes;
      if (isGzip)     stream = upRes.pipe(zlib.createGunzip());
      else if (isBr)  stream = upRes.pipe(zlib.createBrotliDecompress());
      else if (isDef) stream = upRes.pipe(zlib.createInflate());

      stream.pipe(clientRes);
      stream.on('error', err => {
        LOG.warn('Segment stream error:', err.message);
        clientRes.end();
      });

    } else {
      // ── Buffer + rewrite .m3u8 ──
      const chunks = [];
      let stream = upRes;
      if (isGzip)     stream = upRes.pipe(zlib.createGunzip());
      else if (isBr)  stream = upRes.pipe(zlib.createBrotliDecompress());
      else if (isDef) stream = upRes.pipe(zlib.createInflate());

      stream.on('data', c => chunks.push(c));
      stream.on('end', () => {
        const raw       = Buffer.concat(chunks).toString('utf8');
        const proxyBase = `http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`;
        const rewritten = rewriteM3U8(raw, targetUrl, proxyBase);
        const buf       = Buffer.from(rewritten, 'utf8');

        clientRes.writeHead(upRes.statusCode, {
          'Content-Type':                'application/vnd.apple.mpegurl',
          'Content-Length':              buf.length,
          'Access-Control-Allow-Origin': '*',
          'Cache-Control':               'no-cache, no-store, must-revalidate',
          'Pragma':                      'no-cache',
          'Expires':                     '0',
        });
        clientRes.end(buf);
        LOG.debug('Rewrote playlist, length:', buf.length);
      });
      stream.on('error', err => {
        LOG.error('Playlist stream error:', err.message);
        if (!clientRes.headersSent) { clientRes.writeHead(502); }
        clientRes.end(err.message);
      });
    }
  });

  req.on('error', err => {
    LOG.error(`Upstream error [${targetUrl.substring(0, 60)}]:`, err.message);
    if (!clientRes.headersSent) { clientRes.writeHead(502); }
    clientRes.end(`Upstream error: ${err.message}`);
  });

  req.on('timeout', () => {
    req.destroy(new Error('Upstream timeout'));
  });

  req.end();
}

// ── Validate config on startup ─────────────────────────────────────
if (!UPSTREAM_URL) {
  console.error('\n  ✗  UPSTREAM_URL is not set in .env!\n');
  console.error('     Edit .env and set UPSTREAM_URL=https://your-stream-url/file.m3u8\n');
  process.exit(1);
}

// ── HTTP server ────────────────────────────────────────────────────
const server = http.createServer((req, res) => {
  const parsed = url.parse(req.url, true);

  // CORS pre-flight (for browser clients too)
  res.setHeader('Access-Control-Allow-Origin',  '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS, HEAD');
  res.setHeader('Access-Control-Allow-Headers', '*');
  if (req.method === 'OPTIONS' || req.method === 'HEAD') {
    res.writeHead(204); res.end(); return;
  }

  // ── /stream.m3u8  — main entry point for VLC ──────────────────
  // VLC opens:  http://YOUR_IP:PORT/stream.m3u8
  if (parsed.pathname === '/stream.m3u8' || parsed.pathname === '/stream') {
    LOG.info(`VLC → playlist  ${UPSTREAM_URL.substring(0, 70)}`);
    fetchAndPipe(UPSTREAM_URL, res, { isSegment: false });
    return;
  }

  // ── /seg?url=<encoded>  — individual .ts segments ─────────────
  if (parsed.pathname === '/seg') {
    const rawUrl = parsed.query.url;
    if (!rawUrl) { res.writeHead(400); res.end('Missing ?url='); return; }
    let target;
    try { target = decodeURIComponent(rawUrl); }
    catch { res.writeHead(400); res.end('Bad URL encoding'); return; }
    LOG.debug(`VLC → segment   ${target.substring(0, 70)}`);
    fetchAndPipe(target, res, { isSegment: true });
    return;
  }

  // ── /reload  — hot-reload UPSTREAM_URL from .env ──────────────
  if (parsed.pathname === '/reload') {
    loadEnv(path.join(__dirname, '.env'));
    const newUrl = process.env.UPSTREAM_URL || '';
    LOG.info('Reloaded .env — UPSTREAM_URL:', newUrl.substring(0, 80));
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(`OK — upstream: ${newUrl}`);
    return;
  }

  // ── /status  — health check / info page ───────────────────────
  if (parsed.pathname === '/status' || parsed.pathname === '/') {
    const localIPs = getLocalIPs();
    const info = {
      status:       'running',
      upstream:     UPSTREAM_URL,
      vlc_url:      `http://${localIPs[0] || 'YOUR_IP'}:${PORT}/stream.m3u8`,
      all_vlc_urls: localIPs.map(ip => `http://${ip}:${PORT}/stream.m3u8`),
      user_agent:   HEADERS['User-Agent'],
      log_level:    LOG_LEVEL,
      endpoints: {
        stream:  `/stream.m3u8   — open this in VLC`,
        segment: `/seg?url=…     — proxied .ts segments`,
        reload:  `/reload        — reload .env without restart`,
        status:  `/status        — this page`,
      },
    };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(info, null, 2));
    return;
  }

  res.writeHead(404); res.end('Not found');
});

// ── Get local network IPs ──────────────────────────────────────────
function getLocalIPs() {
  const ifaces = os.networkInterfaces();
  const ips = [];
  for (const name of Object.keys(ifaces)) {
    for (const iface of ifaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal) ips.push(iface.address);
    }
  }
  return ips.length ? ips : ['localhost'];
}

// ── Start ──────────────────────────────────────────────────────────
server.listen(PORT, HOST, () => {
  const localIPs = getLocalIPs();
  const shortUA  = HEADERS['User-Agent'].substring(0, 60) + '…';
  const upShort  = UPSTREAM_URL.length > 70
    ? UPSTREAM_URL.substring(0, 70) + '…'
    : UPSTREAM_URL;

  console.log('');
  console.log('  ╔══════════════════════════════════════════════════════╗');
  console.log('  ║              IPTV VLC Proxy — Running                ║');
  console.log('  ╠══════════════════════════════════════════════════════╣');
  console.log(`  ║  Upstream:  ${upShort.padEnd(40)} ║`);
  console.log('  ║                                                      ║');
  console.log('  ║  Open in VLC (Media → Open Network Stream):          ║');
  localIPs.forEach(ip => {
    const vlcUrl = `http://${ip}:${PORT}/stream.m3u8`;
    console.log(`  ║  ${vlcUrl.padEnd(52)} ║`);
  });
  console.log(`  ║  http://localhost:${PORT}/stream.m3u8`.padEnd(55) + '  ║');
  console.log('  ║                                                      ║');
  console.log(`  ║  Status:    http://localhost:${PORT}/status`.padEnd(55) + '  ║');
  console.log(`  ║  Reload:    http://localhost:${PORT}/reload`.padEnd(55) + '  ║');
  console.log('  ║                                                      ║');
  console.log(`  ║  UA: ${shortUA.padEnd(48)} ║`);
  console.log('  ╚══════════════════════════════════════════════════════╝');
  console.log('');
  console.log('  Waiting for VLC connections… (Ctrl+C to stop)');
  console.log('');
});

server.on('error', err => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\n  ✗  Port ${PORT} is already in use. Change PORT in .env\n`);
  } else {
    console.error('\n  ✗  Server error:', err.message, '\n');
  }
  process.exit(1);
});