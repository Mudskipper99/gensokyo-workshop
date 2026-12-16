import { sha256Hex } from "./auth.js";
import { dbRpc, isSupabaseConfigured } from "./db.js";

const MAX_BUCKET_ENTRIES = 2500;
const STRIKE_WINDOW_MS = 10 * 60 * 1000;

const _buckets = new Map(); // `${bucketName}:${key}` -> number[]
const _penalties = new Map(); // `${scope}:${key}` -> untilMs
const _strikes = new Map(); // ipHash -> number[]

function pruneExpiredMap(mapObj, maxKeep, checkAlive) {
  if (mapObj.size <= maxKeep) return;
  const now = Date.now();
  for (const [k, val] of mapObj.entries()) {
    if (!checkAlive(val, now)) {
      mapObj.delete(k);
    }
    if (mapObj.size <= Math.floor(maxKeep * 0.75)) break;
  }
  while (mapObj.size > maxKeep) {
    const firstKey = mapObj.keys().next().value;
    if (firstKey === undefined) break;
    mapObj.delete(firstKey);
  }
}

export function extractClientIp(request) {
  const hdrs = request && request.headers;
  if (!hdrs) return "";
  const direct =
    hdrs.get("eo-connecting-ip") ||
    hdrs.get("cf-connecting-ip") ||
    hdrs.get("x-real-ip") ||
    hdrs.get("x-forwarded-for") ||
    "";
  return String(direct).split(",")[0].trim().slice(0, 128);
}

export function hashClientIp(ip) {
  const clean = String(ip || "").trim();
  if (!clean) return "";
  return sha256Hex(`gsk_ip_v1:${clean.slice(0, 128)}`).slice(0, 16);
}

export function checkBodySizeLimit(request, maxBytes) {
  const rawLen = request && request.headers ? request.headers.get("content-length") : "";
  if (rawLen === null || rawLen === undefined || rawLen === "") {
    return { ok: true };
  }
  const num = Number(rawLen);
  if (Number.isFinite(num) && num > maxBytes) {
    return {
      ok: false,
      status: 413,
      error: "请求体过大，已被拦截",
    };
  }
  return { ok: true };
}

export function checkSlidingRateLimit(bucketName, key, windows = []) {
  const cleanKey = String(key || "").trim();
  if (!cleanKey) return { ok: true, retryAfterSec: 0, penalized: false };
  const compositeKey = `${bucketName}:${cleanKey}`;
  const now = Date.now();

  const penUntil = _penalties.get(compositeKey) || 0;
  if (penUntil > now) {
    return {
      ok: false,
      retryAfterSec: Math.max(1, Math.ceil((penUntil - now) / 1000)),
      penalized: true,
    };
  } else if (penUntil > 0) {
    _penalties.delete(compositeKey);
  }

  let maxWindowMs = 0;
  for (const w of windows) {
    if (w && w.windowMs > maxWindowMs) maxWindowMs = w.windowMs;
  }
  const cutoff = now - Math.max(1000, maxWindowMs);
  const arr = (_buckets.get(compositeKey) || []).filter((ts) => ts > cutoff);

  for (const w of windows) {
    if (!w || !w.windowMs || !w.maxHits) continue;
    const wCutoff = now - w.windowMs;
    const hits = arr.filter((ts) => ts > wCutoff);
    if (hits.length >= w.maxHits) {
      const oldestInWin = hits[0] || now;
      let waitMs = Math.max(1000, w.windowMs - (now - oldestInWin));
      if (w.blockMs && w.blockMs > 0) {
        const until = now + w.blockMs;
        _penalties.set(compositeKey, until);
        waitMs = Math.max(waitMs, w.blockMs);
      }
      _buckets.set(compositeKey, arr);
      return {
        ok: false,
        retryAfterSec: Math.max(1, Math.ceil(waitMs / 1000)),
        penalized: Boolean(w.blockMs && w.blockMs > 0),
      };
    }
  }

  arr.push(now);
  _buckets.set(compositeKey, arr);
  pruneExpiredMap(_buckets, MAX_BUCKET_ENTRIES, (list, curNow) => list.length > 0 && list[list.length - 1] > curNow - 3600000);
  pruneExpiredMap(_penalties, MAX_BUCKET_ENTRIES, (until, curNow) => until > curNow);
  return { ok: true, retryAfterSec: 0, penalized: false };
}

export function recordAbuseStrike(
  ipHash,
  { threshold1 = 4, block1Ms = 10 * 60 * 1000, threshold2 = 8, block2Ms = 60 * 60 * 1000 } = {}
) {
  const cleanHash = String(ipHash || "").trim();
  if (!cleanHash) return { penalized: false, retryAfterSec: 0, strikes: 0 };
  const now = Date.now();
  const cutoff = now - STRIKE_WINDOW_MS;
  const arr = (_strikes.get(cleanHash) || []).filter((ts) => ts > cutoff);
  arr.push(now);
  _strikes.set(cleanHash, arr);

  const penKey = `abuse:${cleanHash}`;
  let blockMs = 0;
  if (arr.length >= threshold2) {
    blockMs = block2Ms;
  } else if (arr.length >= threshold1) {
    blockMs = block1Ms;
  }
  if (blockMs > 0) {
    const prevUntil = _penalties.get(penKey) || 0;
    const nextUntil = Math.max(prevUntil, now + blockMs);
    _penalties.set(penKey, nextUntil);
    pruneExpiredMap(_strikes, MAX_BUCKET_ENTRIES, (list, curNow) => list.length > 0 && list[list.length - 1] > curNow - STRIKE_WINDOW_MS);
    return {
      penalized: true,
      retryAfterSec: Math.max(1, Math.ceil((nextUntil - now) / 1000)),
      strikes: arr.length,
    };
  }
  pruneExpiredMap(_strikes, MAX_BUCKET_ENTRIES, (list, curNow) => list.length > 0 && list[list.length - 1] > curNow - STRIKE_WINDOW_MS);
  return { penalized: false, retryAfterSec: 0, strikes: arr.length };
}

export function getIpPenaltyRemainingSec(ipHash) {
  const cleanHash = String(ipHash || "").trim();
  if (!cleanHash) return 0;
  const penKey = `abuse:${cleanHash}`;
  const until = _penalties.get(penKey) || 0;
  const now = Date.now();
  if (until > now) {
    return Math.max(1, Math.ceil((until - now) / 1000));
  }
  if (until > 0) _penalties.delete(penKey);
  return 0;
}

export async function checkSlidingRateLimitDistributed(context, bucketName, key, windows = []) {
  const cleanKey = String(key || "").trim();
  if (!cleanKey) return { ok: true, retryAfterSec: 0, penalized: false };
  if (isSupabaseConfigured(context)) {
    try {
      const res = await dbRpc(
        context,
        "check_sliding_rate_limit",
        { p_bucket: String(bucketName || "default"), p_key: cleanKey, p_windows: windows },
        { timeoutMs: 3500 }
      );
      if (res && typeof res === "object") {
        return {
          ok: Boolean(res.ok),
          retryAfterSec: Math.max(0, Number(res.retry_after_sec || 0) || 0),
          penalized: Boolean(res.penalized),
        };
      }
    } catch {
      // Fall back to in-memory limiter if DB RPC momentarily times out
    }
  }
  return checkSlidingRateLimit(bucketName, cleanKey, windows);
}

export async function recordAbuseStrikeDistributed(
  context,
  ipHash,
  { threshold1 = 4, block1Ms = 10 * 60 * 1000, threshold2 = 8, block2Ms = 60 * 60 * 1000 } = {}
) {
  const cleanHash = String(ipHash || "").trim();
  if (!cleanHash) return { penalized: false, retryAfterSec: 0, strikes: 0 };
  if (isSupabaseConfigured(context)) {
    try {
      const res = await dbRpc(
        context,
        "record_abuse_strike",
        {
          p_ip_hash: cleanHash,
          p_threshold1: threshold1,
          p_block1_ms: block1Ms,
          p_threshold2: threshold2,
          p_block2_ms: block2Ms,
        },
        { timeoutMs: 3500 }
      );
      if (res && typeof res === "object") {
        return {
          penalized: Boolean(res.penalized),
          retryAfterSec: Math.max(0, Number(res.retry_after_sec || 0) || 0),
          strikes: Math.max(0, Number(res.strikes || 0) || 0),
        };
      }
    } catch {
      // Fallback to in-memory strike tracker
    }
  }
  return recordAbuseStrike(cleanHash, { threshold1, block1Ms, threshold2, block2Ms });
}

export async function getIpPenaltyRemainingSecDistributed(context, ipHash) {
  const cleanHash = String(ipHash || "").trim();
  if (!cleanHash) return 0;
  if (isSupabaseConfigured(context)) {
    try {
      const sec = await dbRpc(context, "get_ip_penalty_remaining", { p_ip_hash: cleanHash }, { timeoutMs: 3000 });
      const n = Number(sec || 0);
      if (Number.isFinite(n) && n >= 0) return Math.floor(n);
    } catch {
      // Fallback to in-memory check
    }
  }
  return getIpPenaltyRemainingSec(cleanHash);
}

export function _resetRateLimitForTests() {
  _buckets.clear();
  _penalties.clear();
  _strikes.clear();
}
