import { sha256Hex } from "./auth.js";

const API_BASE = "https://api.github.com";
export const STATS_BRANCH = "workshop-stats";
export const STATS_FILE = "stats.json";

const RELEASE_DL_TTL_MS = 180 * 1000;
const RELEASE_DL_STALE_MAX_MS = 300 * 1000;
const STATS_CACHE_TTL_MS = 10 * 1000;

const _releaseDlCache = new Map(); // repo -> { ts, counts }
const _statsCache = new Map(); // repo -> { ts, stats, sha }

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
    const msg = (data && data.message) || text || `HTTP ${resp.status}`;
    const err = new Error(`GitHub API ${resp.status}: ${msg}`);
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
  // Sort known ids longest-first so prefix matching mod-<id>- never collides with shorter prefixes
  const knownList = Array.from(knownSet).sort((a, b) => b.length - a.length);
  const seenReleaseKeys = new Set();

  for (const rel of Array.isArray(releases) ? releases : []) {
    if (!rel || rel.draft) continue;
    const tag = String(rel.tag_name || "");
    if (!tag.startsWith("mod-")) continue;
    const dedupKey = rel.id != null ? `id:${rel.id}` : `tag:${tag}`;
    if (seenReleaseKeys.has(dedupKey)) continue;
    seenReleaseKeys.add(dedupKey);

    for (const asset of Array.isArray(rel.assets) ? rel.assets : []) {
      const aname = String(asset && asset.name || "").trim();
      const dc = Math.max(0, Math.floor(Number(asset && asset.download_count || 0) || 0));
      if (!aname.toLowerCase().endsWith(".pck") || dc <= 0) continue;

      const stem = aname.slice(0, -4);
      let targetId = "";
      if (knownSet.size === 0 || knownSet.has(stem)) {
        targetId = stem;
      } else {
        for (const kid of knownList) {
          if (tag.startsWith(`mod-${kid}-`)) {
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

export async function getReleaseDownloadCounts(repo, token, { forceRefresh = false, knownModIds = [] } = {}) {
  const now = Date.now();
  const cached = _releaseDlCache.get(repo);
  if (cached) {
    const age = now - cached.ts;
    if (!forceRefresh && age < RELEASE_DL_TTL_MS) {
      return cached.counts;
    }
    // Even on nocache=1 (e.g. user clicked refresh for new likes/mods), reuse recent release counts
    // if fresh enough (< 5 min) so /api/mods stays fast and never hits client 12s timeout
    if (forceRefresh && age < RELEASE_DL_STALE_MAX_MS && Object.keys(cached.counts).length > 0) {
      return cached.counts;
    }
  }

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

    // Fetch pages 1 & 2 in parallel (covers up to 200 releases in a single RTT instead of 2 serial RTTs!)
    const [p1, p2] = await Promise.all([
      fetchPage(1),
      fetchPage(2).catch(() => []),
    ]);
    const allReleases = p1.length < 100 ? [...p1] : [...p1, ...p2];

    if (p1.length === 100 && p2.length === 100) {
      const [p3, p4] = await Promise.all([
        fetchPage(3).catch(() => []),
        fetchPage(4).catch(() => []),
      ]);
      allReleases.push(...p3, ...p4);
      if (p4.length === 100) {
        const [p5, p6] = await Promise.all([
          fetchPage(5).catch(() => []),
          fetchPage(6).catch(() => []),
        ]);
        allReleases.push(...p5, ...p6);
      }
    }

    const counts = aggregateReleaseDownloads(allReleases, knownModIds);
    if (Object.keys(counts).length > 0 || !cached) {
      _releaseDlCache.set(repo, { ts: now, counts });
      return counts;
    }
    return cached.counts;
  } catch {
    return cached ? cached.counts : {};
  }
}

export async function getStatsJson(repo, token, { forceRefresh = false } = {}) {
  const now = Date.now();
  const cached = _statsCache.get(repo);
  if (!forceRefresh && cached && now - cached.ts < STATS_CACHE_TTL_MS) {
    return { stats: normalizeStats(cached.stats), sha: cached.sha };
  }

  if (token) {
    try {
      const data = await ghJson(
        `${API_BASE}/repos/${repo}/contents/${STATS_FILE}?ref=${STATS_BRANCH}&_t=${now}`,
        token,
        {},
        9000
      );
      const decoded = Buffer.from(String(data.content || "").replace(/\s+/g, ""), "base64").toString("utf8");
      const stats = normalizeStats(JSON.parse(decoded));
      _statsCache.set(repo, { ts: now, stats, sha: data.sha || null });
      return { stats, sha: data.sha || null };
    } catch (err) {
      if (err && err.status === 404) {
        const empty = createEmptyStats();
        _statsCache.set(repo, { ts: now, stats: empty, sha: null });
        return { stats: empty, sha: null };
      }
      if (cached) {
        return { stats: normalizeStats(cached.stats), sha: cached.sha };
      }
    }
  }

  try {
    const sig = buildSignal(7000);
    const resp = await fetch(
      `https://raw.githubusercontent.com/${repo}/${STATS_BRANCH}/${STATS_FILE}?_t=${now}`,
      {
        headers: { "User-Agent": "gensokyo-workshop-stats/1.0", "Cache-Control": "no-cache" },
        ...(sig ? { signal: sig } : {}),
      }
    );
    if (resp.ok) {
      const stats = normalizeStats(await resp.json());
      _statsCache.set(repo, { ts: now, stats, sha: null });
      return { stats, sha: null };
    }
  } catch {
    // ignore
  }
  return { stats: cached ? normalizeStats(cached.stats) : createEmptyStats(), sha: cached ? cached.sha : null };
}

async function ensureOrphanStatsBranch(repo, token, contentText, commitMessage) {
  const blob = await ghJson(
    `${API_BASE}/repos/${repo}/git/blobs`,
    token,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: Buffer.from(contentText, "utf8").toString("base64"),
        encoding: "base64",
      }),
    },
    12000
  );

  const tree = await ghJson(
    `${API_BASE}/repos/${repo}/git/trees`,
    token,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tree: [
          {
            path: STATS_FILE,
            mode: "100644",
            type: "blob",
            sha: blob.sha,
          },
        ],
      }),
    },
    12000
  );

  const commit = await ghJson(
    `${API_BASE}/repos/${repo}/git/commits`,
    token,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        message: commitMessage,
        tree: tree.sha,
        parents: [],
      }),
    },
    12000
  );

  try {
    await ghJson(
      `${API_BASE}/repos/${repo}/git/refs`,
      token,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ref: `refs/heads/${STATS_BRANCH}`,
          sha: commit.sha,
        }),
      },
      12000
    );
    return { created: true, sha: blob.sha };
  } catch (err) {
    // 422 means another concurrent request just created the branch
    if (err && err.status === 422) {
      return { created: false, sha: null };
    }
    throw err;
  }
}

export async function mutateStatsJson(repo, token, mutateFn, commitMessage = "Update workshop stats") {
  if (!token) {
    const err = new Error("服务端未配置 GITHUB_TOKEN，暂无法写入互动数据");
    err.status = 500;
    throw err;
  }

  let lastErr = null;
  for (let attempt = 1; attempt <= 6; attempt += 1) {
    const { stats, sha } = await getStatsJson(repo, token, { forceRefresh: true });
    const draft = normalizeStats(JSON.parse(JSON.stringify(stats)));
    const result = mutateFn(draft);
    draft.updated_at = new Date().toISOString();
    const contentText = JSON.stringify(draft, null, 2) + "\n";

    if (!sha) {
      const initRes = await ensureOrphanStatsBranch(repo, token, contentText, commitMessage);
      if (initRes.created) {
        _statsCache.set(repo, { ts: Date.now(), stats: draft, sha: initRes.sha });
        return { stats: draft, result };
      }
      await new Promise((r) => setTimeout(r, 120 + Math.floor(Math.random() * 180)));
      continue;
    }

    try {
      const putRes = await ghJson(
        `${API_BASE}/repos/${repo}/contents/${STATS_FILE}`,
        token,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            message: commitMessage,
            content: Buffer.from(contentText, "utf8").toString("base64"),
            branch: STATS_BRANCH,
            sha,
          }),
        },
        12000
      );
      const nextSha = (putRes && putRes.content && putRes.content.sha) || null;
      _statsCache.set(repo, { ts: Date.now(), stats: draft, sha: nextSha });
      return { stats: draft, result };
    } catch (err) {
      lastErr = err;
      if (err && (err.status === 409 || err.status === 422) && attempt < 6) {
        await new Promise((r) => setTimeout(r, 120 + Math.floor(Math.random() * 200)));
        continue;
      }
      throw err;
    }
  }
  throw lastErr || new Error("更新点赞数据发生并发冲突，请稍后再试");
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
}
