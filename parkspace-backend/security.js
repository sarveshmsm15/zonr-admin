'use strict';
const crypto = require('node:crypto');

class HttpError extends Error {
  constructor(status, publicMessage) {
    super(publicMessage); this.status = status; this.publicMessage = publicMessage;
  }
}

function applyHeaders(req, res, {production = process.env.NODE_ENV === 'production'} = {}) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob:; connect-src 'self'; font-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; object-src 'none'");
  res.setHeader('Cache-Control', 'no-store');
  if (production) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
}

function normalizeOrigins(origins) {
  const values = Array.isArray(origins) ? origins : String(origins || '').split(',');
  return new Set(values.map(value => value.trim()).filter(Boolean).map(value => {
    let url;
    try { url = new URL(value); } catch { throw new Error('Invalid allowed origin configuration'); }
    if (!['https:', 'http:'].includes(url.protocol) || url.origin !== value || url.username || url.password)
      throw new Error('Allowed origins must be exact HTTP or HTTPS origins');
    return value;
  }));
}

function applyCors(req, res, {production = process.env.NODE_ENV === 'production',
  origins = process.env.PARKSPACE_ALLOWED_ORIGINS || process.env.PARKSPACE_WEB_ORIGIN,
  port = 8787} = {}) {
  const allow = normalizeOrigins(origins);
  allow.add('https://sarveshmsm15.github.io');
  if (!production) for (const origin of [`http://localhost:${port}`, `http://127.0.0.1:${port}`,
    'http://localhost:8090', 'http://127.0.0.1:8090']) allow.add(origin);
  const origin = req.headers.origin;
  if (!origin) return true; // Native mobile clients do not send browser origins; authentication still applies.
  res.setHeader('Vary', 'Origin');
  if (typeof origin !== 'string' || !allow.has(origin)) {
    res.writeHead(403, {'Content-Type': 'application/json; charset=utf-8'});
    res.end(JSON.stringify({error: 'Origin not allowed'})); return false;
  }
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Admin-Key, X-Verification-Token');
  res.setHeader('Access-Control-Max-Age', '600');
  return true;
}

function validateJsonObject(data, {maxDepth = 8, maxKeys = 128, maxItems = 256,
  maxStringLength = 12 * 1024 * 1024} = {}) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new HttpError(400, 'A JSON object is required');
  let keys = 0;
  function inspect(value, depth) {
    if (depth > maxDepth) throw new HttpError(400, 'Request nesting exceeds the limit');
    if (typeof value === 'string' && value.length > maxStringLength) throw new HttpError(413, 'Request value exceeds the limit');
    if (typeof value === 'number' && !Number.isFinite(value)) throw new HttpError(400, 'Invalid number');
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value) && value.length > maxItems) throw new HttpError(400, 'Too many request items');
    for (const [key, child] of Object.entries(value)) {
      if (!Array.isArray(value) && ++keys > maxKeys) throw new HttpError(400, 'Too many request fields');
      if (key.startsWith('$') || key.includes('.') || ['__proto__', 'constructor', 'prototype'].includes(key))
        throw new HttpError(400, 'Invalid request field');
      inspect(child, depth + 1);
    }
  }
  inspect(data, 0); return data;
}

async function readJson(req, maxBytes = 16 * 1024) {
  const rejectInput = (status, message) => { req.resume?.(); throw new HttpError(status, message); };
  const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (type !== 'application/json') rejectInput(415, 'Use application/json');
  if (req.headers['content-encoding'] && req.headers['content-encoding'] !== 'identity')
    rejectInput(415, 'Compressed request bodies are not supported');
  const contentLength = req.headers['content-length'];
  if (contentLength !== undefined && (!/^\d+$/.test(String(contentLength)) || Number(contentLength) > maxBytes))
    rejectInput(413, 'Request exceeds the size limit');
  let size = 0; const chunks = [];
  const stream = typeof req.iterator === 'function' ? req.iterator({destroyOnReturn: false}) : req;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > maxBytes) { req.resume?.(); throw new HttpError(413, 'Request exceeds the size limit'); }
    chunks.push(chunk);
  }
  let data;
  try { data = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(Buffer.concat(chunks))); }
  catch { throw new HttpError(400, 'Invalid JSON request'); }
  return validateJsonObject(data);
}

function clientAddress(req, trustedProxyAddresses = []) {
  const remote = req.socket?.remoteAddress || 'unknown';
  if (!trustedProxyAddresses.includes(remote)) return remote;
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded !== 'string' || forwarded.length > 1024) return remote;
  const addresses = forwarded.split(',').map(value => value.trim());
  const net = require('node:net');
  if (addresses.some(value => !net.isIP(value))) return remote;
  // Walk toward the client from the nearest proxy; stop at the first untrusted hop.
  let address = remote;
  for (let index = addresses.length - 1; index >= 0 && trustedProxyAddresses.includes(address); index--)
    address = addresses[index];
  return address;
}

function createRateLimiter({now = Date.now, maxEntries = 10000, trustedProxyAddresses = [],
  policies = {general: {limit: 240, windowMs: 60000}, login: {limit: 20, windowMs: 900000},
    signup: {limit: 8, windowMs: 900000}, recovery: {limit: 15, windowMs: 900000},
    upload: {limit: 30, windowMs: 900000}, admin: {limit: 120, windowMs: 60000}}} = {}) {
  const buckets = new Map();
  function consume(key, policy, time) {
    let bucket = buckets.get(key);
    if (!bucket || bucket.until <= time) {
      if (!bucket && buckets.size >= maxEntries) return {allowed: false, retryAfter: 60};
      bucket = {count: 0, until: time + policy.windowMs}; buckets.set(key, bucket);
    }
    if (bucket.count >= policy.limit) return {allowed: false, retryAfter: Math.max(1, Math.ceil((bucket.until - time) / 1000))};
    bucket.count++; return {allowed: true, retryAfter: 0};
  }
  return {
    check(req, pathname) {
      const time = now();
      for (const [key, bucket] of buckets) if (bucket.until <= time) buckets.delete(key);
      const address = clientAddress(req, trustedProxyAddresses);
      const global = consume(`general:${address}`, policies.general, time);
      if (!global.allowed) return global;
      let scope;
      if (/^\/api\/accounts\/(login|social|phone-verify|challenge)$/.test(pathname)) scope = 'login';
      else if (pathname === '/api/accounts/phone-code') scope = 'signup';
      else if (pathname === '/api/accounts/register') scope = 'signup';
      else if (/^\/api\/accounts\/(forgot-password|reset-password)$/.test(pathname)) scope = 'recovery';
      else if (/^\/api\/admin(?:\/|$)/.test(pathname) || /^\/api\/verifications\/[^/]+\/(review|approve)$/.test(pathname) || req.headers['x-admin-key']) scope = 'admin';
      else if (req.method === 'POST' && (/^\/api\/(hosts|verifications)$/.test(pathname) || pathname.endsWith('/listing'))) scope = 'upload';
      return scope ? consume(`${scope}:${address}`, policies[scope], time) : global;
    },
    get size() { return buckets.size; }
  };
}

function safeError(error) {
  return error instanceof HttpError ? {status: error.status, body: {error: error.publicMessage}}
    : {status: 500, body: {error: 'Unable to complete the request. Please try again.'}};
}

function validateImage(base64, maxBytes = 4 * 1024 * 1024) {
  if (typeof base64 !== 'string' || !base64 || base64.length > Math.ceil(maxBytes / 3) * 4 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) throw new HttpError(400, 'Provide a valid JPEG or PNG photo below 4 MB');
  const bytes = Buffer.from(base64, 'base64');
  if (!bytes.length || bytes.length > maxBytes || bytes.toString('base64') !== base64)
    throw new HttpError(400, 'Provide a valid JPEG or PNG photo below 4 MB');
  const png = bytes.length >= 45 && bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) &&
    bytes.toString('ascii', 12, 16) === 'IHDR' && bytes.readUInt32BE(8) === 13 &&
    bytes.subarray(-12).equals(Buffer.from('0000000049454e44ae426082', 'hex'));
  if (png) {
    const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
    if (!width || !height || width > 12000 || height > 12000 || width * height > 40000000)
      throw new HttpError(400, 'Photo dimensions exceed the limit');
    return [bytes, 'png'];
  }
  const jpg = bytes.length > 12 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255 &&
    bytes[bytes.length - 2] === 255 && bytes[bytes.length - 1] === 217;
  if (!jpg) throw new HttpError(400, 'Provide a valid JPEG or PNG photo');
  let cursor = 2, dimensions = false;
  while (cursor + 3 < bytes.length) {
    if (bytes[cursor++] !== 255) throw new HttpError(400, 'Invalid JPEG photo');
    while (bytes[cursor] === 255) cursor++;
    const marker = bytes[cursor++];
    if (marker === 0xDA || marker === 0xD9) break;
    if (marker === 0x01 || marker >= 0xD0 && marker <= 0xD8) continue;
    if (cursor + 2 > bytes.length) break;
    const length = bytes.readUInt16BE(cursor);
    if (length < 2 || cursor + length > bytes.length) throw new HttpError(400, 'Invalid JPEG photo');
    if ([0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF].includes(marker)) {
      if (length < 8) throw new HttpError(400, 'Invalid JPEG photo');
      const height = bytes.readUInt16BE(cursor + 3), width = bytes.readUInt16BE(cursor + 5);
      if (!width || !height || width > 12000 || height > 12000 || width * height > 40000000)
        throw new HttpError(400, 'Photo dimensions exceed the limit');
      dimensions = true;
    }
    cursor += length;
  }
  if (!dimensions) throw new HttpError(400, 'Invalid JPEG photo');
  return [bytes, 'jpg'];
}

function constantTimeEqual(value, expected) {
  if (typeof value !== 'string' || typeof expected !== 'string' || !value || !expected || value.length > 4096) return false;
  const left = crypto.createHash('sha256').update(value).digest();
  const right = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(left, right);
}

async function sanitizeImage(base64, maxBytes = 4 * 1024 * 1024) {
  const [input] = validateImage(base64, maxBytes);
  let output;
  try {
    const sharp = require('sharp');
    output = await sharp(input, {limitInputPixels: 40000000, failOn: 'warning', animated: false})
      .rotate().resize({width: 2400, height: 2400, fit: 'inside', withoutEnlargement: true})
      .flatten({background: '#ffffff'}).jpeg({quality: 88, mozjpeg: true}).toBuffer();
  } catch { throw new HttpError(400, 'The photo could not be decoded. Upload a valid JPEG or PNG.'); }
  if (output.length > maxBytes) throw new HttpError(413, 'Processed photo exceeds the size limit');
  return [output, 'jpg'];
}

module.exports = {HttpError, applyHeaders, normalizeOrigins, applyCors, validateJsonObject,
  readJson, clientAddress, createRateLimiter, safeError, validateImage, sanitizeImage, constantTimeEqual};
