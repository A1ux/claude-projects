'use strict';

const { Client } = require('@elastic/elasticsearch');

const client = new Client({
  node: process.env.ES_URL || 'http://localhost:9200',
  auth: (process.env.ES_USER && process.env.ES_PASS)
    ? { username: process.env.ES_USER, password: process.env.ES_PASS }
    : undefined,
  tls: process.env.ES_TLS_SKIP === 'true'
    ? { rejectUnauthorized: false }
    : undefined,
});

// ── Index names ────────────────────────────────────────────────────────────────
const IDX = {
  subdomains : process.env.IDX_SUBDOMAINS || 'recon-subdomains',
  http       : process.env.IDX_HTTP       || 'recon-http',
  ports      : process.env.IDX_PORTS      || 'recon-ports',
  findings   : process.env.IDX_FINDINGS   || 'recon-findings',
};

// ── Mappings ───────────────────────────────────────────────────────────────────
const MAPPINGS = {
  [IDX.subdomains]: {
    mappings: {
      properties: {
        host       : { type: 'keyword' },
        input      : { type: 'keyword' },
        ip         : { type: 'keyword' },
        cname      : { type: 'keyword' },
        source     : { type: 'keyword' },
        tag        : { type: 'keyword' },
        first_seen : { type: 'date'    },
        last_seen  : { type: 'date'    },
        '@timestamp': { type: 'date'  },
      },
    },
  },

  [IDX.http]: {
    mappings: {
      properties: {
        url            : { type: 'keyword' },
        host           : { type: 'keyword' },
        input          : { type: 'keyword' },
        title          : { type: 'text', fields: { keyword: { type: 'keyword', ignore_above: 512 } } },
        status_code    : { type: 'integer' },
        content_length : { type: 'long'    },
        content_type   : { type: 'keyword' },
        server         : { type: 'keyword' },
        webserver      : { type: 'keyword' },
        tech           : { type: 'keyword' },
        ip             : { type: 'keyword' },
        cname          : { type: 'keyword' },
        port           : { type: 'integer' },
        scheme         : { type: 'keyword' },
        words          : { type: 'integer' },
        lines          : { type: 'integer' },
        tls_expiry     : { type: 'date'    },
        tls_valid      : { type: 'boolean' },
        tls_subject    : { type: 'keyword' },
        tls_issuer     : { type: 'keyword' },
        tls_self_signed: { type: 'boolean' },
        cdn            : { type: 'boolean' },
        cdn_name       : { type: 'keyword' },
        cdn_type       : { type: 'keyword' },
        response_time  : { type: 'keyword' },
        location       : { type: 'keyword' },
        tag            : { type: 'keyword' },
        first_seen     : { type: 'date'    },
        last_seen      : { type: 'date'    },
        '@timestamp'   : { type: 'date'   },
      },
    },
  },

  [IDX.ports]: {
    mappings: {
      properties: {
        host       : { type: 'keyword' },
        ip         : { type: 'keyword' },
        port       : { type: 'integer' },
        protocol   : { type: 'keyword' },
        service    : { type: 'keyword' },
        state      : { type: 'keyword' },
        banner     : { type: 'text', fields: { keyword: { type: 'keyword', ignore_above: 512 } } },
        tls        : { type: 'boolean' },
        tag        : { type: 'keyword' },
        first_seen : { type: 'date'    },
        last_seen  : { type: 'date'    },
        '@timestamp': { type: 'date'  },
      },
    },
  },

  [IDX.findings]: {
    mappings: {
      properties: {
        template_id       : { type: 'keyword' },
        template_name     : { type: 'keyword' },
        severity          : { type: 'keyword' },
        matched_at        : { type: 'keyword' },
        url               : { type: 'keyword' },
        host              : { type: 'keyword' },
        ip                : { type: 'keyword' },
        port              : { type: 'integer' },
        scheme            : { type: 'keyword' },
        tags              : { type: 'keyword' },
        description       : { type: 'text'    },
        matcher_name      : { type: 'keyword' },
        extracted_results : { type: 'keyword' },
        curl_command      : { type: 'keyword' },
        reference         : { type: 'keyword' },
        type              : { type: 'keyword' },
        request           : { type: 'text'    },
        response          : { type: 'text'    },
        tag               : { type: 'keyword' },
        '@timestamp'      : { type: 'date'   },
      },
    },
  },
};

// ── Bootstrap indices ──────────────────────────────────────────────────────────
async function ensureIndices() {
  for (const [index, body] of Object.entries(MAPPINGS)) {
    try {
      const exists = await client.indices.exists({ index });
      if (!exists) {
        await client.indices.create({ index, ...body });
        console.log(`[ES] Created index: ${index}`);
      } else {
        // Push any new fields into existing mapping (safe – cannot change types, only add)
        try {
          await client.indices.putMapping({ index, properties: body.mappings.properties });
          console.log(`[ES] Mapping updated: ${index}`);
        } catch (merr) {
          console.warn(`[ES] Could not update mapping for ${index}: ${merr.message}`);
        }
      }
    } catch (err) {
      console.warn(`[ES] ensureIndices failed for ${index}: ${err.message}`);
    }
  }
}

// ── Ping ───────────────────────────────────────────────────────────────────────
async function ping() {
  await client.ping();
}

// ── Bulk index documents ───────────────────────────────────────────────────────
async function bulkIndex(index, docs) {
  if (!docs.length) return { indexed: 0, errors: 0, errorDetails: [] };

  const operations = docs.flatMap(doc => {
    const { _id, ...source } = doc;
    const meta = { _index: index };
    if (_id) meta._id = _id;
    return [{ index: meta }, source];
  });
  const result = await client.bulk({ refresh: true, operations });

  const errorItems  = result.items.filter(i => i.index?.error);
  const errors      = errorItems.length;
  // Collect unique human-readable reasons (deduplicated)
  const errorDetails = [...new Set(
    errorItems.map(i => i.index.error?.reason || i.index.error?.type).filter(Boolean)
  )];

  return { indexed: docs.length - errors, errors, errorDetails };
}

// ── Search helper ──────────────────────────────────────────────────────────────
async function search(index, query, { from = 0, size = 50, sort } = {}) {
  const params = { index, from, size, query, track_total_hits: true };
  if (sort) params.sort = sort;
  let result;
  try {
    result = await client.search(params);
  } catch (err) {
    // Return empty set when the index simply doesn't exist yet
    if (err.meta?.body?.error?.type === 'index_not_found_exception' ||
        err.message?.includes('index_not_found_exception')) {
      return { total: 0, hits: [] };
    }
    throw err;
  }
  const totalVal = result.hits.total && typeof result.hits.total === 'object'
    ? result.hits.total.value
    : (result.hits.total ?? 0);
  return {
    total : totalVal,
    hits  : result.hits.hits.map(h => ({ _id: h._id, ...h._source })),
  };
}

// ── Aggregation helper ─────────────────────────────────────────────────────────
async function aggregate(index, aggs, query = { match_all: {} }) {
  const result = await client.search({ index, size: 0, query, aggs });
  return result.aggregations;
}

// ── Count helper ───────────────────────────────────────────────────────────────
async function count(index, query = { match_all: {} }) {
  try {
    const result = await client.count({ index, query });
    return result.count;
  } catch (err) {
    if (err.meta?.body?.error?.type === 'index_not_found_exception' ||
        err.message?.includes('index_not_found_exception')) {
      return 0;
    }
    throw err;
  }
}

module.exports = { client, IDX, ensureIndices, ping, bulkIndex, search, aggregate, count };
