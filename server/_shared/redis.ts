declare const process: { env: Record<string, string | undefined> };

/**
 * Redis cache — dual-mode: ioredis TCP (Clever Cloud) or Upstash REST (Vercel Edge).
 *
 * Backend detection at runtime (no static imports of ioredis — safe for Vite/esbuild):
 *   - globalThis.__ioredisClient set by Clever Cloud server → use TCP
 *   - UPSTASH_REDIS_REST_URL + TOKEN → use Upstash HTTP REST API
 *   - Neither → no-op (graceful degradation)
 *
 * The Clever Cloud server calls initIoredis() before importing the bundled gateway,
 * which sets globalThis.__ioredisClient for all handler code to use.
 */

// ---------------------------------------------------------------------------
// ioredis global — set by clever-cloud-server.mjs at startup
// ---------------------------------------------------------------------------

declare const globalThis: typeof globalThis & {
  __ioredisClient?: any;
};

/**
 * Called once at server startup to inject an ioredis instance.
 * Must be called BEFORE any handler imports.
 */
export function initIoredis(client: unknown): void {
  (globalThis as any).__ioredisClient = client;
}

function getIoredis(): any | null {
  return (globalThis as any).__ioredisClient ?? null;
}

// ---------------------------------------------------------------------------
// Key prefix
// ---------------------------------------------------------------------------

function getKeyPrefix(): string {
  if (process.env.CACHE_KEY_PREFIX) return process.env.CACHE_KEY_PREFIX;
  const env = process.env.VERCEL_ENV; // 'production' | 'preview' | 'development'
  if (!env || env === 'production') return '';
  const sha = process.env.VERCEL_GIT_COMMIT_SHA?.slice(0, 8) || 'dev';
  return `${env}:${sha}:`;
}

let cachedPrefix: string | undefined;
function prefixKey(key: string): string {
  if (cachedPrefix === undefined) cachedPrefix = getKeyPrefix();
  if (!cachedPrefix) return key;
  return `${cachedPrefix}${key}`;
}

// ---------------------------------------------------------------------------
// Public API — each function checks for ioredis first, then Upstash
// ---------------------------------------------------------------------------

export async function getCachedJson(key: string): Promise<unknown | null> {
  // ioredis (TCP) path
  const redis = getIoredis();
  if (redis) {
    try {
      const raw = await redis.get(prefixKey(key));
      return raw ? JSON.parse(raw) : null;
    } catch { return null; }
  }

  // Upstash REST path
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

export async function setCachedJson(key: string, value: unknown, ttlSeconds: number): Promise<void> {
  // ioredis (TCP) path
  const redis = getIoredis();
  if (redis) {
    try { await redis.set(prefixKey(key), JSON.stringify(value), 'EX', ttlSeconds); } catch { /* best-effort */ }
    return;
  }

  // Upstash REST path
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

/**
 * Batch GET — ioredis MGET or Upstash pipeline, single round-trip for N keys.
 */
export async function getCachedJsonBatch(keys: string[]): Promise<Map<string, unknown>> {
  const result = new Map<string, unknown>();
  if (keys.length === 0) return result;

  // ioredis (TCP) path
  const redis = getIoredis();
  if (redis) {
    try {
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

  // Upstash REST path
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
// In-flight request coalescing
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
