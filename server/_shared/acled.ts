/**
 * Shared ACLED API fetch with Redis caching.
 *
 * Three endpoints call ACLED independently (risk-scores, unrest-events,
 * acled-events) with overlapping queries. This shared layer ensures
 * identical queries hit Redis instead of making redundant upstream calls.
 *
 * ACLED uses OAuth2 bearer tokens that expire every 24h. When a 401 is
 * received, the module automatically refreshes the token using
 * ACLED_REFRESH_TOKEN and retries the request once.
 */

declare const process: { env: Record<string, string | undefined> };

import { CHROME_UA } from './constants';
import { cachedFetchJson } from './redis';

const ACLED_API_URL = 'https://acleddata.com/api/acled/read';
const ACLED_TOKEN_URL = 'https://acleddata.com/oauth/token';
const ACLED_CACHE_TTL = 900; // 15 min — matches ACLED rate-limit window
const ACLED_TIMEOUT_MS = 15_000;

// In-memory token state (survives across requests within same process)
let currentAccessToken: string | undefined;
let tokenRefreshing: Promise<string | null> | null = null;

function getAccessToken(): string | undefined {
  return currentAccessToken || process.env.ACLED_ACCESS_TOKEN;
}

async function refreshAccessToken(): Promise<string | null> {
  const refreshToken = process.env.ACLED_REFRESH_TOKEN;
  if (!refreshToken) return null;

  try {
    const resp = await fetch(ACLED_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        refresh_token: refreshToken,
        grant_type: 'refresh_token',
        client_id: 'acled',
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!resp.ok) return null;
    const data = (await resp.json()) as { access_token?: string; refresh_token?: string };
    if (data.access_token) {
      currentAccessToken = data.access_token;
      // Update env so subsequent cold reads pick it up
      process.env.ACLED_ACCESS_TOKEN = data.access_token;
      if (data.refresh_token) process.env.ACLED_REFRESH_TOKEN = data.refresh_token;
      console.log('[acled] Token refreshed successfully');
      return data.access_token;
    }
    return null;
  } catch (err) {
    console.error('[acled] Token refresh failed:', (err as Error).message);
    return null;
  }
}

export interface AcledRawEvent {
  event_id_cnty?: string;
  event_type?: string;
  sub_event_type?: string;
  country?: string;
  location?: string;
  latitude?: string;
  longitude?: string;
  event_date?: string;
  fatalities?: string;
  source?: string;
  actor1?: string;
  actor2?: string;
  admin1?: string;
  notes?: string;
  tags?: string;
}

interface FetchAcledOptions {
  eventTypes: string;
  startDate: string;
  endDate: string;
  country?: string;
  limit?: number;
}

/**
 * Fetch ACLED events with automatic Redis caching.
 * Cache key is derived from query parameters so identical queries across
 * different handlers share the same cached result.
 */
export async function fetchAcledCached(opts: FetchAcledOptions): Promise<AcledRawEvent[]> {
  const token = getAccessToken();
  if (!token) return [];

  const cacheKey = `acled:shared:${opts.eventTypes}:${opts.startDate}:${opts.endDate}:${opts.country || 'all'}:${opts.limit || 500}`;
  const result = await cachedFetchJson<AcledRawEvent[]>(cacheKey, ACLED_CACHE_TTL, async () => {
    const params = new URLSearchParams({
      event_type: opts.eventTypes,
      event_date: `${opts.startDate}|${opts.endDate}`,
      event_date_where: 'BETWEEN',
      limit: String(opts.limit || 500),
      _format: 'json',
    });
    if (opts.country) params.set('country', opts.country);

    const events = await fetchAcledWithRetry(params);
    return events.length > 0 ? events : null;
  });
  return result || [];
}

async function fetchAcledWithRetry(params: URLSearchParams): Promise<AcledRawEvent[]> {
  const token = getAccessToken();
  if (!token) return [];

  const resp = await fetch(`${ACLED_API_URL}?${params}`, {
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${token}`,
      'User-Agent': CHROME_UA,
    },
    signal: AbortSignal.timeout(ACLED_TIMEOUT_MS),
  });

  // On 401, try refreshing the token once and retry
  if (resp.status === 401) {
    // Deduplicate concurrent refresh attempts
    if (!tokenRefreshing) {
      tokenRefreshing = refreshAccessToken().finally(() => { tokenRefreshing = null; });
    }
    const newToken = await tokenRefreshing;
    if (!newToken) throw new Error('ACLED token refresh failed');

    const retryResp = await fetch(`${ACLED_API_URL}?${params}`, {
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${newToken}`,
        'User-Agent': CHROME_UA,
      },
      signal: AbortSignal.timeout(ACLED_TIMEOUT_MS),
    });
    if (!retryResp.ok) throw new Error(`ACLED API error after refresh: ${retryResp.status}`);
    return parseAcledResponse(retryResp);
  }

  if (!resp.ok) throw new Error(`ACLED API error: ${resp.status}`);
  return parseAcledResponse(resp);
}

async function parseAcledResponse(resp: Response): Promise<AcledRawEvent[]> {
  const data = (await resp.json()) as { data?: AcledRawEvent[]; message?: string; error?: string };
  if (data.message || data.error) throw new Error(data.message || data.error || 'ACLED API error');
  return data.data || [];
}
