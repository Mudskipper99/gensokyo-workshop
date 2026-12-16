import { formatRateLimitResetHint, sha256Hex } from "./auth.js";
import { dbRpc, invalidateModsCache, isSupabaseConfigured } from "./db.js";
import { hashClientIp } from "./rate_limit.js";

const API_BASE = "https://api.github.com";
export const STATS_BRANCH = "workshop-stats";
export const STATS_FILE = "stats.json";

function ghHeaders(token, extra = {}) {
  const h = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "gensokyo-workshop-stats/2.0",
    ...extra,
  };
  if (token) h.Authorization = `Bearer ${token}`;
  return h;
}

function buildSignal(timeoutMs) {
  const ms = Number(timeoutMs || 0);
  if (ms > 0 && typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    return AbortSignal.timeout(ms);
  }
  return undefined;
}

async function ghJson(url, token, options = {}, timeoutMs = 12000) {
  const sig = buildSignal(timeoutMs);
  const resp = await fetch(url, {
    ...options,
    headers: ghHeaders(token, options.headers || {}),
    ...(sig ? { signal: sig } : {}),
  });
  const text = await resp.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  if (!resp.ok) {
    const rawMsg = (data && data.message) || text || `HTTP ${resp.status}`;
    const rlRemaining = resp.headers && resp.headers.get ? resp.headers.get("x-ratelimit-remaining") : null;
    const isRateLimited = resp.status === 403 && (rlRemaining === "0" || /rate limit/i.test(rawMsg));
    const resetSec = Number((resp.headers && resp.headers.get && resp.headers.get("x-ratelimit-reset")) || 0);
    let errMsg = `GitHub API ${resp.status}: ${rawMsg}`;
    if (isRateLimited) {
      const hint = formatRateLimitResetHint(resetSec);
      errMsg = hint
        ? `GitHub API 限流 (403)：当前每小时额度已用尽，预计北京时间 ${hint} 自动恢复，请稍后再试`
        : "GitHub API 限流 (403)：当前每小时额度已用尽，请稍后再试";
    }
    const err = new Error(errMsg);
    err.status = resp.status;
    err.data = data;
    throw err;
  }
  return data;
}

export function createEmptyStats() {
  return {
    schema_version: 1,
    updated_at: "",
    likes: {},
    extra_downloads: {},
  };
}

export function normalizeStats(raw) {
  const base = createEmptyStats();
  if (!raw || typeof raw !== "object") return base;
  base.schema_version = Number(raw.schema_version || 1) || 1;
  base.updated_at = String(raw.updated_at || "");

  if (raw.likes && typeof raw.likes === "object") {
    for (const [mid, val] of Object.entries(raw.likes)) {
      const id = String(mid || "").trim();
      if (!id) continue;
      if (val && typeof val === "object") {
        const voters = Array.isArray(val.voters)
          ? Array.from(new Set(val.voters.map((v) => String(v || "").trim()).filter(Boolean)))
          : [];
        const baseCount = Math.max(0, Math.floor(Number(val.count || 0) || 0));
        base.likes[id] = {
          count: Math.max(voters.length, baseCount),
          voters,
        };
      } else if (typeof val === "number" && val > 0) {
        base.likes[id] = { count: Math.floor(val), voters: [] };
      }
    }
  }

  if (raw.extra_downloads && typeof raw.extra_downloads === "object") {
    for (const [mid, val] of Object.entries(raw.extra_downloads)) {
      const id = String(mid || "").trim();
      const cnt = Math.max(0, Math.floor(Number(val || 0) || 0));
      if (id && cnt > 0) base.extra_downloads[id] = cnt;
    }
  }
  return base;
}

export function aggregateReleaseDownloads(releases, knownModIds = []) {
  const counts = {};
  const knownSet = new Set(Array.isArray(knownModIds) ? knownModIds.filter(Boolean) : []);
  const knownList = Array.from(knownSet).sort((a, b) => b.length - a.length);
  const seenReleaseKeys = new Set();

  for (const rel of Array.isArray(releases) ? releases : []) {
    if (!rel || rel.draft) continue;
    const tag = String(rel.tag_name || "");
    if (!tag.startsWith("mod-") && !tag.startsWith("media-")) continue;
    const dedupKey = rel.id != null ? `id:${rel.id}` : `tag:${tag}`;
    if (seenReleaseKeys.has(dedupKey)) continue;
    seenReleaseKeys.add(dedupKey);

    for (const asset of Array.isArray(rel.assets) ? rel.assets : []) {
      const aname = String((asset && asset.name) || "").trim();
      const dc = Math.max(0, Math.floor(Number((asset && asset.download_count) || 0) || 0));
      if (!aname.toLowerCase().endsWith(".pck") || dc <= 0) continue;

      let stem = aname.slice(0, -4);
      const isMobileAsset = /^mobile__/i.test(stem);
      if (isMobileAsset) {
        stem = stem.replace(/^mobile__/i, "");
      }
      const trimmedTsStem = stem.replace(/_[a-z0-9]{4,8}$/i, "");

      let targetId = "";
      if (knownSet.size === 0) {
        targetId = isMobileAsset ? (trimmedTsStem || stem) : stem;
      } else if (knownSet.has(stem)) {
        targetId = stem;
      } else if (knownSet.has(trimmedTsStem)) {
        targetId = trimmedTsStem;
      } else {
        for (const kid of knownList) {
          if (tag.startsWith(`mod-${kid}-`) || tag.startsWith(`media-${kid}-`)) {
            targetId = kid;
            break;
          }
        }
        if (!targetId) targetId = stem;
      }
      if (targetId) {
        counts[targetId] = (counts[targetId] || 0) + dc;
      }
    }
  }
  return counts;
}

export async function fetchAllGitHubReleases(repo, token, { maxPages = 20 } = {}) {
  const allReleases = [];
  for (let page = 1; page <= maxPages; page += 1) {
    const items = await ghJson(
      `${API_BASE}/repos/${repo}/releases?per_page=100&page=${page}`,
      token,
      {},
      10000
    );
    const list = Array.isArray(items) ? items : [];
    allReleases.push(...list);
    if (list.length < 100) {
      break;
    }
  }
  return allReleases;
}

export function buildVoterHash(modId, clientId, fallbackIp = "") {
  const seed = String(clientId || "").trim() || String(fallbackIp || "").trim() || "anonymous";
  return sha256Hex(`gsk_like_v1:${String(modId || "").trim()}:${seed.slice(0, 128)}`).slice(0, 16);
}

/**
 * 原子点赞 / 取消点赞（走 Supabase RPC 行级锁，零并发丢赞）
 */
export async function toggleModLike(context, { modId, clientId = "", fallbackIp = "", action = "toggle" }) {
  const cleanId = String(modId || "").trim();
  if (!/^[a-zA-Z0-9._-]{2,80}$/.test(cleanId)) {
    const err = new Error("非法的 MOD ID");
    err.status = 400;
    throw err;
  }
  const act = ["like", "unlike", "toggle"].includes(String(action || "").toLowerCase())
    ? String(action).toLowerCase()
    : "toggle";
  const voterHash = buildVoterHash(cleanId, clientId, fallbackIp);
  const ipHash = hashClientIp(fallbackIp);

  const res = await dbRpc(context, "toggle_mod_like", {
    p_mod_id: cleanId,
    p_voter_hash: voterHash,
    p_ip_hash: ipHash,
    p_action: act,
  });

  if (!res || res.found === false) {
    const err = new Error(`未找到已上架的 MOD: ${cleanId}`);
    err.status = 404;
    throw err;
  }

  invalidateModsCache();
  return {
    mod_id: cleanId,
    liked: Boolean(res.liked),
    likes: Math.max(0, Number(res.likes || 0) || 0),
  };
}

/**
 * 原子递增下载量（在 /api/download 重定向时调用，彻底告别 600 Release 统计截断）
 */
export async function incrementModDownloads(context, modId, delta = 1) {
  const cleanId = String(modId || "").trim();
  if (!cleanId || !isSupabaseConfigured(context)) return 0;
  try {
    const next = await dbRpc(
      context,
      "increment_mod_downloads",
      { p_mod_id: cleanId, p_delta: Math.max(1, Math.floor(Number(delta) || 1)) },
      { timeoutMs: 2500 }
    );
    return Math.max(0, Number(next || 0) || 0);
  } catch {
    return 0;
  }
}

/**
 * 站长后台手动补齐 GitHub Release 历史下载量（取 GREATEST，绝不倒退已累计的数据库下载量）
 */
export async function syncReleaseDownloadsToDb(context, repo, token, knownModIds = []) {
  if (!token) {
    return { counts: {}, updated_rows: 0, updated_at: "" };
  }
  const releases = await fetchAllGitHubReleases(repo, token, { maxPages: 25 });
  const counts = aggregateReleaseDownloads(releases, knownModIds);
  const updatedRows = await dbRpc(context, "merge_mod_downloads_max", { p_counts: counts }, { timeoutMs: 15000 });
  invalidateModsCache();
  return {
    counts,
    updated_rows: Math.max(0, Number(updatedRows || 0) || 0),
    updated_at: new Date().toISOString(),
  };
}

export function clearStatsCachesForTest() {
  invalidateModsCache();
}
