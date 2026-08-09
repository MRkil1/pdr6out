'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const { buildConfigJson, patchPayload, findConfigMarker } = require('./patcher');
const { extractPkgInfo } = require('./pkginfo');

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const PAYLOAD_TEMPLATE =
  process.env.PDR6_PAYLOAD || path.join(ROOT, '..', 'Payload', 'payload.bin');

const PORT = Number(process.env.PORT || process.env.PDR6_PORT || 3000);

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function readBody(req, limit = 256 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch (e) {
        reject(new Error('invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, code, data) {
  const body = JSON.stringify(data);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
};

async function serveStatic(req, res, pathname) {
  if (pathname === '/') pathname = '/index.html';
  const file = path.join(PUBLIC_DIR, path.normalize(pathname));
  if (!file.startsWith(PUBLIC_DIR)) {
    sendJson(res, 403, { ok: false, message: 'forbidden' });
    return;
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found');
      return;
    }
    const ext = path.extname(file).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    res.end(data);
  });
}

// ---------------------------------------------------------------------------
// Best-effort: guess the package size with an HTTP HEAD request
// ---------------------------------------------------------------------------

function fetchContentLength(url, timeoutMs = 8000, redirectsLeft = 5) {
  return new Promise((resolve) => {
    const parsed = new URL(url);
    const mod = parsed.protocol === 'https:' ? require('https') : require('http');
    const req = mod.request(
      parsed,
      { method: 'HEAD', timeout: timeoutMs, headers: { 'User-Agent': 'pdr6/1.0' } },
      (res) => {
        res.resume();
        if ([301, 302, 307, 308].includes(res.statusCode)) {
          const loc = res.headers.location;
          if (loc && redirectsLeft > 0) {
            try {
              const next = new URL(loc, url).href;
              resolve(fetchContentLength(next, timeoutMs, redirectsLeft - 1));
              return;
            } catch { /* fall through */ }
          }
          resolve(0);
          return;
        }
        const len = Number(res.headers['content-length']);
        resolve(Number.isFinite(len) && len > 0 ? len : 0);
      }
    );
    req.on('timeout', () => { try { req.destroy(); } catch { /* ignore */ } resolve(0); });
    req.on('error', () => resolve(0));
    req.end();
  });
}

function defaultNameFromUrl(url) {
  try {
    const p = path.posix.basename(new URL(url).pathname);
    if (p && p.length > 0) return decodeURIComponent(p);
  } catch { /* ignore */ }
  return '';
}

// ---------------------------------------------------------------------------
// API handlers
// ---------------------------------------------------------------------------

/**
 * Build the patched payload.bin (with the PKG URL embedded) and return the
 * raw bytes. The actual delivery to GoldHEN happens from the PS4's own
 * browser: the page POSTs these bytes to http://127.0.0.1:9090, because the
 * GoldHEN BinLoader server only listens on the console's loopback.
 */
async function handlePayload(body) {
  let url = (body.url || '').toString().trim();
  const warnings = [];

  if (!url) return { ok: false, message: 'PKG URL is required' };

  let parsed;
  try {
    parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { ok: false, message: 'the URL must start with http:// or https://' };
    }
    // A trailing slash changes the "file extension" the PS4's BGFT sees and
    // makes the URL fail on the console with 0x80990033. Drop it and any
    // stray whitespace-only path segments.
    url = url.replace(/\/+$/, '');
    parsed = new URL(url);
  } catch {
    return { ok: false, message: 'invalid PKG URL' };
  }

  // BGFT rejects any content URL whose last path segment does not end in
  // ".pkg"/".PKG" with SCE_BGFT_ERROR_HTTP_UNACCEPTABLE_EXT (0x80990033,
  // CE-32942-0). Refuse to build a payload that is guaranteed to fail.
  if (!/\.pkg$/i.test(parsed.pathname)) {
    return {
      ok: false,
      message:
        'BGFT (the PS4 downloader) requires the URL to end with ".pkg". ' +
        `Current URL ends with "${parsed.pathname.split('/').pop() || '(empty)'}" — ` +
        'fix the link and try again (error 0x80990033 / CE-32942-0).',
    };
  }

  // Optional metadata. Sizes are auto-detected when not supplied.
  let size = body.size != null && body.size !== '' ? Number(body.size) : 0;
  let name = (body.name || '').toString().trim();
  let id = (body.id || '').toString().trim();
  const userPkgType = (body.pkgType || '').toString().trim();
  let pkgType = userPkgType || 'PS4GD';

  // Best-effort: pull Content ID / title / package type / size straight from
  // the pkg (following any redirects). Never fatal — if it fails we keep the
  // user-supplied/default values.
  let info = null;
  if (!id || !name || !userPkgType || !size) {
    try {
      info = await extractPkgInfo(url);
      if (!id) id = info.id;
      if (!name) name = info.name;
      if (!userPkgType && info.pkgType) pkgType = info.pkgType;
      if (!size && info.size) size = info.size;
    } catch (e) {
      warnings.push(`Could not read the PKG from this machine: ${e.message}`);
      console.log(`[pkginfo] auto-detect skipped: ${e.message}`);
    }
  }

  if (!size || size <= 0) {
    size = await fetchContentLength(url);
    if (!size) {
      warnings.push(
        'Could not determine the package size. If the console shows a download error, check that the file is reachable at that URL.'
      );
    }
  }
  if (!name) name = defaultNameFromUrl(url);

  const configJson = buildConfigJson({ url, name, id, size, pkgType });

  let template;
  try {
    template = fs.readFileSync(PAYLOAD_TEMPLATE);
  } catch (e) {
    return { ok: false, message: `cannot read payload template: ${e.message}` };
  }
  if (findConfigMarker(template) === -1) {
    return { ok: false, message: 'payload template is not a pdr6 payload (missing PDR6CFG marker)' };
  }

  const patched = patchPayload(template, configJson);

  return {
    ok: true,
    buffer: patched,
    sentBytes: patched.length,
    config: { url, name, id, size, pkg_type: pkgType },
    warnings,
    note: 'Open this page from the PS4 browser so the payload can be delivered to GoldHEN on 127.0.0.1:9090.',
  };
}

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------

const server = http.createServer(async (req, res) => {
  const pathname = new URL(req.url, `http://${req.headers.host || 'localhost'}`).pathname;

  if (req.method === 'POST' && pathname === '/api/payload') {
    try {
      const body = await readBody(req);
      const result = await handlePayload(body);
      if (!result.ok) {
        sendJson(res, 400, result);
        return;
      }
      const buffer = result.buffer;
      const meta = JSON.stringify({ ok: true, sentBytes: result.sentBytes, config: result.config, note: result.note, warnings: result.warnings || [] });
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': buffer.length,
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*',
        'X-Pdr6-Meta': Buffer.from(meta).toString('base64'),
      });
      res.end(buffer);
    } catch (e) {
      sendJson(res, 400, { ok: false, message: e.message });
    }
    return;
  }

  if (req.method === 'GET' || req.method === 'HEAD') {
    serveStatic(req, res, pathname);
    return;
  }

  sendJson(res, 405, { ok: false, message: 'method not allowed' });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('pdr6 web interface running on:');
  console.log(`  http://127.0.0.1:${PORT}`);
  console.log(`  http://<this-machine-ip>:${PORT}`);
  console.log('Open the page from the PS4 browser — the payload is delivered by the');
  console.log('page itself to GoldHEN BinLoader on 127.0.0.1:9090 (loopback).');
  console.log(`payload template: ${PAYLOAD_TEMPLATE}`);
});
