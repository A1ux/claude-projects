'use strict';

// Load .env if dotenv is installed (optional – set env vars directly otherwise)
try { require('dotenv').config(); } catch (_) {}

const express = require('express');
const cors    = require('cors');
const path    = require('path');
const es      = require('./services/es');
const api     = require('./routes/api');

const app  = express();
const PORT = process.env.PORT || 3000;

// ── Middleware ──────────────────────────────────────────────────────────────────
app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));

// ── Serve static frontend ───────────────────────────────────────────────────────
app.use(express.static(path.join(__dirname)));

// ── API routes ─────────────────────────────────────────────────────────────────
app.use('/api', api);

// ── Catch-all → index.html ─────────────────────────────────────────────────────
app.get('*', (_req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

// ── Boot ───────────────────────────────────────────────────────────────────────
async function start() {
  try {
    console.log('[ES] Connecting to Elasticsearch...');
    await es.ping();
    console.log('[ES] Connected.');

    await es.ensureIndices();
    console.log('[ES] Indices ready.');
  } catch (err) {
    console.warn(`[ES] Warning: ${err.message}`);
    console.warn('[ES] Server will start but ES may be unavailable.');
  }

  app.listen(PORT, () => {
    console.log(`\n  RECON platform running → http://localhost:${PORT}\n`);
  });
}

start();
