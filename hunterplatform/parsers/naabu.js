'use strict';

/**
 * naabu -json output parser.
 *
 * naabu JSON format:
 *   { "host": "example.com", "ip": "1.2.3.4", "port": 8080, "protocol": "tcp",
 *     "tls": false, "timestamp": "2026-02-20T23:22:12.735924517Z" }
 *
 * Also supports plain text: host:port
 */

const WELL_KNOWN = {
  21: 'FTP', 22: 'SSH', 23: 'Telnet', 25: 'SMTP',
  53: 'DNS', 80: 'HTTP', 110: 'POP3', 143: 'IMAP',
  443: 'HTTPS', 445: 'SMB', 587: 'SMTP/TLS', 993: 'IMAPS',
  995: 'POP3S', 1433: 'MSSQL', 1521: 'Oracle', 2375: 'Docker',
  3000: 'Dev', 3306: 'MySQL', 3389: 'RDP', 4443: 'HTTPS-alt',
  5432: 'PostgreSQL', 5900: 'VNC', 6379: 'Redis', 7001: 'WebLogic',
  8000: 'HTTP-alt', 8080: 'HTTP-proxy', 8443: 'HTTPS-alt',
  8888: 'HTTP-alt', 9000: 'HTTP-alt', 9090: 'HTTP-alt',
  9200: 'Elasticsearch', 9300: 'Elasticsearch', 27017: 'MongoDB',
};

/** Truncate nanosecond/microsecond ISO timestamps to milliseconds for ES */
function toESDate(ts) {
  if (!ts) return new Date().toISOString();
  // Handles both Z and ±HH:MM timezone offsets
  return ts.replace(/(\.\d{3})\d+([Z+\-])/, '$1$2');
}

function parse(lines, tag) {
  const now = new Date().toISOString();
  const docs = [];

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;

    let host, ip, port, protocol, tls, timestamp;

    if (line.startsWith('{')) {
      try {
        const obj = JSON.parse(line);
        host      = obj.host     || obj.ip || '';
        ip        = obj.ip       || '';
        port      = parseInt(obj.port, 10);
        protocol  = obj.protocol || 'tcp';
        tls       = obj.tls === true;               // naabu outputs boolean
        timestamp = toESDate(obj.timestamp) || now;
      } catch { continue; }
    } else {
      // plain text: host:port or ip:port
      const m = line.match(/^(.+):(\d+)$/);
      if (!m) continue;
      host      = m[1];
      ip        = '';
      port      = parseInt(m[2], 10);
      protocol  = 'tcp';
      tls       = false;
      timestamp = now;
    }

    if (!host || !port) continue;

    docs.push({
      _id      : `${host}:${port}`,
      host,
      ip       : ip || '',
      port,
      protocol : protocol || 'tcp',
      service  : WELL_KNOWN[port] || '',
      state    : 'open',
      tls,
      banner   : '',
      tag      : tag || '',
      first_seen  : timestamp,
      last_seen   : timestamp,
      '@timestamp': timestamp,
    });
  }

  return docs;
}

module.exports = { parse };
