/**
 * Dual-mode Redis adapter — supports both standard TCP Redis (Clever Cloud)
 * and Upstash REST API (Vercel Edge).
 *
 * Detection at module load:
 *   - REDIS_URL env → ioredis (TCP)
 *   - UPSTASH_REDIS_REST_URL → Upstash HTTP REST API
 *   - Neither → no-op (graceful degradation, all reads return null)
 *
 * Exports the same 5 functions as the original redis.ts.
 */

declare const process: { env: Record<string, string | undefined> };

// ---------------------------------------------------------------------------
// Key prefix — generic replacement for Vercel-specific logic
// ---------------------------------------------------------------------------

function getKeyPrefix(): string {
  return process.env.CACHE_KEY_PREFIX || '';
}

let cachedPrefix: string | undefined;
function prefixKey(key: string): string {
  if (cachedPrefix === undefined) cachedPrefix = getKeyPrefix();
  if (!cachedPrefix) return key;
  return `${cachedPrefix}${key}`;
}

// ---------------------------------------------------------------------------
// Backend detection
// ---------------------------------------------------------------------------

type Backend = 'ioredis' | 'upstash' | 'none';

function detectBackend(): Backend {
  if (process.env.REDIS_URL) return 'ioredis';
  if (process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN) return 'upstash';
  return 'none';
}

const backend: Backend = detectBackend();

// ---------------------------------------------------------------------------
// ioredis singleton (lazy, only created when backend === 'ioredis')
// ---------------------------------------------------------------------------

let ioredisClient: any = null;

function getIoredis(): any {
  if (ioredisClient) return ioredisClient;
  // Dynamic require — ioredis is external in the esbuild bundle
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const Redis = (globalThis as any).__ioredis_import__;
  if (!Redis) {
    // Fallback: dynamic import would be async, so we use a sync require trick.
    // This file is bundled with esbuild external:['ioredis'], so the import
    // resolves at runtime from node_modules.
    throw new Error('ioredis not loaded — call initIoredis() first');
  }
  ioredisClient = new Redis(process.env.REDIS_URL, {
    maxRetriesPerRequest: 1,
    connectTimeout: 3000,
    commandTimeout: 3000,
    lazyConnect: true,
    enableOfflineQueue: true,
  });
  ioredisClient.on('error', (err: Error) => {
    console.error('[redis-adapter] ioredis error:', err.message);
  });
  return ioredisClient;
}

// Called once at server startup (from clever-cloud-server.mjs) to inject the
// ioredis constructor synchronously so we avoid top-level await.
export function initIoredis(RedisConstructor: any): void {
  (globalThis as any).__ioredis_import__ = RedisConstructor;
}

// ---------------------------------------------------------------------------
// Upstash REST helpers (identical to original redis.ts)
// ---------------------------------------------------------------------------

async function upstashGet(key: string): Promise<unknown | null> {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null;
  try {
    const resp = await fetch(`${url}/get/${encodeURIComponent(prefixKey(key))}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(3_000),
    });
    if (!resp.ok) return null;
    const data = (await resp.json()) as { result?: string };
    return data.result ? JSON.parse(data.result) : null;
  } catch {
    return null;
  }
}

async function upstashSet(key: string, value: unknown, ttlSeconds: number): Promise<void> {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return;
  try {
    await fetch(`${url}/set/${encodeURIComponent(prefixKey(key))}/${encodeURIComponent(JSON.stringify(value))}/EX/${ttlSeconds}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(3_000),
    });
  } catch { /* best-effort */ }
}

async function upstashBatchGet(keys: string[]): Promise<Map<string, unknown>> {
  const result = new Map<string, unknown>();
  if (keys.length === 0) return result;
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return result;
  try {
    const pipeline = keys.map((k) => ['GET', prefixKey(k)]);
    const resp = await fetch(`${url}/pipeline`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(pipeline),
      signal: AbortSignal.timeout(3_000),
    });
    if (!resp.ok) return result;
    const data = (await resp.json()) as Array<{ result?: string }>;
    for (let i = 0; i < keys.length; i++) {
      const raw = data[i]?.result;
      if (raw) {
        try { result.set(keys[i]!, JSON.parse(raw)); } catch { /* skip malformed */ }
      }
    }
  } catch { /* best-effort */ }
  return result;
}

// ---------------------------------------------------------------------------
// ioredis backend helpers
// ---------------------------------------------------------------------------

async function ioredisGet(key: string): Promise<unknown | null> {
  try {
    const redis = getIoredis();
    const raw = await redis.get(prefixKey(key));
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

async function ioredisSet(key: string, value: unknown, ttlSeconds: number): Promise<void> {
  try {
    const redis = getIoredis();
    await redis.set(prefixKey(key), JSON.stringify(value), 'EX', ttlSeconds);
  } catch { /* best-effort */ }
}

async function ioredisBatchGet(keys: string[]): Promise<Map<string, unknown>> {
  const result = new Map<string, unknown>();
  if (keys.length === 0) return result;
  try {
    const redis = getIoredis();
    const prefixed = keys.map((k) => prefixKey(k));
    const values = await redis.mget(...prefixed);
    for (let i = 0; i < keys.length; i++) {
      const raw = values[i];
      if (raw) {
        try { result.set(keys[i]!, JSON.parse(raw)); } catch { /* skip malformed */ }
      }
    }
  } catch { /* best-effort */ }
  return result;
}

// ---------------------------------------------------------------------------
// Public API — dispatches to detected backend
// ---------------------------------------------------------------------------

export async function getCachedJson(key: string): Promise<unknown | null> {
  if (backend === 'ioredis') return ioredisGet(key);
  if (backend === 'upstash') return upstashGet(key);
  return null;
}

export async function setCachedJson(key: string, value: unknown, ttlSeconds: number): Promise<void> {
  if (backend === 'ioredis') return ioredisSet(key, value, ttlSeconds);
  if (backend === 'upstash') return upstashSet(key, value, ttlSeconds);
}

export async function getCachedJsonBatch(keys: string[]): Promise<Map<string, unknown>> {
  if (backend === 'ioredis') return ioredisBatchGet(keys);
  if (backend === 'upstash') return upstashBatchGet(keys);
  return new Map();
}

// ---------------------------------------------------------------------------
// In-flight request coalescing (shared across all backends)
// ---------------------------------------------------------------------------

const inflight = new Map<string, Promise<unknown>>();

export async function cachedFetchJson<T>(
  key: string,
  ttlSeconds: number,
  fetcher: () => Promise<T>,
): Promise<T | null> {
  const cached = await getCachedJson(key);
  if (cached !== null) return cached as T;

  const existing = inflight.get(key);
  if (existing) return existing as Promise<T>;

  const promise = fetcher()
    .then(async (result) => {
      if (result != null) {
        await setCachedJson(key, result, ttlSeconds);
      }
      return result;
    })
    .finally(() => {
      inflight.delete(key);
    });

  inflight.set(key, promise);
  return promise;
}

export async function cachedFetchJsonWithMeta<T>(
  key: string,
  ttlSeconds: number,
  fetcher: () => Promise<T>,
): Promise<{ data: T | null; source: 'cache' | 'fresh' }> {
  const cached = await getCachedJson(key);
  if (cached !== null) return { data: cached as T, source: 'cache' };

  const existing = inflight.get(key);
  if (existing) {
    const data = (await existing) as T;
    return { data, source: 'fresh' };
  }

  const promise = fetcher()
    .then(async (result) => {
      if (result != null) {
        await setCachedJson(key, result, ttlSeconds);
      }
      return result;
    })
    .finally(() => {
      inflight.delete(key);
    });

  inflight.set(key, promise);
  const data = await promise;
  return { data, source: 'fresh' };
}
