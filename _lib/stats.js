import { base64ToUtf8 } from "./bytes.js";
import { formatRateLimitResetHint, sha256Hex } from "./auth.js";
import { readLatestJsonAsset, writeVersionedJsonAsset } from "./data_store.js";

const API_BASE = "https://api.github.com";
export const STATS_BRANCH = "workshop-stats";
export const STATS_FILE = "stats.json";
export const STATS_ASSET_PREFIX = "stats";
export const DOWNLOADS_SNAPSHOT_PREFIX = "downloads_snapshot";

const RELEASE_DL_TTL_MS = 10 * 60 * 1000;
const STATS_CACHE_TTL_MS = 60 * 1000;
const DOWNLOADS_SNAPSHOT_TTL_MS = 30 * 60 * 1000;

const _releaseDlCache = new Map(); // repo -> { ts, releases }
const _statsCache = new Map(); // repo -> { ts, stats }
const _releaseDlInflight = new Map(); // `${repo}::${forceRefresh}` -> Promise
const _dlSnapSyncInflight = new Map(); // repo -> Promise

function ghHeaders(token, extra = {}) {
  const h = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "gensokyo-workshop-stats/1.0",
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
    if (isRateLimited) {
      err.rateLimited = true;
      err.rateLimitReset = resetSec;
    }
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
  // Sort known ids longest-first so prefix matching mod-<id>- never collides with shorter prefixes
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

export async function fetchCachedReleases(repo, token, { forceRefresh = false } = {}) {
  const now = Date.now();
  const cached = _releaseDlCache.get(repo);
  if (!forceRefresh && cached && (now - cached.ts) < RELEASE_DL_TTL_MS && Array.isArray(cached.releases)) {
    return cached.releases;
  }

  const inflightKey = `${repo}::${forceRefresh ? "1" : "0"}`;
  if (_releaseDlInflight.has(inflightKey)) {
    return await _releaseDlInflight.get(inflightKey);
  }

  const job = (async () => {
    try {
      const fetchPage = async (page) => {
        const items = await ghJson(
          `${API_BASE}/repos/${repo}/releases?per_page=100&page=${page}`,
          token,
          {},
          7500
        );
        return Array.isArray(items) ? items : [];
      };

      const allReleases = [];
      for (let page = 1; page <= 6; page += 1) {
        const pageItems = page === 1 ? await fetchPage(page) : await fetchPage(page).catch(() => []);
        allReleases.push(...pageItems);
        if (pageItems.length < 100) {
          break;
        }
      }

      _releaseDlCache.set(repo, { ts: Date.now(), releases: allReleases });
      return allReleases;
    } catch {
      return cached && Array.isArray(cached.releases) ? cached.releases : [];
    }
  })();

  _releaseDlInflight.set(inflightKey, job);
  try {
    return await job;
  } finally {
    _releaseDlInflight.delete(inflightKey);
  }
}

export async function getReleaseDownloadCounts(repo, token, { forceRefresh = false, knownModIds = [] } = {}) {
  const releases = await fetchCachedReleases(repo, token, { forceRefresh });
  return aggregateReleaseDownloads(releases, knownModIds);
}

async function readLegacyBranchStats(repo, token, now) {
  try {
    const sig = buildSignal(6500);
    const resp = await fetch(
      `https://raw.githubusercontent.com/${repo}/${STATS_BRANCH}/${STATS_FILE}`,
      {
        headers: { "User-Agent": "gensokyo-workshop-stats/1.0" },
        ...(sig ? { signal: sig } : {}),
      }
    );
    if (resp.ok) {
      return normalizeStats(await resp.json());
    }
  } catch {
    // ignore
  }
  if (token) {
    try {
      const data = await ghJson(
        `${API_BASE}/repos/${repo}/contents/${STATS_FILE}?ref=${STATS_BRANCH}&_t=${now}`,
        token,
        {},
        7500
      );
      const decoded = base64ToUtf8(String(data.content || ""));
      return normalizeStats(JSON.parse(decoded));
    } catch (err) {
      if (err && err.status === 404) {
        return null;
      }
    }
  }
  return null;
}

export async function getStatsJson(repo, token, { forceRefresh = false } = {}) {
  const now = Date.now();
  const cached = _statsCache.get(repo);
  if (!forceRefresh && cached && now - cached.ts < STATS_CACHE_TTL_MS) {
    return { stats: normalizeStats(cached.stats), sha: null };
  }

  // 1. 优先从零 Git Commit 的 Release 数据存储读取（只读走 expanded_assets 0 REST API）
  try {
    const assetRes = await readLatestJsonAsset(repo, token, STATS_ASSET_PREFIX, {
      forceRefresh,
      timeoutMs: 9000,
    });
    if (assetRes && assetRes.exists && assetRes.data) {
      const stats = normalizeStats(assetRes.data);
      _statsCache.set(repo, { ts: now, stats });
      return { stats, sha: assetRes.assetName || null };
    }
  } catch {
    // ignore and try legacy fallback
  }

  // 2. 首次迁移兜底：读取旧 workshop-stats 分支的历史点赞数据（只读，绝不再写回分支）
  const legacyStats = await readLegacyBranchStats(repo, token, now);
  if (legacyStats) {
    _statsCache.set(repo, { ts: now, stats: legacyStats });
    return { stats: legacyStats, sha: null };
  }

  const fallback = cached ? normalizeStats(cached.stats) : createEmptyStats();
  return { stats: fallback, sha: null };
}

export async function syncReleaseDownloadsSnapshot(repo, token, knownModIds = []) {
  if (!token) {
    return { counts: {}, updated_at: "" };
  }
  if (_dlSnapSyncInflight.has(repo)) {
    return await _dlSnapSyncInflight.get(repo);
  }
  const job = (async () => {
    const releases = await fetchCachedReleases(repo, token, { forceRefresh: true });
    const counts = aggregateReleaseDownloads(releases, knownModIds);
    const updatedAt = new Date().toISOString();
    const doc = {
      schema_version: 1,
      updated_at: updatedAt,
      counts,
    };
    await writeVersionedJsonAsset(repo, token, DOWNLOADS_SNAPSHOT_PREFIX, doc, { timeoutMs: 12000 });
    return { counts, updated_at: updatedAt };
  })();
  _dlSnapSyncInflight.set(repo, job);
  try {
    return await job;
  } finally {
    _dlSnapSyncInflight.delete(repo);
  }
}

export async function getDownloadsSnapshotOrSync(
  repo,
  token,
  knownModIds = [],
  { forceRefresh = false, waitUntil = null } = {}
) {
  try {
    const snap = await readLatestJsonAsset(repo, token, DOWNLOADS_SNAPSHOT_PREFIX, {
      forceRefresh: false,
      timeoutMs: 8000,
    });
    if (snap && snap.exists && snap.data && snap.data.counts && typeof snap.data.counts === "object") {
      const updatedMs = Date.parse(String(snap.data.updated_at || ""));
      const age = Number.isFinite(updatedMs) ? Date.now() - updatedMs : Infinity;
      const needBgSync = Boolean(token) && (forceRefresh || !Number.isFinite(age) || age > DOWNLOADS_SNAPSHOT_TTL_MS);
      if (needBgSync) {
        const bgJob = syncReleaseDownloadsSnapshot(repo, token, knownModIds).catch(() => null);
        if (typeof waitUntil === "function") {
          try {
            waitUntil(bgJob);
          } catch {
            // ignore waitUntil rejection
          }
        }
      }
      return {
        counts: snap.data.counts,
        fromSnapshot: true,
        updated_at: String(snap.data.updated_at || ""),
      };
    }
  } catch {
    // fall through to bootstrap
  }

  if (!token) {
    return { counts: {}, fromSnapshot: false, updated_at: "" };
  }
  try {
    const synced = await syncReleaseDownloadsSnapshot(repo, token, knownModIds);
    return {
      counts: (synced && synced.counts) || {},
      fromSnapshot: false,
      updated_at: (synced && synced.updated_at) || "",
    };
  } catch {
    return { counts: {}, fromSnapshot: false, updated_at: "" };
  }
}

export async function mutateStatsJson(repo, token, mutateFn, _commitMessage = "Update workshop stats") {
  if (!token) {
    const err = new Error("服务端未配置 GITHUB_TOKEN，暂无法写入互动数据");
    err.status = 500;
    throw err;
  }

  let lastErr = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const { stats } = await getStatsJson(repo, token, { forceRefresh: true });
      const draft = normalizeStats(JSON.parse(JSON.stringify(stats)));
      const result = mutateFn(draft);
      draft.updated_at = new Date().toISOString();

      await writeVersionedJsonAsset(repo, token, STATS_ASSET_PREFIX, draft, { timeoutMs: 12000 });
      _statsCache.set(repo, { ts: Date.now(), stats: draft });
      return { stats: draft, result };
    } catch (err) {
      lastErr = err;
      if (attempt < 3) {
        await new Promise((r) => setTimeout(r, 120 + Math.floor(Math.random() * 180)));
        continue;
      }
      throw err;
    }
  }
  throw lastErr || new Error("更新点赞数据失败，请稍后再试");
}

export function buildVoterHash(modId, clientId, fallbackIp = "") {
  const seed = String(clientId || "").trim() || String(fallbackIp || "").trim() || "anonymous";
  return sha256Hex(`gsk_like_v1:${String(modId || "").trim()}:${seed.slice(0, 128)}`).slice(0, 16);
}

export function applyLikeMutation(stats, modId, voterHash, action = "toggle") {
  const cleanId = String(modId || "").trim();
  const act = ["like", "unlike", "toggle"].includes(String(action || "").toLowerCase())
    ? String(action).toLowerCase()
    : "toggle";
  const entry = stats.likes[cleanId] && typeof stats.likes[cleanId] === "object"
    ? stats.likes[cleanId]
    : { count: 0, voters: [] };
  const voters = Array.isArray(entry.voters) ? [...entry.voters] : [];
  const legacyOffset = Math.max(0, Math.floor(Number(entry.count || 0)) - voters.length);
  const idx = voters.indexOf(voterHash);
  const wasLiked = idx >= 0;

  let nowLiked = wasLiked;
  if (act === "like") {
    if (!wasLiked) voters.push(voterHash);
    nowLiked = true;
  } else if (act === "unlike") {
    if (wasLiked) voters.splice(idx, 1);
    nowLiked = false;
  } else {
    if (wasLiked) {
      voters.splice(idx, 1);
      nowLiked = false;
    } else {
      voters.push(voterHash);
      nowLiked = true;
    }
  }

  const nextCount = Math.max(0, voters.length + legacyOffset);
  stats.likes[cleanId] = { count: nextCount, voters };
  return { liked: nowLiked, likes: nextCount };
}

export async function toggleModLike(repo, token, { modId, clientId = "", fallbackIp = "", action = "toggle" }) {
  const cleanId = String(modId || "").trim();
  if (!/^[a-zA-Z0-9._-]{2,80}$/.test(cleanId)) {
    const err = new Error("非法的 MOD ID");
    err.status = 400;
    throw err;
  }
  const voterHash = buildVoterHash(cleanId, clientId, fallbackIp);
  const { result } = await mutateStatsJson(
    repo,
    token,
    (draft) => applyLikeMutation(draft, cleanId, voterHash, action),
    `Like ${cleanId} (${action})`
  );
  return {
    mod_id: cleanId,
    liked: Boolean(result && result.liked),
    likes: Number((result && result.likes) || 0),
  };
}

export function mergeStatsIntoMods(mods, releaseDownloads = {}, stats = null) {
  const cleanStats = normalizeStats(stats);
  const dlMap = releaseDownloads && typeof releaseDownloads === "object" ? releaseDownloads : {};
  return (Array.isArray(mods) ? mods : []).map((m) => {
    const id = String((m && m.id) || "").trim();
    const ghDl = Math.max(0, Math.floor(Number(dlMap[id] || 0) || 0));
    const extraDl = Math.max(0, Math.floor(Number(cleanStats.extra_downloads[id] || 0) || 0));
    const embeddedDl = Math.max(0, Math.floor(Number((m && m.downloads) || 0) || 0));
    const likeRec = cleanStats.likes[id];
    const likes = Math.max(
      0,
      Math.floor(Number((likeRec && likeRec.count) || (m && m.likes) || 0) || 0)
    );
    return {
      ...m,
      downloads: Math.max(embeddedDl, ghDl + extraDl),
      likes,
    };
  });
}

export function clearStatsCachesForTest() {
  _releaseDlCache.clear();
  _statsCache.clear();
  _releaseDlInflight.clear();
  _dlSnapSyncInflight.clear();
}
