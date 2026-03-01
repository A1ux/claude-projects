'use strict';

const subfinder = require('./subfinder');
const httpx     = require('./httpx');
const naabu     = require('./naabu');
const nuclei    = require('./nuclei');

/**
 * Auto-detect which tool generated the JSON by sampling the first few records.
 * Returns: 'subfinder' | 'httpx' | 'naabu' | 'nuclei' | 'unknown'
 */
function detectTool(lines) {
  for (const raw of lines.slice(0, 10)) {
    const line = raw.trim();
    if (!line || !line.startsWith('{')) continue;
    try {
      const obj = JSON.parse(line);

      // nuclei – has template-id and info object
      if (obj['template-id'] && obj.info && obj['matched-at']) return 'nuclei';

      // httpx – has status-code (or status_code) and scheme
      if ((obj['status-code'] !== undefined || obj.status_code !== undefined)
          && (obj.scheme || obj.url)) return 'httpx';

      // naabu – has port (number) and protocol
      if (typeof obj.port === 'number' && obj.protocol) return 'naabu';

      // subfinder – has host + source
      if (obj.host && obj.source) return 'subfinder';
    } catch { /* skip */ }
  }
  return 'subfinder'; // fallback – plain host list
}

/**
 * Parse file content into Elasticsearch documents.
 *
 * @param {string}  content   - Raw file text
 * @param {string}  tool      - Tool hint: 'auto' | 'subfinder' | 'httpx' | 'naabu' | 'nuclei'
 * @param {string}  tag       - Optional user tag stored with every document
 * @returns {{ tool: string, index: string, docs: object[] }}
 */
function parseContent(content, tool = 'auto', tag = '') {
  // Support both JSONL (one JSON per line) and a top-level JSON array
  let lines;
  const trimmed = content.trim();

  if (trimmed.startsWith('[')) {
    // Full JSON array – wrap each element as a line
    try {
      const arr = JSON.parse(trimmed);
      lines = arr.map(o => JSON.stringify(o));
    } catch {
      lines = trimmed.split(/\r?\n/);
    }
  } else {
    lines = trimmed.split(/\r?\n/);
  }

  const resolvedTool = tool === 'auto' ? detectTool(lines) : tool;

  let docs;
  let index;

  switch (resolvedTool) {
    case 'httpx':
      docs  = httpx.parse(lines, tag);
      index = process.env.IDX_HTTP      || 'recon-http';
      break;
    case 'naabu':
      docs  = naabu.parse(lines, tag);
      index = process.env.IDX_PORTS     || 'recon-ports';
      break;
    case 'nuclei':
      docs  = nuclei.parse(lines, tag);
      index = process.env.IDX_FINDINGS  || 'recon-findings';
      break;
    default:
      docs  = subfinder.parse(lines, tag);
      index = process.env.IDX_SUBDOMAINS || 'recon-subdomains';
  }

  return { tool: resolvedTool, index, docs };
}

module.exports = { detectTool, parseContent };
