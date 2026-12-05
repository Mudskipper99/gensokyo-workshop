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

const RELEASE_META_TTL_MS = 30 * 1000;
const ASSET_READ_TTL_MS = 8 * 1000;

const _releaseCache = new Map(); // repo -> { ts, release }
const _assetCache = new Map(); // `${repo}::${prefix}` -> { ts, data, assetName, assetId, exists }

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

  try {
    const rel = await getReleaseByTag(repo, token, DATA_RELEASE_TAG);
    _releaseCache.set(repo, { ts: now, release: rel });
    return rel;
  } catch (err) {
    if (!err || err.status !== 404) {
      throw err;
    }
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
    throw err;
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

export async function readLatestJsonAsset(repo, token, prefix, { forceRefresh = false, timeoutMs = 10000 } = {}) {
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
      data: cached.data ? JSON.parse(JSON.stringify(cached.data)) : null,
      assetName: cached.assetName,
      assetId: cached.assetId,
    };
  }

  if (!token) {
    // 无 token 时尝试通过公共 releases/tag API 或直接返回缓存
    return cached
      ? {
          exists: cached.exists,
          data: cached.data ? JSON.parse(JSON.stringify(cached.data)) : null,
          assetName: cached.assetName,
          assetId: cached.assetId,
        }
      : { exists: false, data: null, assetName: "", assetId: 0 };
  }

  try {
    const rel = await fetchLatestReleaseObject(repo, token, { forceRefresh });
    const latest = pickLatestPrefixAsset(rel && rel.assets, cleanPrefix);
    if (!latest) {
      _assetCache.set(cacheKey, { ts: now, exists: false, data: null, assetName: "", assetId: 0 });
      return { exists: false, data: null, assetName: "", assetId: 0 };
    }
    const rawBytes = await downloadReleaseAsset(repo, token, latest.id, timeoutMs);
    const parsed = JSON.parse(bytesToUtf8(rawBytes));
    _assetCache.set(cacheKey, {
      ts: Date.now(),
      exists: true,
      data: parsed,
      assetName: latest.name || "",
      assetId: latest.id || 0,
    });
    return {
      exists: true,
      data: JSON.parse(JSON.stringify(parsed)),
      assetName: latest.name || "",
      assetId: latest.id || 0,
    };
  } catch (err) {
    if (err && err.status === 404) {
      _assetCache.set(cacheKey, { ts: now, exists: false, data: null, assetName: "", assetId: 0 });
      return { exists: false, data: null, assetName: "", assetId: 0 };
    }
    if (cached) {
      return {
        exists: cached.exists,
        data: cached.data ? JSON.parse(JSON.stringify(cached.data)) : null,
        assetName: cached.assetName,
        assetId: cached.assetId,
      };
    }
    throw err;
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

  return {
    assetName: uploaded.name || nextAssetName,
    assetId: uploaded.id || 0,
  };
}

export function clearDataStoreCacheForTest() {
  _releaseCache.clear();
  _assetCache.clear();
}
