'use strict';

/**
 * httpx -json output parser.
 *
 * Handles both the old format (dashes: status-code, content-length)
 * and the current format (underscores: status_code, content_length).
 *
 * Key quirks of current httpx output:
 *   - "host" field = IP address, NOT the hostname
 *   - "input" field = the actual subdomain/hostname
 *   - "a" = array of resolved IPs
 *   - "port" = string ("443"), not integer
 *   - "time" = response time (not "response-time")
 *   - "cdn_name" / "cdn_type" = underscore format
 *   - "timestamp" = nanosecond precision ISO8601
 */

const IP_RE = /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;

/** Truncate nanosecond/microsecond timestamps to ms for Elasticsearch */
function toESDate(ts) {
  if (!ts) return null;
  // Handles both Z and ±HH:MM timezone offsets
  return ts.replace(/(\.\d{3})\d+([Z+\-])/, '$1$2');
}

function parse(lines, tag) {
  const now = new Date().toISOString();
  const docs = [];

  for (const raw of lines) {
    const line = raw.trim();
    if (!line || !line.startsWith('{')) continue;

    let obj;
    try { obj = JSON.parse(line); } catch { continue; }

    if (obj.failed === true) continue;

    // ── Normalise field names (dash vs underscore variants) ────────────────
    const statusCode    = obj['status-code']    ?? obj.status_code    ?? null;
    const contentLength = obj['content-length'] ?? obj.content_length ?? null;
    const contentType   = obj['content-type']   || obj.content_type   || '';
    const responseTime  = obj['response-time']  || obj.time           || '';
    const cdnName       = obj['cdn-name']        || obj.cdn_name       || '';
    const cdnType       = obj.cdn_type           || '';

    // ── Hostname vs IP disambiguation ──────────────────────────────────────
    // In current httpx: "input" = subdomain, "host" = first resolved IP
    // In older httpx:   "host" = subdomain,  "ip" = IP
    let hostname, ip;

    if (obj.input) {
      // Current format
      hostname = obj.input;
      if (Array.isArray(obj.a) && obj.a.length) {
        ip = obj.a[0];
      } else if (obj.ip) {
        ip = obj.ip;
      } else if (obj.host && IP_RE.test(obj.host)) {
        ip = obj.host; // host field is an IP in current httpx
      } else {
        ip = '';
      }
    } else {
      // Older format
      hostname = obj.host || '';
      ip = obj.ip || (Array.isArray(obj.a) ? obj.a[0] : '') || '';
    }

    // ── CNAME ──────────────────────────────────────────────────────────────
    const cname = Array.isArray(obj.cname)
      ? obj.cname[0]
      : (typeof obj.cname === 'string' ? obj.cname : '');

    // ── Technology stack ───────────────────────────────────────────────────
    const tech = Array.isArray(obj.tech)
      ? obj.tech
      : (obj.tech ? [String(obj.tech)] : []);

    // ── Timestamp (truncate nanoseconds → milliseconds) ────────────────────
    const timestamp = toESDate(obj.timestamp) || now;

    // ── TLS ────────────────────────────────────────────────────────────────
    let tlsValid = null, tlsExpiry = null, tlsSubject = '', tlsIssuer = '', tlsSelfSign = false;
    if (obj.tls && typeof obj.tls === 'object') {
      const t = obj.tls;
      tlsExpiry   = toESDate(t.expiry) || null;
      tlsSubject  = t.subject_cn || (Array.isArray(t.subject_an) ? t.subject_an[0] : '') || '';
      tlsIssuer   = Array.isArray(t.issuer_org) ? t.issuer_org[0] : (t.issuer_org || '');
      tlsSelfSign = t.self_signed  || false;
      tlsValid    = !t.expired && !t.self_signed;
    }

    // ── CDN ────────────────────────────────────────────────────────────────
    const cdn = !!(cdnName || obj.cdn === true);

    // ── Scheme ────────────────────────────────────────────────────────────
    const scheme = obj.scheme || (obj.url && obj.url.startsWith('https') ? 'https' : 'http');

    docs.push({
      _id           : obj.url        || '',
      url           : obj.url        || '',
      host          : hostname,
      input         : obj.input      || hostname,
      title         : obj.title      || '',
      status_code   : statusCode,
      content_length: contentLength,
      content_type  : contentType,
      server        : obj.server     || '',
      webserver     : obj.webserver  || '',
      tech,
      ip,
      cname,
      port          : parseInt(obj.port, 10) || null,   // "443" → 443
      scheme,
      words         : obj.words      ?? null,
      lines         : obj.lines      ?? null,
      location      : obj.location   || '',             // redirect URL
      tls_valid     : tlsValid,
      tls_expiry    : tlsExpiry,
      tls_subject   : tlsSubject,
      tls_issuer    : tlsIssuer,
      tls_self_signed: tlsSelfSign,
      cdn,
      cdn_name      : cdnName,
      cdn_type      : cdnType,
      response_time : responseTime,
      tag           : tag            || '',
      first_seen    : timestamp,
      last_seen     : timestamp,
      '@timestamp'  : timestamp,
    });
  }

  return docs;
}

module.exports = { parse };
