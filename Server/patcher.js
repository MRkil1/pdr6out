'use strict';

const fs = require('fs');

const MAGIC = Buffer.from('PDR6CFG', 'ascii');

// Must match Payload/struct.h
const CONFIG_VERSION = 0x01;
const CONFIG_SIZE = 0x1000;
const CONFIG_OFFSET = 8;
const CONFIG_MAX = CONFIG_SIZE - CONFIG_OFFSET - 1;

/**
 * Build the JSON config document that will be embedded inside payload.bin.
 */
function buildConfigJson({ url, name, id, size, pkgType }) {
  const doc = {
    url,
    name: name || '',
    id: id || '',
    size: size != null && !Number.isNaN(Number(size)) ? Number(size) : 0,
    pkg_type: pkgType || 'PS4GD',
  };
  const text = JSON.stringify(doc);
  if (Buffer.byteLength(text, 'utf8') > CONFIG_MAX) {
    throw new Error(
      `config too large (${Buffer.byteLength(text, 'utf8')} > ${CONFIG_MAX} bytes)`
    );
  }
  return text;
}

/**
 * Locate the pdr6 embedded-config marker inside the compiled payload.bin.
 * Returns the byte offset or -1.
 */
function findConfigMarker(buffer) {
  const marker = Buffer.concat([MAGIC, Buffer.from([CONFIG_VERSION])]);
  return buffer.indexOf(marker);
}

/**
 * Patch a fresh copy of the template payload.bin with the given JSON config.
 * Returns a new Buffer containing the ready-to-send payload.
 */
function patchPayload(template, configJson) {
  const idx = findConfigMarker(template);
  if (idx === -1) {
    throw new Error('PDR6CFG marker not found — is this a pdr6 payload?');
  }

  const out = Buffer.from(template);
  // Clear the whole config region first, then write the JSON.
  out.fill(0, idx + CONFIG_OFFSET, idx + CONFIG_SIZE);
  const jsonBuf = Buffer.from(configJson, 'utf8');
  jsonBuf.copy(out, idx + CONFIG_OFFSET);
  return out;
}

module.exports = { buildConfigJson, patchPayload, findConfigMarker, CONFIG_MAX };
