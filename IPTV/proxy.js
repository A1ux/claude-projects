/**
 * IPTV Live Stream Proxy
 *
 * - Forwards .m3u8 playlist requests with the correct User-Agent + headers
 * - Rewrites relative .ts segment URLs so they also pass through this proxy
 * - Streams .ts segments back to the browser in real time (no buffering)
 * - Preserves all query-string tokens (st=..., e=...) on segment URLs
 *
 * Usage:  node proxy.js
 * Open:   http://localhost:3000
 */

const http  = require('http');
const https = require('https');
const url   = require('url');
const fs    = require('fs');
const path  = require('path');
const zlib  = require('zlib');

const PORT = 3000;

// ── Exact headers captured from the working browser request ──
const UPSTREAM_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36';

function buildHeaders(targetUrl) {
  const parsed = url.parse(targetUrl);
  return {
    'Host':               parsed.host,
    'User-Agent':         UPSTREAM_UA,
    'Accept':             '*/*',
    'Accept-Language':    'en-US,en;q=0.9',
    'Accept-Encoding':    'gzip, deflate, br',
    'Origin':             'http://localhost',
    'Referer':            'http://localhost/',
    'Connection':         'keep-alive',
    'Sec-Fetch-Mode':     'cors',
    'Sec-Fetch-Site':     'cross-site',
    'Sec-Fetch-Dest':     'empty',
    'Sec-Ch-Ua':          '"Chromium";v="145", "Not:A-Brand";v="99"',
    'Sec-Ch-Ua-Mobile':   '?0',
    'Sec-Ch-Ua-Platform': '"macOS"',
    'Priority':           'u=1, i',
  };
}

// ── Resolve a segment line relative to the playlist URL ──
function resolveSegmentUrl(line, playlistUrl) {
  const trimmed = line.trim();
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) return trimmed;
  if (trimmed.startsWith('/')) {
    const p = url.parse(playlistUrl);
    return `${p.protocol}//${p.host}${trimmed}`;
  }
  // relative path — keep existing query params if the playlist had them
  const base = playlistUrl.substring(0, playlistUrl.lastIndexOf('/') + 1);
  return base + trimmed;
}

// ── Rewrite .m3u8 so every segment line goes through /proxy?url=… ──
function rewriteM3U8(text, playlistUrl) {
  return text.split('\n').map(line => {
    const t = line.trim();
    if (!t || t.startsWith('#')) return line;
    const absolute = resolveSegmentUrl(t, playlistUrl);
    return `/proxy?url=${encodeURIComponent(absolute)}`;
  }).join('\n');
}

// ── Fetch upstream and pipe / buffer depending on content type ──
function proxyRequest(targetUrl, res, isSegment) {
  const parsed   = url.parse(targetUrl);
  const isHttps  = parsed.protocol === 'https:';
  const lib      = isHttps ? https : http;

  const options = {
    hostname: parsed.hostname,
    port:     parsed.port || (isHttps ? 443 : 80),
    path:     parsed.path,
    method:   'GET',
    headers:  buildHeaders(targetUrl),
  };

  const req = lib.request(options, upRes => {
    const encoding = (upRes.headers['content-encoding'] || '').toLowerCase();
    const isGzip   = encoding === 'gzip';
    const isBr     = encoding === 'br';

    if (isSegment) {
      // ── Stream .ts segments directly (low latency) ──
      res.writeHead(upRes.statusCode, {
        'Content-Type':                upRes.headers['content-type'] || 'video/mp2t',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control':               'no-cache',
      });

      let stream = upRes;
      if (isGzip)     stream = upRes.pipe(zlib.createGunzip());
      else if (isBr)  stream = upRes.pipe(zlib.createBrotliDecompress());

      stream.pipe(res);
      stream.on('error', () => res.end());
    } else {
      // ── Buffer .m3u8, decompress, rewrite, send ──
      const chunks = [];
      let stream = upRes;
      if (isGzip)    stream = upRes.pipe(zlib.createGunzip());
      else if (isBr) stream = upRes.pipe(zlib.createBrotliDecompress());

      stream.on('data', c => chunks.push(c));
      stream.on('end', () => {
        const text     = Buffer.concat(chunks).toString('utf8');
        const rewritten = rewriteM3U8(text, targetUrl);
        const buf      = Buffer.from(rewritten, 'utf8');
        res.writeHead(upRes.statusCode, {
          'Content-Type':                'application/vnd.apple.mpegurl',
          'Content-Length':              buf.length,
          'Access-Control-Allow-Origin': '*',
          'Cache-Control':               'no-cache, no-store, must-revalidate',
        });
        res.end(buf);
      });
      stream.on('error', err => { res.writeHead(502); res.end(err.message); });
    }
  });

  req.on('error', err => {
    console.error('[UPSTREAM ERROR]', err.message);
    if (!res.headersSent) { res.writeHead(502); res.end(err.message); }
  });
  req.setTimeout(20000, () => req.destroy(new Error('timeout')));
  req.end();
}

// ── HTTP server ──
const server = http.createServer((req, res) => {
  const parsed = url.parse(req.url, true);

  // CORS pre-flight
  res.setHeader('Access-Control-Allow-Origin',  '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', '*');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  // ── Serve frontend ──
  if (parsed.pathname === '/' || parsed.pathname === '/index.html') {
    const p = path.join(__dirname, 'index.html');
    if (fs.existsSync(p)) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(fs.readFileSync(p));
    } else {
      res.writeHead(404); res.end('index.html not found');
    }
    return;
  }

  // ── Proxy endpoint ──
  if (parsed.pathname === '/proxy') {
    const rawUrl = parsed.query.url;
    if (!rawUrl) { res.writeHead(400); res.end('Missing ?url='); return; }

    let target;
    try { target = decodeURIComponent(rawUrl); }
    catch (e) { res.writeHead(400); res.end('Bad URL encoding'); return; }

    const isSegment = target.includes('.ts') || (!target.includes('.m3u8') && !target.includes('m3u8'));
    const label     = isSegment ? '[TS ]' : '[M3U8]';
    console.log(`${label} ${target.substring(0, 90)}…`);

    proxyRequest(target, res, isSegment);
    return;
  }

  res.writeHead(404); res.end('Not found');
});

server.listen(PORT, () => {
  console.log(`
  ╔════════════════════════════════════════╗
  ║       IPTV Live Stream Proxy           ║
  ╠════════════════════════════════════════╣
  ║  http://localhost:${PORT}                 ║
  ║                                        ║
  ║  Proxies:  .m3u8  +  .ts segments      ║
  ║  Injects:  Chrome/145 macOS UA         ║
  ║  Ctrl+C to stop                        ║
  ╚════════════════════════════════════════╝
`);
});