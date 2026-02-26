/**
 * Redis cache – re-exports from the dual-mode adapter.
 *
 * The adapter auto-detects the backend:
 *   - REDIS_URL → ioredis (TCP, for Clever Cloud / self-hosted)
 *   - UPSTASH_REDIS_REST_URL → Upstash HTTP REST API (for Vercel Edge)
 *   - Neither → no-op (graceful degradation)
 *
 * All existing imports from this file continue to work unchanged.
 */
export {
  getCachedJson,
  setCachedJson,
  getCachedJsonBatch,
  cachedFetchJson,
  cachedFetchJsonWithMeta,
  initIoredis,
} from './redis-adapter';
