/**
 * An optional check against vet402 (https://vet402.com/docs/api) before a paid call is signed.
 * Off unless VET402_API_KEY is set. vet402 probes x402 seller URLs and returns a decision
 * about paying one URL.
 *
 * One budget covers both requests (VET402_TIMEOUT_MS on the env argument, default 5 seconds).
 * Only ALLOW, WARN, and BLOCK count. Anything else, a URL vet402 does not list for this
 * method, or any error: the call goes ahead. Only BLOCK stops the call (Vet402BlockError).
 *
 * A resource id is cached by API base, method, and URL (at most 500; the oldest is dropped
 * on insert). A miss is not cached, so a record vet402 adds later is picked up next time.
 * A cached id is removed when the decision request fails, so the next call resolves again.
 */

const DEFAULT_TIMEOUT_MS = 5_000;
const MAX_IDS = 500;
const DECISIONS = new Set(['ALLOW', 'WARN', 'BLOCK']);

// API base + method + URL → resource id. Insertion order is oldest-first.
const ids = new Map();

export class Vet402BlockError extends Error {
  constructor(url, resourceId) {
    super(`vet402 BLOCK: ${url} refused before payment (resource ${resourceId})`);
    this.name = 'Vet402BlockError';
    this.url = url;
    this.resourceId = resourceId;
  }
}

export function resetVet402Cache() {
  ids.clear();
}

function api(env) {
  return (env.VET402_BASE_URL ?? 'https://vet402.com/api/v1').replace(/\/+$/, '');
}

function timeoutMs(env) {
  const raw = env?.VET402_TIMEOUT_MS;
  if (raw == null || String(raw).trim() === '') return DEFAULT_TIMEOUT_MS;
  const n = Number(raw);
  // A test may shorten the budget. It never goes above 5 seconds.
  return Number.isFinite(n) && n > 0 && n <= DEFAULT_TIMEOUT_MS ? n : DEFAULT_TIMEOUT_MS;
}

function cacheKey(base, method, url) {
  return JSON.stringify([base, method, url]);
}

function remember(key, id) {
  ids.set(key, id);
  while (ids.size > MAX_IDS) ids.delete(ids.keys().next().value);
}

function failOpen(e) {
  return { checked: false, note: `vet402: ${String(e?.message ?? e).slice(0, 80)}` };
}

async function getJson(url, fetchFn, headers, signal) {
  const res = await fetchFn(url, { headers, signal });
  if (!res.ok) throw new Error(`vet402 HTTP ${res.status}`);
  return res.json();
}

/**
 * Only a record for this method counts. A decision made from another method's record is not
 * used, so the URL is treated as not listed and only the method vet402 has is noted.
 */
function missNote(r, url) {
  const other = r?.method_fallback?.matched_method ?? r?.endpoints?.find((e) => e.canonical_url === url)?.method;
  return other ? `vet402: method mismatch (only ${other} on record)` : 'vet402: url not listed';
}

// env defaults to process.env. paidFetch leaves that default. A test passes its own env object,
// so a test env does not pick up an outside key.
export async function checkBeforePay(url, method, env = process.env, fetchFn = fetch) {
  const key = env.VET402_API_KEY?.trim();
  if (!key) return { checked: false };
  const base = api(env);
  const headers = { Authorization: `Bearer ${key}` };
  const stored = cacheKey(base, method, url);
  try {
    // Inside try, so a bad VET402_TIMEOUT_MS fails open like any other error.
    const signal = AbortSignal.timeout(timeoutMs(env));
    let id = ids.get(stored);
    if (!id) {
      const r = await getJson(
        `${base}/resolve?method=${encodeURIComponent(method)}&network=eip155%3A42220&q=${encodeURIComponent(url)}`,
        fetchFn,
        headers,
        signal,
      );
      id = r?.resource?.resource_id;
      if (!id) return { checked: false, note: missNote(r, url) };
      remember(stored, id);
    }
    try {
      const d = await getJson(`${base}/resources/${id}/decision?role=payer&network=eip155%3A42220`, fetchFn, headers, signal);
      const recommendation = String(d?.recommendation ?? '').trim().toUpperCase();
      if (!DECISIONS.has(recommendation)) return { checked: false, note: 'vet402: unknown recommendation' };
      return { checked: true, recommendation, resourceId: id };
    } catch (e) {
      ids.delete(stored);
      return failOpen(e);
    }
  } catch (e) {
    return failOpen(e);
  }
}
