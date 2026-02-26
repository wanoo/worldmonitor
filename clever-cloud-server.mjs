#!/usr/bin/env node
/**
 * Clever Cloud unified server — serves the entire World Monitor application
 * (static SPA + sebuf proto API + legacy API handlers) on 0.0.0.0:8080.
 *
 * Build: npm run build:clever-cloud
 * Run:   node clever-cloud-server.mjs
 */

import http, { createServer } from 'node:http';
import https from 'node:https';
import dns from 'node:dns/promises';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { promisify } from 'node:util';
import { brotliCompress, gzipSync } from 'node:zlib';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const brotliCompressAsync = promisify(brotliCompress);

// ── IPv4 fetch patch ──────────────────────────────────────────────────────
// Node.js built-in fetch (undici) tries IPv6 first via Happy Eyeballs.
// Government APIs (EIA, NASA FIRMS, FRED) publish AAAA records but their
// IPv6 endpoints time out, causing ETIMEDOUT. This override ensures ALL
// fetch() calls in dynamically-loaded handler modules use IPv4.

const _originalFetch = globalThis.fetch;

function normalizeRequestBody(body) {
  if (body == null) return null;
  if (typeof body === 'string' || Buffer.isBuffer(body) || body instanceof Uint8Array) return body;
  if (body instanceof URLSearchParams) return body.toString();
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  return body;
}

async function resolveRequestBody(input, init, method, isRequest) {
  if (method === 'GET' || method === 'HEAD') return null;
  if (init?.body != null) return normalizeRequestBody(init.body);
  if (isRequest && input?.body) {
    const clone = typeof input.clone === 'function' ? input.clone() : input;
    const buffer = await clone.arrayBuffer();
    return normalizeRequestBody(buffer);
  }
  return null;
}

function buildSafeResponse(statusCode, statusText, headers, bodyBuffer) {
  const status = Number.isInteger(statusCode) ? statusCode : 500;
  const body = (status === 204 || status === 205 || status === 304) ? null : bodyBuffer;
  return new Response(body, { status, statusText, headers });
}

globalThis.fetch = async function ipv4Fetch(input, init) {
  const isRequest = input && typeof input === 'object' && 'url' in input;
  let url;
  try { url = new URL(typeof input === 'string' ? input : input.url); } catch { return _originalFetch(input, init); }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return _originalFetch(input, init);
  const mod = url.protocol === 'https:' ? https : http;
  const method = init?.method || (isRequest ? input.method : 'GET');
  const body = await resolveRequestBody(input, init, method, isRequest);
  const headers = {};
  const rawHeaders = init?.headers || (isRequest ? input.headers : null);
  if (rawHeaders) {
    const h = rawHeaders instanceof Headers ? Object.fromEntries(rawHeaders.entries())
      : Array.isArray(rawHeaders) ? Object.fromEntries(rawHeaders) : rawHeaders;
    Object.assign(headers, h);
  }
  return new Promise((resolve, reject) => {
    const req = mod.request({
      hostname: url.hostname,
      port: url.port || (url.protocol === 'https:' ? 443 : 80),
      path: url.pathname + url.search,
      method,
      headers,
      family: 4,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        const responseHeaders = new Headers();
        for (const [k, v] of Object.entries(res.headers)) {
          if (v) responseHeaders.set(k, Array.isArray(v) ? v.join(', ') : v);
        }
        try {
          resolve(buildSafeResponse(res.statusCode, res.statusMessage, responseHeaders, buf));
        } catch (error) {
          reject(error);
        }
      });
    });
    req.on('error', reject);
    if (init?.signal) { init.signal.addEventListener('abort', () => req.destroy()); }
    if (body != null) req.write(body);
    req.end();
  });
};

// ── Compression ───────────────────────────────────────────────────────────

function canCompress(headers, body) {
  return body.length > 1024 && !headers['content-encoding'];
}

function appendVary(existing, token) {
  const value = typeof existing === 'string' ? existing : '';
  const parts = value.split(',').map((p) => p.trim()).filter(Boolean);
  if (!parts.some((p) => p.toLowerCase() === token.toLowerCase())) {
    parts.push(token);
  }
  return parts.join(', ');
}

async function maybeCompressResponseBody(body, headers, acceptEncoding = '') {
  if (!canCompress(headers, body)) return body;
  headers['vary'] = appendVary(headers['vary'], 'Accept-Encoding');
  if (acceptEncoding.includes('br')) {
    headers['content-encoding'] = 'br';
    return brotliCompressAsync(body);
  }
  if (acceptEncoding.includes('gzip')) {
    headers['content-encoding'] = 'gzip';
    return gzipSync(body);
  }
  return body;
}

// ── SSRF protection (RSS proxy) ───────────────────────────────────────────

function isPrivateIP(ip) {
  const v4Mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  const addr = v4Mapped ? v4Mapped[1] : ip;
  if (addr === '::1' || addr === '::') return true;
  if (/^f[cd][0-9a-f]{2}:/i.test(addr)) return true;
  if (/^fe[89ab][0-9a-f]:/i.test(addr)) return true;
  const parts = addr.split('.').map(Number);
  if (parts.length !== 4 || parts.some(p => isNaN(p))) return false;
  const [a, b] = parts;
  if (a === 127) return true;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true;
  if (a === 0) return true;
  if (a >= 224) return true;
  return false;
}

async function isSafeUrl(urlString) {
  let parsed;
  try { parsed = new URL(urlString); } catch { return { safe: false, reason: 'Invalid URL' }; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { safe: false, reason: 'Only http and https protocols are allowed' };
  }
  if (parsed.username || parsed.password) {
    return { safe: false, reason: 'URLs with credentials are not allowed' };
  }
  const hostname = parsed.hostname;
  if (hostname === 'localhost' || hostname === '[::1]') {
    return { safe: false, reason: 'Requests to localhost are not allowed' };
  }
  const ipLiteral = hostname.replace(/^\[|\]$/g, '');
  if (isPrivateIP(ipLiteral)) {
    return { safe: false, reason: 'Requests to private/reserved IP addresses are not allowed' };
  }
  let addresses = [];
  try {
    try { const v4 = await dns.resolve4(hostname); addresses = addresses.concat(v4); } catch { /* no A records */ }
    try { const v6 = await dns.resolve6(hostname); addresses = addresses.concat(v6); } catch { /* no AAAA records */ }
    if (addresses.length === 0) return { safe: false, reason: 'Could not resolve hostname' };
    for (const addr of addresses) {
      if (isPrivateIP(addr)) return { safe: false, reason: 'Hostname resolves to a private/reserved IP address' };
    }
  } catch { return { safe: false, reason: 'DNS resolution failed' }; }
  return { safe: true, resolvedAddresses: addresses };
}

// ── Bot filtering ─────────────────────────────────────────────────────────
// Adapted from middleware.ts — blocks bot/crawler traffic on API routes

const BOT_UA =
  /bot|crawl|spider|slurp|archiver|wget|curl\/|python-requests|scrapy|httpclient|go-http|java\/|libwww|perl|ruby|php\/|ahrefsbot|semrushbot|mj12bot|dotbot|baiduspider|yandexbot|sogou|bytespider|petalbot|gptbot|claudebot|ccbot/i;

const SOCIAL_PREVIEW_UA =
  /twitterbot|facebookexternalhit|linkedinbot|slackbot|telegrambot|whatsapp|discordbot|redditbot/i;

const SOCIAL_PREVIEW_PATHS = new Set(['/api/story', '/api/og-story']);
const PUBLIC_API_PATHS = new Set(['/api/version']);

const SOCIAL_IMAGE_UA =
  /Slack-ImgProxy|Slackbot|twitterbot|facebookexternalhit|linkedinbot|telegrambot|whatsapp|discordbot|redditbot/i;

function shouldBlockBot(pathname, ua) {
  if (!pathname.startsWith('/api/') && !pathname.startsWith('/favico/')) return false;

  if (pathname.startsWith('/favico/') || pathname.endsWith('.png')) {
    if (SOCIAL_IMAGE_UA.test(ua)) return false;
  }
  if (SOCIAL_PREVIEW_UA.test(ua) && SOCIAL_PREVIEW_PATHS.has(pathname)) return false;
  if (PUBLIC_API_PATHS.has(pathname)) return false;
  if (BOT_UA.test(ua)) return true;
  if (!ua || ua.length < 10) return true;
  return false;
}

// ── Security headers ──────────────────────────────────────────────────────
// From vercel.json headers config

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'SAMEORIGIN',
  'Strict-Transport-Security': 'max-age=63072000; includeSubDomains; preload',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Content-Security-Policy': "default-src 'self'; connect-src 'self' https: http://localhost:5173 ws: wss: blob: data:; img-src 'self' data: blob: https:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' https://www.youtube.com https://static.cloudflareinsights.com https://us-assets.i.posthog.com; worker-src 'self' blob:; font-src 'self' data: https:; media-src 'self' data: blob: https:; frame-src 'self' https://worldmonitor.app https://tech.worldmonitor.app https://happy.worldmonitor.app https://www.youtube.com https://www.youtube-nocookie.com; frame-ancestors 'self'; base-uri 'self'; object-src 'none'; form-action 'self'",
};

// ── MIME types ─────────────────────────────────────────────────────────────

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wasm': 'application/wasm',
  '.webmanifest': 'application/manifest+json',
  '.xml': 'application/xml',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json',
  '.br': 'application/octet-stream',
  '.gz': 'application/octet-stream',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.onnx': 'application/octet-stream',
};

function getMime(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_TYPES[ext] || 'application/octet-stream';
}

// ── Static file cache headers ─────────────────────────────────────────────
// Mirrors vercel.json cache rules

function getCacheControl(urlPath) {
  if (urlPath === '/' || urlPath === '/index.html') return 'no-cache, no-store, must-revalidate';
  if (urlPath.startsWith('/assets/')) return 'public, max-age=31536000, immutable';
  if (urlPath.startsWith('/favico/')) return 'public, max-age=604800';
  if (urlPath === '/offline.html') return 'public, max-age=86400';
  if (urlPath === '/sw.js') return 'public, max-age=0, must-revalidate';
  if (urlPath === '/manifest.webmanifest') return 'public, max-age=86400';
  // Default for other static files
  return 'public, max-age=3600';
}

// ── Static file serving ───────────────────────────────────────────────────

const DIST_DIR = path.resolve('dist');

function serveStaticFile(urlPath, acceptEncoding) {
  // Prevent directory traversal
  const safePath = path.normalize(urlPath).replace(/^(\.\.(\/|\\|$))+/, '');
  const filePath = path.join(DIST_DIR, safePath);

  // Ensure we stay within dist/
  if (!filePath.startsWith(DIST_DIR)) return null;

  try {
    const stat = statSync(filePath);
    if (!stat.isFile()) return null;

    // Try pre-compressed versions first (from Vite brotli plugin)
    if (acceptEncoding.includes('br')) {
      const brPath = filePath + '.br';
      if (existsSync(brPath)) {
        const body = readFileSync(brPath);
        return {
          body,
          headers: {
            'content-type': getMime(filePath),
            'content-encoding': 'br',
            'cache-control': getCacheControl(urlPath),
            ...SECURITY_HEADERS,
          },
        };
      }
    }
    if (acceptEncoding.includes('gzip')) {
      const gzPath = filePath + '.gz';
      if (existsSync(gzPath)) {
        const body = readFileSync(gzPath);
        return {
          body,
          headers: {
            'content-type': getMime(filePath),
            'content-encoding': 'gzip',
            'cache-control': getCacheControl(urlPath),
            ...SECURITY_HEADERS,
          },
        };
      }
    }

    const body = readFileSync(filePath);
    return {
      body,
      headers: {
        'content-type': getMime(filePath),
        'cache-control': getCacheControl(urlPath),
        ...SECURITY_HEADERS,
      },
    };
  } catch {
    return null;
  }
}

// ── Legacy handler loading ────────────────────────────────────────────────
// Adapted from sidecar's buildRouteTable + pickModule

function isBracketSegment(segment) {
  return segment.startsWith('[') && segment.endsWith(']');
}

function splitRoutePath(routePath) {
  return routePath.split('/').filter(Boolean);
}

function routePriority(routePath) {
  const parts = splitRoutePath(routePath);
  return parts.reduce((score, part) => {
    if (part.startsWith('[[...') && part.endsWith(']]')) return score + 0;
    if (part.startsWith('[...') && part.endsWith(']')) return score + 1;
    if (isBracketSegment(part)) return score + 2;
    return score + 10;
  }, 0);
}

function matchRoute(routePath, pathname) {
  const routeParts = splitRoutePath(routePath);
  const pathParts = splitRoutePath(pathname.replace(/^\/api/, ''));
  let i = 0;
  let j = 0;
  while (i < routeParts.length && j < pathParts.length) {
    const routePart = routeParts[i];
    if (routePart.startsWith('[[...') && routePart.endsWith(']]')) return true;
    if (routePart.startsWith('[...') && routePart.endsWith(']')) return true;
    if (isBracketSegment(routePart)) { i += 1; j += 1; continue; }
    if (routePart !== pathParts[j]) return false;
    i += 1; j += 1;
  }
  if (i === routeParts.length && j === pathParts.length) return true;
  if (i === routeParts.length - 1) {
    const tail = routeParts[i];
    if (tail?.startsWith('[[...') && tail.endsWith(']]')) return true;
    if (tail?.startsWith('[...') && tail.endsWith(']')) return j < pathParts.length;
  }
  return false;
}

async function buildRouteTable(root) {
  if (!existsSync(root)) return [];
  const files = [];
  async function walk(dir) {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const absolute = path.join(dir, entry.name);
      if (entry.isDirectory()) { await walk(absolute); continue; }
      if (!entry.name.endsWith('.js')) continue;
      if (entry.name.startsWith('_')) continue;
      // Skip test files
      if (entry.name.endsWith('.test.js') || entry.name.endsWith('.test.mjs')) continue;
      const relative = path.relative(root, absolute).replace(/\\/g, '/');
      const routePath = relative.replace(/\.js$/, '').replace(/\/index$/, '');
      files.push({ routePath, modulePath: absolute });
    }
  }
  await walk(root);
  files.sort((a, b) => routePriority(b.routePath) - routePriority(a.routePath));
  return files;
}

function pickModule(pathname, routes) {
  const apiPath = pathname.startsWith('/api') ? pathname.slice(4) || '/' : pathname;
  for (const candidate of routes) {
    if (matchRoute(candidate.routePath, apiPath)) return candidate.modulePath;
  }
  return null;
}

const moduleCache = new Map();
const failedImports = new Set();

async function importHandler(modulePath) {
  if (failedImports.has(modulePath)) throw new Error(`cached-failure:${path.basename(modulePath)}`);
  const cached = moduleCache.get(modulePath);
  if (cached) return cached;
  try {
    const mod = await import(pathToFileURL(modulePath).href);
    moduleCache.set(modulePath, mod);
    return mod;
  } catch (error) {
    if (error.code === 'ERR_MODULE_NOT_FOUND') failedImports.add(modulePath);
    throw error;
  }
}

// ── Request helpers ───────────────────────────────────────────────────────

const REQUEST_BODY_CACHE = Symbol('requestBodyCache');

async function readBody(req) {
  if (Object.prototype.hasOwnProperty.call(req, REQUEST_BODY_CACHE)) return req[REQUEST_BODY_CACHE];
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = chunks.length ? Buffer.concat(chunks) : undefined;
  req[REQUEST_BODY_CACHE] = body;
  return body;
}

function toHeaders(nodeHeaders) {
  const headers = new Headers();
  Object.entries(nodeHeaders).forEach(([key, value]) => {
    const lowerKey = key.toLowerCase();
    if (lowerKey === 'host') return;
    if (Array.isArray(value)) value.forEach(v => headers.append(key, v));
    else if (typeof value === 'string') headers.set(key, value);
  });
  return headers;
}

function toWebRequest(req, body) {
  const proto = req.headers['x-forwarded-proto'] || 'http';
  const host = req.headers['x-forwarded-host'] || req.headers.host || 'localhost:8080';
  const url = `${proto}://${host}${req.url}`;
  const init = { method: req.method, headers: toHeaders(req.headers) };
  if (body && req.method !== 'GET' && req.method !== 'HEAD') init.body = body;
  return new Request(url, init);
}

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json', ...extraHeaders },
  });
}

const CHROME_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// ── PostHog proxy ─────────────────────────────────────────────────────────
// Replicate vercel.json rewrites: /ingest/* → PostHog

async function proxyPostHog(pathname, search, req) {
  let target;
  if (pathname.startsWith('/ingest/static/')) {
    target = `https://us-assets.i.posthog.com/static/${pathname.slice('/ingest/static/'.length)}${search}`;
  } else if (pathname.startsWith('/ingest/')) {
    target = `https://us.i.posthog.com/${pathname.slice('/ingest/'.length)}${search}`;
  } else {
    return null;
  }

  try {
    const body = await readBody(req);
    const headers = {};
    const rawHeaders = req.headers;
    for (const [key, value] of Object.entries(rawHeaders)) {
      const lk = key.toLowerCase();
      if (lk === 'host' || lk === 'connection') continue;
      if (typeof value === 'string') headers[key] = value;
    }
    headers['host'] = new URL(target).host;

    const resp = await fetch(target, {
      method: req.method,
      headers,
      body: (req.method !== 'GET' && req.method !== 'HEAD') ? body : undefined,
    });

    const respBody = Buffer.from(await resp.arrayBuffer());
    const respHeaders = {};
    resp.headers.forEach((v, k) => { respHeaders[k] = v; });
    // Remove transfer-encoding since we buffer the full response
    delete respHeaders['transfer-encoding'];
    return { status: resp.status, headers: respHeaders, body: respBody };
  } catch {
    return { status: 502, headers: { 'content-type': 'application/json' }, body: Buffer.from('{"error":"PostHog proxy failed"}') };
  }
}

// ── RSS proxy (SSRF-protected) ────────────────────────────────────────────

async function handleRssProxy(requestUrl) {
  const feedUrl = requestUrl.searchParams.get('url');
  if (!feedUrl) return json({ error: 'Missing url parameter' }, 400);

  const safety = await isSafeUrl(feedUrl);
  if (!safety.safe) {
    console.warn(`[rss-proxy] SSRF blocked: ${safety.reason} (url=${feedUrl})`);
    return json({ error: safety.reason }, 403);
  }

  try {
    const parsed = new URL(feedUrl);
    const timeoutMs = parsed.hostname.includes('news.google.com') ? 20000 : 12000;
    const resp = await fetch(feedUrl, {
      headers: {
        'User-Agent': CHROME_UA,
        'Accept': 'application/rss+xml, application/xml, text/xml, */*',
        'Accept-Language': 'en-US,en;q=0.9',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const contentType = resp.headers.get('content-type') || 'application/xml';
    const rssBody = await resp.text();
    return new Response(rssBody || '', {
      status: resp.status,
      headers: { 'content-type': contentType },
    });
  } catch (e) {
    const isTimeout = e.name === 'AbortError' || e.message?.includes('timeout');
    return json({ error: isTimeout ? 'Feed timeout' : 'Failed to fetch feed', url: feedUrl }, isTimeout ? 504 : 502);
  }
}

// ── Init ioredis for the Redis layer ──────────────────────────────────────
// Sets globalThis.__ioredisClient BEFORE importing the sebuf bundle, so all
// handler code (redis.ts, _shared.ts) picks it up at runtime.

async function initRedis() {
  if (!process.env.REDIS_URL) return;
  try {
    const Redis = (await import('ioredis')).default;
    const client = new Redis(process.env.REDIS_URL, {
      maxRetriesPerRequest: 1,
      connectTimeout: 3000,
      commandTimeout: 3000,
      lazyConnect: true,
      enableOfflineQueue: true,
    });
    client.on('error', (err) => {
      console.error('[redis] ioredis error:', err.message);
    });
    globalThis.__ioredisClient = client;
    console.log('[redis] ioredis backend initialized (REDIS_URL detected)');
  } catch (err) {
    console.warn('[redis] Failed to init ioredis:', err.message);
  }
}

// ── Main server ───────────────────────────────────────────────────────────

async function main() {
  const PORT = 8080;
  const HOST = '0.0.0.0';

  // Init Redis adapter
  await initRedis();

  // Load compiled sebuf gateway
  let sebufRouter = null;
  let sebufGetCorsHeaders = null;
  let sebufIsDisallowedOrigin = null;

  const sebufPath = path.resolve('dist-server/sebuf-gateway.mjs');
  if (existsSync(sebufPath)) {
    try {
      const mod = await import(pathToFileURL(sebufPath).href);
      sebufRouter = mod.router;
      sebufGetCorsHeaders = mod.getCorsHeaders;
      sebufIsDisallowedOrigin = mod.isDisallowedOrigin;
      console.log('[server] Loaded sebuf gateway');
    } catch (err) {
      console.error('[server] Failed to load sebuf gateway:', err.message);
    }
  } else {
    console.warn('[server] dist-server/sebuf-gateway.mjs not found — sebuf routes disabled');
  }

  // Build legacy route table from api/ directory
  const apiDir = path.resolve('api');
  const legacyRoutes = await buildRouteTable(apiDir);
  console.log(`[server] ${legacyRoutes.length} legacy API routes loaded`);

  // Verify dist/ exists
  if (!existsSync(DIST_DIR)) {
    console.warn('[server] dist/ not found — static file serving disabled (build may still be running)');
  }

  const server = createServer(async (req, res) => {
    const start = Date.now();
    const requestUrl = new URL(req.url, `http://${HOST}:${PORT}`);
    const pathname = requestUrl.pathname;
    const acceptEncoding = req.headers['accept-encoding'] || '';
    const ua = req.headers['user-agent'] || '';

    try {
      // ── Bot filtering (API + favico routes only) ──
      if (shouldBlockBot(pathname, ua)) {
        res.writeHead(403, { 'content-type': 'application/json', ...SECURITY_HEADERS });
        res.end('{"error":"Forbidden"}');
        return;
      }

      // ── PostHog proxy ── /ingest/*
      if (pathname.startsWith('/ingest/')) {
        const result = await proxyPostHog(pathname, requestUrl.search, req);
        if (result) {
          res.writeHead(result.status, { ...result.headers, ...SECURITY_HEADERS });
          res.end(result.body);
          return;
        }
      }

      // ── API routes ── /api/*
      if (pathname.startsWith('/api/')) {
        const body = await readBody(req);
        const webReq = toWebRequest(req, body);

        // Try sebuf proto routes first (POST /api/{domain}/v1/{rpc})
        if (sebufRouter && req.method === 'POST') {
          // Origin check
          if (sebufIsDisallowedOrigin && sebufIsDisallowedOrigin(webReq)) {
            const corsResp = json({ error: 'Origin not allowed' }, 403);
            await sendWebResponse(res, corsResp, acceptEncoding);
            return;
          }

          const matchedHandler = sebufRouter.match(webReq);
          if (matchedHandler) {
            let corsHeaders = {};
            try { corsHeaders = sebufGetCorsHeaders(webReq); } catch { corsHeaders = { 'Access-Control-Allow-Origin': '*' }; }

            let response;
            try {
              response = await matchedHandler(webReq);
            } catch (err) {
              console.error('[gateway] Unhandled handler error:', err);
              response = json({ message: 'Internal server error' }, 500);
            }

            // Merge CORS + security headers
            const mergedHeaders = {};
            response.headers.forEach((v, k) => { mergedHeaders[k] = v; });
            Object.assign(mergedHeaders, corsHeaders, SECURITY_HEADERS);

            const respBody = Buffer.from(await response.arrayBuffer());
            const compressed = await maybeCompressResponseBody(respBody, mergedHeaders, acceptEncoding);
            res.writeHead(response.status, mergedHeaders);
            res.end(compressed);
            return;
          }
        }

        // CORS preflight for sebuf routes
        if (req.method === 'OPTIONS' && sebufGetCorsHeaders) {
          const corsHeaders = sebufGetCorsHeaders(webReq);
          res.writeHead(204, { ...corsHeaders, ...SECURITY_HEADERS });
          res.end();
          return;
        }

        // RSS proxy
        if (pathname === '/api/rss-proxy') {
          const rssResp = await handleRssProxy(requestUrl);
          await sendWebResponse(res, rssResp, acceptEncoding);
          return;
        }

        // Legacy API handlers
        const modulePath = pickModule(pathname, legacyRoutes);
        if (modulePath) {
          try {
            const mod = await importHandler(modulePath);
            const handlerFn = mod.default || mod.handler || mod.GET;
            if (typeof handlerFn === 'function') {
              const response = await handlerFn(webReq);
              if (response instanceof Response) {
                await sendWebResponse(res, response, acceptEncoding);
                return;
              }
            }
          } catch (err) {
            console.error(`[legacy] ${pathname} error:`, err.message);
            res.writeHead(500, { 'content-type': 'application/json', ...SECURITY_HEADERS });
            res.end('{"error":"Internal server error"}');
            return;
          }
        }

        // API 404
        res.writeHead(404, { 'content-type': 'application/json', ...SECURITY_HEADERS });
        res.end('{"error":"Not found"}');
        return;
      }

      // ── Static file serving ── everything else
      const staticPath = pathname === '/' ? '/index.html' : pathname;
      const staticResult = serveStaticFile(staticPath, acceptEncoding);

      if (staticResult) {
        const headers = { ...staticResult.headers };
        if (!headers['content-length']) {
          headers['content-length'] = staticResult.body.length;
        }
        res.writeHead(200, headers);
        res.end(staticResult.body);
        return;
      }

      // SPA fallback — serve index.html for non-file paths
      if (!path.extname(pathname)) {
        const indexResult = serveStaticFile('/index.html', acceptEncoding);
        if (indexResult) {
          const headers = { ...indexResult.headers };
          headers['cache-control'] = 'no-cache, no-store, must-revalidate';
          if (!headers['content-length']) {
            headers['content-length'] = indexResult.body.length;
          }
          res.writeHead(200, headers);
          res.end(indexResult.body);
          return;
        }
      }

      // True 404
      res.writeHead(404, { 'content-type': 'text/plain', ...SECURITY_HEADERS });
      res.end('Not found');
    } catch (err) {
      console.error(`[server] Unhandled error on ${pathname}:`, err);
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json', ...SECURITY_HEADERS });
        res.end('{"error":"Internal server error"}');
      }
    } finally {
      const duration = Date.now() - start;
      if (duration > 5000) {
        console.warn(`[slow] ${req.method} ${pathname} ${res.statusCode} ${duration}ms`);
      }
    }
  });

  server.listen(PORT, HOST, () => {
    console.log(`[server] World Monitor listening on ${HOST}:${PORT}`);
    console.log(`[server] Redis: ${process.env.REDIS_URL ? 'ioredis (TCP)' : process.env.UPSTASH_REDIS_REST_URL ? 'Upstash (REST)' : 'disabled'}`);
    console.log(`[server] Variant: ${process.env.VITE_VARIANT || 'default'}`);
  });
}

// ── Send Web API Response through Node.js http.ServerResponse ─────────────

async function sendWebResponse(res, webResponse, acceptEncoding = '') {
  const headers = {};
  webResponse.headers.forEach((v, k) => { headers[k] = v; });
  Object.assign(headers, SECURITY_HEADERS);

  const body = Buffer.from(await webResponse.arrayBuffer());
  const compressed = await maybeCompressResponseBody(body, headers, acceptEncoding);

  res.writeHead(webResponse.status, headers);
  res.end(compressed);
}

main().catch((err) => {
  console.error('[server] Fatal startup error:', err);
  process.exit(1);
});
