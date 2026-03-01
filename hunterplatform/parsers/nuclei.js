'use strict';

/**
 * nuclei -json output parser.
 *
 * Handles current nuclei output format:
 * {
 *   "template-id": "swagger-api",
 *   "info": { "name": "...", "severity": "info", "tags": [...], "description": "...", "reference": [...] },
 *   "type": "http",
 *   "host": "example.com",
 *   "port": "443",
 *   "scheme": "https",
 *   "url": "https://example.com",
 *   "matched-at": "https://example.com/swagger-ui.html",
 *   "request": "GET /swagger-ui.html HTTP/1.1\r\n...",
 *   "response": "HTTP/1.1 200 OK\r\n...",
 *   "ip": "1.2.3.4",
 *   "timestamp": "2026-02-21T09:30:38.083596528-06:00",  ← nanoseconds + tz offset
 *   "curl-command": "curl ...",
 *   "matcher-status": true
 * }
 */

/** Truncate sub-millisecond precision; handles both Z and ±HH:MM timezone offsets */
function toESDate(ts) {
  if (!ts) return new Date().toISOString();
  // "2026-02-21T09:30:38.083596528-06:00" → "2026-02-21T09:30:38.083-06:00"
  // "2024-01-01T00:00:00.000000000Z"       → "2024-01-01T00:00:00.000Z"
  return ts.replace(/(\.\d{3})\d+([Z+\-])/, '$1$2');
}

function parse(lines, tag) {
  const docs = [];

  for (const raw of lines) {
    const line = raw.trim();
    if (!line || !line.startsWith('{')) continue;

    let obj;
    try { obj = JSON.parse(line); } catch { continue; }

    // Skip failed / unmatched entries
    if (obj['matcher-status'] === false) continue;

    const info = obj.info || {};

    const tags = Array.isArray(info.tags)
      ? info.tags
      : (typeof info.tags === 'string' ? info.tags.split(',').map(t => t.trim()) : []);

    const reference = Array.isArray(info.reference)
      ? info.reference
      : (info.reference ? [info.reference] : []);

    const extracted = Array.isArray(obj['extracted-results'])
      ? obj['extracted-results']
      : [];

    const timestamp = toESDate(obj.timestamp);

    // matched-at is the actual URL that triggered the finding
    const matchedAt = obj['matched-at'] || obj.matched_at || '';

    // host: nuclei puts plain hostname here (unlike httpx which puts IP)
    let host = obj.host || '';
    try { host = new URL(host).hostname; } catch { /* keep raw hostname */ }
    if (!host && matchedAt) {
      try { host = new URL(matchedAt).hostname; } catch { host = matchedAt; }
    }

    const templateId = obj['template-id'] || obj.template_id || obj.template || '';

    // Truncate request/response to keep ES document size reasonable
    const request  = (obj.request  || '').slice(0, 2000);
    const response = (obj.response || '').slice(0, 2000);

    docs.push({
      _id              : `${templateId}::${matchedAt}`,
      template_id      : templateId,
      template_name    : info.name          || '',
      severity         : (info.severity     || 'unknown').toLowerCase(),
      matched_at       : matchedAt,
      url              : obj.url            || '',
      host             : host               || '',
      ip               : obj.ip             || '',
      port             : parseInt(obj.port, 10) || null,
      scheme           : obj.scheme         || '',
      tags,
      description      : info.description   || '',
      matcher_name     : obj['matcher-name'] || obj.matcher_name || '',
      extracted_results: extracted,
      curl_command     : obj['curl-command'] || '',
      reference,
      type             : obj.type           || '',
      request,
      response,
      tag              : tag                || '',
      '@timestamp'     : timestamp,
    });
  }

  return docs;
}

module.exports = { parse };
