'use strict';

/**
 * Subfinder JSON / JSONL / plain-text parser.
 *
 * Supported formats:
 *   • { "host": "sub.example.com", "input": "example.com", "source": "subfinder" }
 *   • plain text – one hostname per line
 */
function parse(lines, tag) {
  const now = new Date().toISOString();
  const docs = [];

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;

    let host, input, source, ip, cname;

    if (line.startsWith('{')) {
      try {
        const obj = JSON.parse(line);
        host   = obj.host   || obj.subdomain || obj.name;
        input  = obj.input  || obj.domain    || '';
        source = obj.source || obj.sources   || 'subfinder';
        ip     = obj.ip     || obj.a?.[0]    || '';
        cname  = Array.isArray(obj.cname) ? obj.cname[0] : (obj.cname || '');
      } catch {
        continue;
      }
    } else {
      // plain hostname
      host   = line;
      input  = line.split('.').slice(1).join('.');
      source = 'subfinder';
      ip     = '';
      cname  = '';
    }

    if (!host) continue;

    docs.push({
      _id   : host,
      host,
      input,
      ip    : ip    || '',
      cname : cname || '',
      source: Array.isArray(source) ? source.join(',') : source,
      tag   : tag   || '',
      first_seen  : now,
      last_seen   : now,
      '@timestamp': now,
    });
  }

  return docs;
}

module.exports = { parse };
