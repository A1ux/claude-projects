'use strict';

const express   = require('express');
const multer    = require('multer');
const os        = require('os');
const fs        = require('fs');
const readline  = require('readline');
const es        = require('../services/es');
const parser    = require('../parsers/index');

const subfinder = require('../parsers/subfinder');
const httpx     = require('../parsers/httpx');
const naabu     = require('../parsers/naabu');
const nuclei    = require('../parsers/nuclei');

const router = express.Router();

// Disk storage — files are written to the OS temp dir instead of held in RAM.
// This allows importing files of any size (500 MB, 1 GB, etc.) without OOM.
const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, os.tmpdir()),
    filename:    (_req, _file, cb) => cb(null, `recon-${Date.now()}-${Math.random().toString(36).slice(2)}`),
  }),
  limits: { fileSize: 2 * 1024 * 1024 * 1024 }, // 2 GB per file
});

// How many lines to parse + send to ES per bulk request.
// Higher = fewer round-trips but more memory per batch.
const BATCH_SIZE = 5000;

// ── Helpers ────────────────────────────────────────────────────────────────────

function qsInt(val, fallback) {
  const n = parseInt(val, 10);
  return isNaN(n) ? fallback : n;
}

/** Build an ES must array from filter options */
function must(clauses) {
  return clauses.filter(Boolean);
}

/** field:value aliases for structured search */
const FIELD_ALIASES = {
  status       : 'status_code',
  status_code  : 'status_code',
  port         : 'port',
  scheme       : 'scheme',
  protocol     : 'protocol',
  service      : 'service',
  severity     : 'severity',
  tech         : 'tech',
  source       : 'source',
  ip           : 'ip',
  cname        : 'cname',
  tag          : 'tag',
  template_id  : 'template_id',
  template     : 'template_id',
  host         : 'host',
  title        : 'title',
};

const STATUS_RANGES = {
  '2xx': { gte: 200, lt: 300 },
  '3xx': { gte: 300, lt: 400 },
  '4xx': { gte: 400, lt: 500 },
  '5xx': { gte: 500, lt: 600 },
};

/** Wildcard / multi-match / field:value text query */
function textQuery(q) {
  if (!q) return null;

  // field:value syntax  e.g.  status_code:403  tech:apache  severity:critical
  const m = q.match(/^(\w+):(.+)$/);
  if (m) {
    const field = FIELD_ALIASES[m[1].toLowerCase()];
    const val   = m[2].trim();
    if (field) {
      if (field === 'status_code') {
        const range = STATUS_RANGES[val.toLowerCase()];
        if (range) return { range: { status_code: range } };
        const code = parseInt(val, 10);
        if (!isNaN(code)) return { term: { status_code: code } };
      }
      if (field === 'port') {
        const n = parseInt(val, 10);
        if (!isNaN(n)) return { term: { port: n } };
      }
      return { term: { [field]: val } };
    }
  }

  // Allow wildcards with * or ?
  if (q.includes('*') || q.includes('?')) {
    return { wildcard: { host: { value: q.toLowerCase(), case_insensitive: true } } };
  }
  return { multi_match: { query: q, fields: ['host', 'url', 'title', 'tech', 'ip', 'cname', 'banner', 'template_id', 'template_name', 'matched_at', 'description'], fuzziness: 'AUTO' } };
}

// ── Import helpers ─────────────────────────────────────────────────────────────

const TOOL_INDEX = {
  subfinder : process.env.IDX_SUBDOMAINS || 'recon-subdomains',
  httpx     : process.env.IDX_HTTP       || 'recon-http',
  naabu     : process.env.IDX_PORTS      || 'recon-ports',
  nuclei    : process.env.IDX_FINDINGS   || 'recon-findings',
};

const TOOL_PARSER = {
  subfinder : subfinder.parse,
  httpx     : httpx.parse,
  naabu     : naabu.parse,
  nuclei    : nuclei.parse,
};

/** Read the first N lines of a file for tool auto-detection */
async function readSampleLines(filePath, n) {
  const lines = [];
  const rl = readline.createInterface({
    input: fs.createReadStream(filePath, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });
  for await (const line of rl) {
    lines.push(line);
    if (lines.length >= n) { rl.close(); break; }
  }
  return lines;
}

/**
 * Stream a file line-by-line, parse in BATCH_SIZE chunks, bulk-index each chunk.
 * Memory usage stays near constant regardless of file size.
 */
async function streamImport(filePath, originalname, toolHint, tag) {
  const sampleLines  = await readSampleLines(filePath, 10);
  const resolvedTool = toolHint === 'auto' ? parser.detectTool(sampleLines) : toolHint;
  const index        = TOOL_INDEX[resolvedTool] || TOOL_INDEX.subfinder;
  const parseFn      = TOOL_PARSER[resolvedTool] || TOOL_PARSER.subfinder;

  let totalIndexed = 0, totalErrors = 0;
  const errorSet = new Set();
  let batch = [], parsedTotal = 0;

  const rl = readline.createInterface({
    input: fs.createReadStream(filePath, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });

  const flushBatch = async () => {
    if (!batch.length) return;
    const docs = parseFn(batch, tag);
    parsedTotal += docs.length;
    if (docs.length) {
      const r = await es.bulkIndex(index, docs);
      totalIndexed += r.indexed;
      totalErrors  += r.errors;
      r.errorDetails.forEach(d => errorSet.add(d));
    }
    batch = [];
  };

  for await (const line of rl) {
    if (line.trim()) batch.push(line);
    if (batch.length >= BATCH_SIZE) await flushBatch();
  }
  await flushBatch(); // remaining lines

  return {
    file        : originalname,
    tool        : resolvedTool,
    index,
    parsed      : parsedTotal,
    indexed     : totalIndexed,
    errors      : totalErrors,
    errorDetails: [...errorSet],
  };
}

// ── POST /api/import ───────────────────────────────────────────────────────────
router.post('/import', upload.array('files', 20), async (req, res) => {
  const { tool = 'auto', tag = '' } = req.body;
  const files = req.files || [];

  if (!files.length) return res.status(400).json({ error: 'No files uploaded' });

  const results = [];

  for (const file of files) {
    try {
      const result = await streamImport(file.path, file.originalname, tool, tag);
      results.push(result);
    } catch (err) {
      results.push({ file: file.originalname, error: err.message });
    } finally {
      fs.unlink(file.path, () => {}); // clean up temp file regardless of outcome
    }
  }

  res.json({ results });
});

// ── GET /api/stats ─────────────────────────────────────────────────────────────
router.get('/stats', async (_req, res) => {
  try {
    const [subdomains, http, ports] = await Promise.all([
      es.count(es.IDX.subdomains).catch(() => 0),
      es.count(es.IDX.http).catch(() => 0),
      es.count(es.IDX.ports).catch(() => 0),
    ]);

    // Findings by severity
    const sevAgg = await es.aggregate(es.IDX.findings, {
      by_severity: { terms: { field: 'severity', size: 10 } },
    }).catch(() => ({ by_severity: { buckets: [] } }));

    const sevMap = {};
    for (const b of sevAgg.by_severity.buckets) sevMap[b.key] = b.doc_count;

    const totalFindings = Object.values(sevMap).reduce((a, b) => a + b, 0);

    res.json({
      subdomains,
      http,
      ports,
      findings  : totalFindings,
      critical  : sevMap.critical || 0,
      high      : sevMap.high     || 0,
      medium    : sevMap.medium   || 0,
      low       : sevMap.low      || 0,
      info      : sevMap.info     || 0,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── GET /api/subdomains ────────────────────────────────────────────────────────
router.get('/subdomains', async (req, res) => {
  try {
    const {
      q, source, ip, has_cname,
      sort = 'last_seen',
      from = 0, size = 50,
    } = req.query;

    const clauses = [
      textQuery(q),
      source ? { terms: { source: source.split(',') } } : null,
      ip     ? { term:  { ip } } : null,
      has_cname === 'true'  ? { exists: { field: 'cname' } }        : null,
      has_cname === 'false' ? { bool: { must_not: { exists: { field: 'cname' } } } } : null,
    ];

    const query = must(clauses).length
      ? { bool: { must: must(clauses) } }
      : { match_all: {} };

    const sortSpec = sort === 'host'
      ? [{ host:      { order: 'asc',  unmapped_type: 'keyword' } }]
      : sort === 'source'
        ? [{ source:  { order: 'asc',  unmapped_type: 'keyword' } }]
        : [{ last_seen: { order: 'desc', unmapped_type: 'date'  } }];

    // Run search + source aggregation in parallel
    const [data, srcAgg] = await Promise.all([
      es.search(es.IDX.subdomains, query, { from: qsInt(from, 0), size: qsInt(size, 50), sort: sortSpec }),
      es.aggregate(es.IDX.subdomains, { sources: { terms: { field: 'source', size: 20 } } }, query)
        .catch(() => ({ sources: { buckets: [] } })),
    ]);

    const sources = {};
    for (const b of srcAgg.sources.buckets) sources[b.key] = b.doc_count;

    res.json({ ...data, aggregations: { sources } });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── GET /api/http ──────────────────────────────────────────────────────────────
router.get('/http', async (req, res) => {
  try {
    const {
      q, status, scheme, port, tls, tech,
      sort = 'last_seen',
      from = 0, size = 50,
    } = req.query;

    // Status filter: '2xx,3xx,4xx,5xx' → ranges
    const statusRanges = status ? status.split(',').map(s => s.trim()) : [];
    const statusClauses = statusRanges.map(s => {
      if (s === '2xx') return { range: { status_code: { gte: 200, lt: 300 } } };
      if (s === '3xx') return { range: { status_code: { gte: 300, lt: 400 } } };
      if (s === '4xx') return { range: { status_code: { gte: 400, lt: 500 } } };
      if (s === '5xx') return { range: { status_code: { gte: 500, lt: 600 } } };
      // exact code
      const code = parseInt(s, 10);
      return isNaN(code) ? null : { term: { status_code: code } };
    }).filter(Boolean);

    // Port filter: '80,443,8080,other'
    const portVals = port ? port.split(',').map(p => p.trim()) : [];
    const knownPorts = [80, 443, 8080, 8443];
    let portClause = null;
    if (portVals.length) {
      const exactPorts = portVals.filter(p => p !== 'other').map(Number).filter(n => !isNaN(n));
      const includeOther = portVals.includes('other');
      if (includeOther && exactPorts.length) {
        portClause = {
          bool: {
            should: [
              { terms: { port: exactPorts } },
              { bool: { must_not: { terms: { port: knownPorts } } } },
            ],
          },
        };
      } else if (includeOther) {
        portClause = { bool: { must_not: { terms: { port: knownPorts } } } };
      } else if (exactPorts.length) {
        portClause = { terms: { port: exactPorts } };
      }
    }

    // TLS filter: 'valid,expired,self-signed'
    const tlsVals = tls ? tls.split(',').map(t => t.trim().toLowerCase()) : [];
    let tlsClause = null;
    if (tlsVals.length) {
      const tlsShouls = [];
      if (tlsVals.includes('valid'))       tlsShouls.push({ term: { tls_valid: true } });
      if (tlsVals.includes('expired'))     tlsShouls.push({ term: { tls_valid: false } });
      if (tlsVals.includes('self-signed')) tlsShouls.push({ term: { tls_self_signed: true } });
      if (tlsShouls.length) tlsClause = { bool: { should: tlsShouls } };
    }

    const clauses = [
      textQuery(q),
      statusClauses.length ? { bool: { should: statusClauses } } : null,
      scheme ? { terms: { scheme: scheme.split(',') } } : null,
      portClause,
      tlsClause,
      tech   ? { terms: { tech: tech.split(',').map(t => t.trim()).filter(Boolean) } } : null,
    ];

    const query = must(clauses).length
      ? { bool: { must: must(clauses) } }
      : { match_all: {} };

    // unmapped_type prevents "No mapping found" on auto-created indices
    const sortSpec = sort === 'status'
      ? [{ status_code: { order: 'asc',  unmapped_type: 'integer' } }]
      : sort === 'host'
        ? [{ host:        { order: 'asc',  unmapped_type: 'keyword' } }]
        : [{ last_seen:   { order: 'desc', unmapped_type: 'date'    } }];

    // Run search + tech aggregation in parallel
    const [data, techAgg, statusAgg] = await Promise.all([
      es.search(es.IDX.http, query, { from: qsInt(from, 0), size: qsInt(size, 50), sort: sortSpec }),
      es.aggregate(es.IDX.http, { techs: { terms: { field: 'tech', size: 50 } } })
        .catch(() => ({ techs: { buckets: [] } })),
      es.aggregate(es.IDX.http, {
        by_status: { range: {
          field: 'status_code',
          ranges: [
            { key: '2xx', from: 200, to: 300 },
            { key: '3xx', from: 300, to: 400 },
            { key: '4xx', from: 400, to: 500 },
            { key: '5xx', from: 500, to: 600 },
          ],
        } },
      }).catch(() => ({ by_status: { buckets: [] } })),
    ]);

    const techs = {};
    for (const b of techAgg.techs.buckets) techs[b.key] = b.doc_count;

    const statusCounts = {};
    for (const b of statusAgg.by_status.buckets) statusCounts[b.key] = b.doc_count;

    res.json({ ...data, aggregations: { techs, status: statusCounts } });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── GET /api/ports ─────────────────────────────────────────────────────────────
router.get('/ports', async (req, res) => {
  try {
    const { q, port, protocol, service, range, from = 0, size = 50 } = req.query;

    // Port range filter
    let rangeClause = null;
    if (range) {
      const rangeMap = {
        'well-known': { gte: 1, lte: 1023 },
        'registered': { gte: 1024, lte: 49151 },
        'dynamic'   : { gte: 49152, lte: 65535 },
      };
      const r = rangeMap[range.toLowerCase()];
      if (r) rangeClause = { range: { port: r } };
    }

    // Specific ports: '80,443,22'
    const portVals = port ? port.split(',').map(Number).filter(n => !isNaN(n)) : [];

    const clauses = [
      textQuery(q),
      portVals.length ? { terms: { port: portVals } } : null,
      rangeClause,
      protocol ? { term: { protocol } } : null,
      service  ? { term: { service  } } : null,
    ];

    const query = must(clauses).length
      ? { bool: { must: must(clauses) } }
      : { match_all: {} };

    const [data, portAgg] = await Promise.all([
      es.search(es.IDX.ports, query, {
        from: qsInt(from, 0), size: qsInt(size, 50),
        sort: [{ port: { order: 'asc', unmapped_type: 'integer' } }],
      }),
      es.aggregate(es.IDX.ports, { top_ports: { terms: { field: 'port', size: 20 } } })
        .catch(() => ({ top_ports: { buckets: [] } })),
    ]);

    const topPorts = {};
    for (const b of portAgg.top_ports.buckets) topPorts[b.key] = b.doc_count;

    res.json({ ...data, aggregations: { top_ports: topPorts } });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── GET /api/findings ──────────────────────────────────────────────────────────
router.get('/findings', async (req, res) => {
  try {
    const {
      q, severity, tag: tagFilter,
      sort = 'severity',
      from = 0, size = 50,
    } = req.query;

    const sevOrder = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };

    const severities = severity ? severity.split(',').map(s => s.trim().toLowerCase()) : [];

    const clauses = [
      textQuery(q),
      severities.length ? { terms: { severity: severities } } : null,
      tagFilter ? { term: { tag: tagFilter } } : null,
    ];

    const query = must(clauses).length
      ? { bool: { must: must(clauses) } }
      : { match_all: {} };

    const sortSpec = sort === 'host'
      ? [{ host: 'asc' }]
      : [{ '@timestamp': 'desc' }];

    const [data, sevAgg] = await Promise.all([
      es.search(es.IDX.findings, query, { from: qsInt(from, 0), size: qsInt(size, 50), sort: sortSpec }),
      es.aggregate(es.IDX.findings, { by_severity: { terms: { field: 'severity', size: 10 } } })
        .catch(() => ({ by_severity: { buckets: [] } })),
    ]);

    // Sort buckets by severity weight
    const sevCounts = {};
    for (const b of sevAgg.by_severity.buckets) sevCounts[b.key] = b.doc_count;

    res.json({ ...data, aggregations: { severity: sevCounts } });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── GET /api/search (global cross-index) ──────────────────────────────────────
router.get('/search', async (req, res) => {
  try {
    const { q, from = 0, size = 20 } = req.query;
    if (!q) return res.json({ total: 0, hits: [] });

    const baseQ = textQuery(q);

    const indices = [
      { index: es.IDX.subdomains, type: 'subdomain' },
      { index: es.IDX.http,       type: 'http'      },
      { index: es.IDX.ports,      type: 'port'      },
      { index: es.IDX.findings,   type: 'finding'   },
    ];

    const searches = await Promise.all(
      indices.map(({ index, type }) =>
        es.search(index, baseQ, { from: qsInt(from, 0), size: qsInt(size, 20) })
          .then(r => r.hits.map(h => ({ ...h, _type: type })))
          .catch(() => [])
      )
    );

    const hits    = searches.flat();
    const total   = searches.reduce((acc, s) => acc + s.length, 0);

    res.json({ total, hits });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── GET /api/ping ──────────────────────────────────────────────────────────────
router.get('/ping', async (_req, res) => {
  try {
    await es.ping();
    res.json({ ok: true, message: 'Elasticsearch reachable' });
  } catch (err) {
    res.status(503).json({ ok: false, error: err.message });
  }
});

module.exports = router;
