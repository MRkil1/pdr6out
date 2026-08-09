'use strict';

// Best-effort extraction of PKG metadata (Content ID, title, package type)
// straight from a remote .pkg URL. Only the bytes that are actually needed are
// fetched over HTTP Range requests, so this is cheap even for multi-GB games.
//
// PS4 PKG layout (big-endian):
//   0x00  magic "7F434E54"
//   0x04  pkg_type
//   0x10  pkg_file_count
//   0x14  pkg_entry_count
//   0x18  pkg_sc_entry_count
//   0x1c  pkg_content_size
//   0x20  pkg_content_offset
//   0x28  pkg_file_table_offset
//   0x2c  pkg_file_table_size
//   0x30  pkg_entry_table_offset
//   0x34  pkg_entry_table_size
//   ...   content_id (0x40 in fpkg builds)
//
// Entry table (one 0x20-byte record per file):
//   0x00  entry_id          (PARAM.SFO == 0x1000)
//   0x04  filename_offset   (into the filename string table)
//   0x08  flags
//   0x10  pkg_offset        (file offset of the data)
//   0x14  pkg_size

const http = require('http');
const https = require('https');

const SFO_MAGIC = Buffer.from([0x00, 0x50, 0x53, 0x46]); // "\0PSF"

function fetchRange(url, start, end, timeoutMs = 8000, redirectsLeft = 5) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const mod = parsed.protocol === 'https:' ? https : http;
    const req = mod.request(
      parsed,
      {
        method: 'GET',
        timeout: timeoutMs,
        headers: { 'User-Agent': 'pdr6/1.0', Range: `bytes=${start}-${end}` },
      },
      (res) => {
        // Follow redirects (301/302/307/308). The whole point of a
        // ".pkg" PHP link is to 302 to the real package (often HTTPS),
        // which the PS4's BGFT itself also follows — so we must too.
        if ([301, 302, 307, 308].includes(res.statusCode)) {
          res.resume();
          const loc = res.headers.location;
          if (!loc) {
            reject(new Error(`HTTP ${res.statusCode} without a Location header`));
            return;
          }
          if (redirectsLeft <= 0) {
            reject(new Error('too many redirects'));
            return;
          }
          let next;
          try {
            next = new URL(loc, url).href;
          } catch {
            reject(new Error(`invalid redirect location: ${loc}`));
            return;
          }
          fetchRange(next, start, end, timeoutMs, redirectsLeft - 1).then(resolve, reject);
          return;
        }

        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          if (res.statusCode !== 206 && res.statusCode !== 200) {
            reject(new Error(`HTTP ${res.statusCode} while reading ${start}-${end}`));
            return;
          }
          // Total size: prefer Content-Range ("bytes a-b/TOTAL"), then
          // Content-Length. For a 206 this gives the real full-file size
          // without downloading anything.
          let totalSize = 0;
          const cr = res.headers['content-range'];
          if (cr) {
            const m = /\/(\d+)\s*$/.exec(cr);
            if (m) totalSize = Number(m[1]);
          }
          if (!totalSize && res.headers['content-length']) {
            totalSize = Number(res.headers['content-length']);
          }
          resolve({ buf, totalSize, statusCode: res.statusCode });
        });
      }
    );
    req.on('timeout', () => {
      try { req.destroy(); } catch { /* ignore */ }
      reject(new Error('timeout'));
    });
    req.on('error', reject);
    req.end();
  });
}

/**
 * Parse a PARAM.SFO starting at `base` inside `buf`. Returns a map of
 * key -> string value (decoded per its data_fmt).
 */
function parseSFO(buf, base) {
  if (buf.length < base + 0x14) return {};
  if (!buf.slice(base, base + 4).equals(SFO_MAGIC)) return {};

  const keyTableStart = buf.readUInt32LE(base + 0x08);
  const dataTableStart = buf.readUInt32LE(base + 0x0c);
  const count = buf.readUInt32LE(base + 0x10);

  const out = {};
  for (let i = 0; i < count; i++) {
    const e = base + 0x14 + i * 0x10;
    if (e + 0x10 > buf.length) break;

    const keyOff = buf.readUInt16LE(e + 0x00);
    const fmt = buf.readUInt16LE(e + 0x02);
    const dataLen = buf.readUInt32LE(e + 0x04);
    const dataOff = buf.readUInt32LE(e + 0x0c);

    const keyStart = base + keyTableStart + keyOff;
    let keyEnd = keyStart;
    while (keyEnd < buf.length && buf[keyEnd] !== 0) keyEnd++;
    const key = buf.slice(keyStart, keyEnd).toString('utf8');

    const valueStart = base + dataTableStart + dataOff;
    let value;
    // PS4 PARAM.SFO format codes: 0x0204 = UTF-8 string, 0x0404 = binary
    // (uint32). Classic SFO uses 0x0004 (UTF-8) and 0x0002 (integer).
    if (fmt === 0x0404 || fmt === 0x0002) {
      value = String(buf.readUInt32LE(valueStart));
    } else {
      // UTF-8 string (0x0004 / 0x0204 / 0x0005 / anything else)
      value = buf.slice(valueStart, valueStart + dataLen).toString('utf8').replace(/\0+$/g, '');
    }
    out[key] = value;
  }
  return out;
}

/**
 * Locate PARAM.SFO inside the remote pkg. Returns { offset, size }.
 * Prefers the entry table when the header advertises one; otherwise scans an
 * adaptively growing prefix for the unique "\0PSF" magic.
 */
async function findSfo(url, header) {
  const entryTableOffset = header.readUInt32BE(0x30);
  const entryTableSize = header.readUInt32BE(0x34);

  if (entryTableOffset > 0 && entryTableSize > 0 && entryTableSize <= 0x100000) {
    const et = (await fetchRange(url, entryTableOffset, entryTableOffset + entryTableSize - 1)).buf;
    for (let o = 0; o + 0x20 <= et.length; o += 0x20) {
      if (et.readUInt32BE(o) === 0x1000) {
        const offset = et.readUInt32BE(o + 0x10);
        const size = et.readUInt32BE(o + 0x14);
        if (offset > 0 && size > 0 && size <= 0x1000000) {
          return { offset, size };
        }
      }
    }
  }

  let size = 0x4000;
  const max = 8 * 1024 * 1024;
  let buf = null;
  while (size <= max) {
    buf = (await fetchRange(url, 0, size - 1)).buf;
    const idx = buf.indexOf(SFO_MAGIC);
    if (idx !== -1) return { offset: idx, size: 0, buf };
    if (buf.length < size) break; // end of file reached
    size *= 4;
  }
  throw new Error('PARAM.SFO not found (prefix scan exhausted)');
}

/**
 * Extract metadata from a remote pkg URL.
 * Returns { id, name, pkgType, titleId, category, size } (id/name/pkgType may be
 * empty strings if the SFO does not carry them; size is the full-file size seen
 * over HTTP, 0 if the server did not report one).
 */
async function extractPkgInfo(url) {
  const headerFetch = await fetchRange(url, 0, 0x3ff);
  const header = headerFetch.buf;
  if (header.length < 0x400 || header.readUInt32BE(0) !== 0x7f434e54) {
    throw new Error('not a PS4 PKG (bad magic)');
  }

  const sfoLoc = await findSfo(url, header);

  // Build a buffer positioned exactly at the start of the SFO.
  let prefix;
  if (sfoLoc.buf) {
    prefix = sfoLoc.buf.slice(sfoLoc.offset);
  } else {
    prefix = (await fetchRange(url, sfoLoc.offset, sfoLoc.offset + 0x1000)).buf;
  }

  let sfo = parseSFO(prefix, 0);
  if (Object.keys(sfo).length === 0) {
    // SFO extends past the initial chunk: fetch its full extent.
    const required = requiredSfoSize(prefix);
    if (required > prefix.length) {
      const full = (await fetchRange(url, sfoLoc.offset, sfoLoc.offset + required - 1)).buf;
      sfo = parseSFO(full, 0);
    }
  }

  const category = sfo.CATEGORY || '';
  return {
    id: sfo.CONTENT_ID || '',
    name: sfo.TITLE || '',
    titleId: sfo.TITLE_ID || '',
    category,
    pkgType: category ? `PS4${category.toUpperCase()}` : '',
    size: headerFetch.totalSize || 0,
  };
}

/**
 * Compute how many bytes of the SFO are actually needed (largest
 * data_offset + data_len seen across all entries).
 */
function requiredSfoSize(buf) {
  const count = buf.readUInt32LE(0x10);
  const dataTableStart = buf.readUInt32LE(0x0c);
  let max = dataTableStart;
  for (let i = 0; i < count; i++) {
    const e = 0x14 + i * 0x10;
    if (e + 0x10 > buf.length) break;
    const dataLen = buf.readUInt32LE(e + 0x04);
    const dataOff = buf.readUInt32LE(e + 0x0c);
    const end = dataTableStart + dataOff + dataLen;
    if (end > max) max = end;
  }
  return max + 1;
}

module.exports = { extractPkgInfo, parseSFO, requiredSfoSize };
