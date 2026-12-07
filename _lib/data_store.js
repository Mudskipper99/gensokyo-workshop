import { bytesToUtf8, utf8ToBytes } from "./bytes.js";
import {
  createPublishedRelease,
  deleteReleaseAsset,
  downloadReleaseAsset,
  getReleaseById,
  getReleaseByTag,
  uploadReleaseAsset,
} from "./github.js";

export const DATA_RELEASE_TAG = "workshop-data-v1";

const RELEASE_META_TTL_MS = 120 * 1000;
const ASSET_READ_TTL_MS = 60 * 1000;
const PUBLIC_ASSETS_TTL_MS = 60 * 1000;

const _releaseCache = new Map(); // repo -> { ts, release }
const _assetCache = new Map(); // `${repo}::${prefix}` -> { ts, data, assetName, assetId, exists }
const _publicAssetsCache = new Map(); // repo -> { ts, assets }
const _releaseInflight = new Map(); // `${repo}::${forceRefresh}` -> Promise
const _assetInflight = new Map(); // `${repo}::${prefix}::${forceRefresh}` -> Promise
const _publicAssetsInflight = new Map(); // `${repo}::${forceRefresh}` -> Promise

function sanitizePrefix(prefix) {
  return String(prefix || "").trim().replace(/[^A-Za-z0-9._-]+/g, "_");
}

function escapeRegExp(str) {
  return String(str || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function isMatchingPrefixJsonAsset(assetName, prefix) {
  const cleanPrefix = sanitizePrefix(prefix);
  if (!cleanPrefix) return false;
  const name = String(assetName || "").trim();
  if (!name) return false;
  const rx = new RegExp(`^${escapeRegExp(cleanPrefix)}(?:__([a-z0-9_]+))?\\.json$`, "i");
  return rx.test(name);
}

function parseAssetTimestampScore(asset) {
  const name = String((asset && asset.name) || "");
  const m = name.match(/__([a-z0-9]+)(?:_[a-z0-9]+)?\.json$/i);
  if (m && m[1]) {
    const parsed = parseInt(m[1], 36);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  const created = Date.parse(String((asset && (asset.updated_at || asset.created_at)) || ""));
  if (Number.isFinite(created) && created > 0) return created;
  return Number((asset && asset.id) || 0) || 0;
}

export function pickLatestPrefixAsset(assets, prefix) {
  const matched = (Array.isArray(assets) ? assets : []).filter(
    (a) => a && isMatchingPrefixJsonAsset(a.name, prefix)
  );
  if (!matched.length) return null;
  matched.sort((a, b) => {
    const diff = parseAssetTimestampScore(b) - parseAssetTimestampScore(a);
    if (diff !== 0) return diff;
    return (Number(b.id || 0) || 0) - (Number(a.id || 0) || 0);
  });
  return matched[0];
}

export async function ensureDataRelease(repo, token, { forceRefresh = false } = {}) {
  const now = Date.now();
  const cached = _releaseCache.get(repo);
  if (!forceRefresh && cached && now - cached.ts < RELEASE_META_TTL_MS && cached.release) {
    return cached.release;
  }

  const inflightKey = `${repo}::${forceRefresh ? "1" : "0"}`;
  if (_releaseInflight.has(inflightKey)) {
    return await _releaseInflight.get(inflightKey);
  }

  const job = (async () => {
    try {
      const rel = await getReleaseByTag(repo, token, DATA_RELEASE_TAG);
      _releaseCache.set(repo, { ts: Date.now(), release: rel });
      return rel;
    } catch (err) {
      if (!err || err.status !== 404) {
        if (cached && cached.release) return cached.release;
        throw err;
      }
    }

    if (!token) {
      if (cached && cached.release) return cached.release;
      const err = new Error("未找到数据 Release");
      err.status = 404;
      throw err;
    }

    try {
      const created = await createPublishedRelease(repo, token, {
        tagName: DATA_RELEASE_TAG,
        name: "Workshop Runtime Data Store (Zero-Commit)",
        body: "Runtime likes & comments data assets for Gensokyo Workshop (no git commits).",
      });
      _releaseCache.set(repo, { ts: Date.now(), release: created });
      return created;
    } catch (err) {
      if (err && err.status === 422) {
        const rel = await getReleaseByTag(repo, token, DATA_RELEASE_TAG);
        _releaseCache.set(repo, { ts: Date.now(), release: rel });
        return rel;
      }
      if (cached && cached.release) return cached.release;
      throw err;
    }
  })();

  _releaseInflight.set(inflightKey, job);
  try {
    return await job;
  } finally {
    _releaseInflight.delete(inflightKey);
  }
}

async function fetchLatestReleaseObject(repo, token, { forceRefresh = false } = {}) {
  const baseRel = await ensureDataRelease(repo, token, { forceRefresh });
  if (!baseRel || !baseRel.id) return baseRel;
  if (!forceRefresh && Array.isArray(baseRel.assets)) {
    return baseRel;
  }
  const freshRel = await getReleaseById(repo, token, baseRel.id);
  _releaseCache.set(repo, { ts: Date.now(), release: freshRel });
  return freshRel;
}

async function _fetchAssetTextPublic(browserDownloadUrl, timeoutMs = 10000) {
  if (!browserDownloadUrl) return null;
  const sig =
    timeoutMs > 0 && typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
      ? AbortSignal.timeout(timeoutMs)
      : undefined;
  const resp = await fetch(browserDownloadUrl, {
    method: "GET",
    headers: { "User-Agent": "gensokyo-workshop-data/1.0" },
    ...(sig ? { signal: sig } : {}),
  });
  if (!resp.ok) return null;
  return await resp.text();
}

export function parseExpandedAssetsHtml(repo, tagName, html) {
  const cleanTag = String(tagName || DATA_RELEASE_TAG).trim();
  const escapedRepo = escapeRegExp(String(repo || "").trim());
  const escapedTag = escapeRegExp(cleanTag);
  const rx = new RegExp(`/${escapedRepo}/releases/download/${escapedTag}/([^"'?#\\s<>]+)`, "gi");
  const seen = new Set();
  const out = [];
  let match = null;
  while ((match = rx.exec(String(html || ""))) !== null) {
    const rawFile = String(match[1] || "").trim();
    if (!rawFile) continue;
    let decodedName = rawFile;
    try {
      decodedName = decodeURIComponent(rawFile);
    } catch {
      decodedName = rawFile;
    }
    if (seen.has(decodedName)) continue;
    seen.add(decodedName);
    out.push({
      id: 0,
      name: decodedName,
      browser_download_url: `https://github.com/${repo}/releases/download/${encodeURIComponent(cleanTag)}/${rawFile}`,
    });
  }
  return out;
}

export async function fetchPublicDataAssets(repo, { forceRefresh = false, timeoutMs = 8000 } = {}) {
  const now = Date.now();
  const cached = _publicAssetsCache.get(repo);
  if (!forceRefresh && cached && now - cached.ts < PUBLIC_ASSETS_TTL_MS && Array.isArray(cached.assets)) {
    return { ok: true, assets: cached.assets };
  }

  const inflightKey = `${repo}::${forceRefresh ? "1" : "0"}`;
  if (_publicAssetsInflight.has(inflightKey)) {
    return await _publicAssetsInflight.get(inflightKey);
  }

  const job = (async () => {
    try {
      const sig =
        timeoutMs > 0 && typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
          ? AbortSignal.timeout(timeoutMs)
          : undefined;
      const baseUrl = `https://github.com/${repo}/releases/expanded_assets/${encodeURIComponent(DATA_RELEASE_TAG)}`;
      const url = forceRefresh ? `${baseUrl}?_t=${Date.now()}` : baseUrl;
      const resp = await fetch(url, {
        method: "GET",
        headers: { "User-Agent": "Mozilla/5.0 (compatible; gensokyo-workshop-data/1.0)" },
        ...(sig ? { signal: sig } : {}),
      });
      if (resp.status === 404) {
        _publicAssetsCache.set(repo, { ts: Date.now(), assets: [] });
        return { ok: true, assets: [] };
      }
      if (!resp.ok) {
        return cached ? { ok: true, assets: cached.assets } : { ok: false, assets: [] };
      }
      const html = await resp.text();
      const assets = parseExpandedAssetsHtml(repo, DATA_RELEASE_TAG, html);
      _publicAssetsCache.set(repo, { ts: Date.now(), assets });
      return { ok: true, assets };
    } catch {
      return cached ? { ok: true, assets: cached.assets } : { ok: false, assets: [] };
    }
  })();

  _publicAssetsInflight.set(inflightKey, job);
  try {
    return await job;
  } finally {
    _publicAssetsInflight.delete(inflightKey);
  }
}

export async function readLatestJsonAsset(repo, token, prefix, { forceRefresh = false, timeoutMs = 10000, clone = false } = {}) {
  const cleanPrefix = sanitizePrefix(prefix);
  if (!cleanPrefix) {
    return { exists: false, data: null, assetName: "", assetId: 0 };
  }
  const cacheKey = `${repo}::${cleanPrefix}`;
  const now = Date.now();
  const cached = _assetCache.get(cacheKey);
  if (!forceRefresh && cached && now - cached.ts < ASSET_READ_TTL_MS) {
    return {
      exists: cached.exists,
      data: cached.data ? (clone ? JSON.parse(JSON.stringify(cached.data)) : cached.data) : null,
      assetName: cached.assetName,
      assetId: cached.assetId,
    };
  }

  const inflightKey = `${cacheKey}::${forceRefresh ? "1" : "0"}`;
  if (_assetInflight.has(inflightKey)) {
    const shared = await _assetInflight.get(inflightKey);
    return {
      exists: shared.exists,
      data: shared.data ? (clone ? JSON.parse(JSON.stringify(shared.data)) : shared.data) : null,
      assetName: shared.assetName,
      assetId: shared.assetId,
    };
  }

  const job = (async () => {
    try {
      // 只读路径优先走 0 GitHub REST API 配额的 releases/expanded_assets HTML 列表 + 直链下载
      if (!forceRefresh) {
        const pub = await fetchPublicDataAssets(repo, { forceRefresh: false, timeoutMs });
        if (pub && pub.ok) {
          const pubLatest = pickLatestPrefixAsset(pub.assets, cleanPrefix);
          if (!pubLatest) {
            const emptyRes = { exists: false, data: null, assetName: "", assetId: 0 };
            _assetCache.set(cacheKey, { ts: Date.now(), ...emptyRes });
            return emptyRes;
          }
          const pubDlUrl = String(pubLatest.browser_download_url || "").trim();
          if (pubDlUrl) {
            try {
              const pubText = await _fetchAssetTextPublic(pubDlUrl, timeoutMs);
              if (pubText) {
                const pubParsed = JSON.parse(pubText);
                const out = {
                  exists: true,
                  data: pubParsed,
                  assetName: pubLatest.name || "",
                  assetId: pubLatest.id || 0,
                };
                _assetCache.set(cacheKey, { ts: Date.now(), ...out });
                return out;
              }
            } catch {
              // fall through to API fallback below
            }
          }
        }
      }

      if (!token) {
        if (cached) {
          return {
            exists: cached.exists,
            data: cached.data || null,
            assetName: cached.assetName,
            assetId: cached.assetId,
          };
        }
        return { exists: false, data: null, assetName: "", assetId: 0 };
      }

      const rel = await fetchLatestReleaseObject(repo, token, { forceRefresh });
      const latest = pickLatestPrefixAsset(rel && rel.assets, cleanPrefix);
      if (!latest) {
        const res = { exists: false, data: null, assetName: "", assetId: 0 };
        _assetCache.set(cacheKey, { ts: Date.now(), ...res });
        return res;
      }

      let parsed = null;
      const dlUrl = String(latest.browser_download_url || "").trim();
      if (dlUrl) {
        try {
          const pubText = await _fetchAssetTextPublic(dlUrl, timeoutMs);
          if (pubText) parsed = JSON.parse(pubText);
        } catch {
          parsed = null;
        }
      }
      if (!parsed && token && latest.id) {
        const rawBytes = await downloadReleaseAsset(repo, token, latest.id, timeoutMs);
        parsed = JSON.parse(bytesToUtf8(rawBytes));
      }
      if (!parsed) {
        throw new Error(`无法读取数据资产 ${latest.name || cleanPrefix}`);
      }

      const out = {
        exists: true,
        data: parsed,
        assetName: latest.name || "",
        assetId: latest.id || 0,
      };
      _assetCache.set(cacheKey, { ts: Date.now(), ...out });
      return out;
    } catch (err) {
      if (err && err.status === 404) {
        const res = { exists: false, data: null, assetName: "", assetId: 0 };
        _assetCache.set(cacheKey, { ts: Date.now(), ...res });
        return res;
      }
      if (cached) {
        return {
          exists: cached.exists,
          data: cached.data || null,
          assetName: cached.assetName,
          assetId: cached.assetId,
        };
      }
      throw err;
    }
  })();

  _assetInflight.set(inflightKey, job);
  try {
    const res = await job;
    return {
      exists: res.exists,
      data: res.data ? (clone ? JSON.parse(JSON.stringify(res.data)) : res.data) : null,
      assetName: res.assetName,
      assetId: res.assetId,
    };
  } finally {
    _assetInflight.delete(inflightKey);
  }
}

export async function writeVersionedJsonAsset(repo, token, prefix, obj, { timeoutMs = 15000 } = {}) {
  const cleanPrefix = sanitizePrefix(prefix);
  if (!cleanPrefix) {
    throw new Error("非法的存储前缀");
  }
  if (!token) {
    const err = new Error("服务端未配置 GITHUB_TOKEN，暂无法写入数据");
    err.status = 500;
    throw err;
  }

  const rel = await fetchLatestReleaseObject(repo, token, { forceRefresh: true });
  const existingAssets = (Array.isArray(rel && rel.assets) ? rel.assets : []).filter(
    (a) => a && isMatchingPrefixJsonAsset(a.name, cleanPrefix)
  );

  const ts36 = Date.now().toString(36);
  const rand4 = Math.random().toString(36).slice(2, 6).padEnd(4, "0");
  const nextAssetName = `${cleanPrefix}__${ts36}_${rand4}.json`;
  const jsonText = JSON.stringify(obj, null, 2) + "\n";

  // 先写新资产，确认成功后再删旧资产，防止任何中断导致丢数据
  const uploaded = await uploadReleaseAsset(
    repo,
    token,
    rel.upload_url,
    nextAssetName,
    utf8ToBytes(jsonText),
    "application/json",
    timeoutMs
  );

  const staleAssets = existingAssets.filter((a) => a && a.id && a.id !== uploaded.id);
  if (staleAssets.length > 0) {
    await Promise.all(
      staleAssets.map((a) => deleteReleaseAsset(repo, token, a.id).catch(() => false))
    );
  }

  const cacheKey = `${repo}::${cleanPrefix}`;
  _assetCache.set(cacheKey, {
    ts: Date.now(),
    exists: true,
    data: JSON.parse(JSON.stringify(obj)),
    assetName: uploaded.name || nextAssetName,
    assetId: uploaded.id || 0,
  });

  // 顺手刷新 release 缓存中的 assets 视图
  const nextAssets = [
    ...(Array.isArray(rel && rel.assets) ? rel.assets : []).filter(
      (a) => a && !staleAssets.some((s) => s.id === a.id) && a.id !== uploaded.id
    ),
    uploaded,
  ];
  _releaseCache.set(repo, { ts: Date.now(), release: { ...rel, assets: nextAssets } });
  _publicAssetsCache.set(repo, { ts: Date.now(), assets: nextAssets });

  return {
    assetName: uploaded.name || nextAssetName,
    assetId: uploaded.id || 0,
  };
}

export function clearDataStoreCacheForTest() {
  _releaseCache.clear();
  _assetCache.clear();
  _publicAssetsCache.clear();
  _releaseInflight.clear();
  _assetInflight.clear();
  _publicAssetsInflight.clear();
}
