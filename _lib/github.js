import { formatRateLimitResetHint } from "./auth.js";
import { base64ToUtf8, toUint8Array, utf8ToBase64, utf8ToBytes } from "./bytes.js";

const API_BASE = "https://api.github.com";
const PUBLIC_INDEX_TTL_MS = 60 * 1000;
const _publicIndexCache = new Map(); // repo -> { ts, index }
const _publicIndexInflight = new Map(); // `${repo}::${forceRefresh}` -> Promise

function ghHeaders(token, extra = {}) {
  const h = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "gensokyo-workshop-gateway/1.0",
    ...extra,
  };
  if (token) {
    h.Authorization = `Bearer ${token}`;
  }
  return h;
}

function _buildTimeoutSignal(timeoutMs, existingSignal) {
  if (existingSignal) return existingSignal;
  const ms = Number(timeoutMs || 0);
  if (ms > 0 && typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    return AbortSignal.timeout(ms);
  }
  return undefined;
}

async function ghJson(url, token, options = {}, timeoutMs = 15000) {
  const signal = _buildTimeoutSignal(timeoutMs, options.signal);
  const fetchOpts = {
    ...options,
    headers: ghHeaders(token, options.headers || {}),
  };
  if (signal) fetchOpts.signal = signal;
  const resp = await fetch(url, fetchOpts);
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
    err.rawMessage = rawMsg;
    if (isRateLimited) {
      err.rateLimited = true;
      err.rateLimitReset = resetSec;
    }
    throw err;
  }
  return data;
}

export function invalidatePublicIndexCache(repo = "") {
  if (repo) {
    _publicIndexCache.delete(repo);
  } else {
    _publicIndexCache.clear();
  }
}

export function clearGithubIndexCacheForTest() {
  _publicIndexCache.clear();
  _publicIndexInflight.clear();
}

function _emptyWorkshopIndex(repo) {
  return {
    schema_version: 1,
    updated_at: "",
    repo,
    mods: [],
  };
}

function _normalizeLoadedIndex(parsed, repo) {
  if (!parsed || typeof parsed !== "object") return null;
  const idx = {
    ...parsed,
    schema_version: parsed.schema_version || 1,
    repo: parsed.repo || repo,
    mods: Array.isArray(parsed.mods) ? parsed.mods : [],
  };
  return idx;
}

export async function getPublicIndexJson(repo, token = "", { forceRefresh = false, timeoutMs = 9000, clone = false } = {}) {
  const now = Date.now();
  const cached = _publicIndexCache.get(repo);
  if (!forceRefresh && cached && now - cached.ts < PUBLIC_INDEX_TTL_MS && cached.index) {
    return {
      index: clone ? JSON.parse(JSON.stringify(cached.index)) : cached.index,
      sha: null,
      source: "cache",
    };
  }

  const inflightKey = `${repo}::${forceRefresh ? "1" : "0"}`;
  if (_publicIndexInflight.has(inflightKey)) {
    const shared = await _publicIndexInflight.get(inflightKey);
    return {
      index: clone ? JSON.parse(JSON.stringify(shared.index)) : shared.index,
      sha: shared.sha || null,
      source: shared.source || "inflight",
    };
  }

  const job = (async () => {
    const fetchRaw = async (bustCache) => {
      const sig = _buildTimeoutSignal(timeoutMs);
      const rawUrl = bustCache
        ? `https://raw.githubusercontent.com/${repo}/main/index.json?_t=${Date.now()}`
        : `https://raw.githubusercontent.com/${repo}/main/index.json`;
      const resp = await fetch(rawUrl, {
        headers: {
          "User-Agent": "gensokyo-workshop-node/1.0",
          ...(bustCache ? { "Cache-Control": "no-cache" } : {}),
        },
        ...(sig ? { signal: sig } : {}),
      });
      if (!resp.ok) {
        if (resp.status === 404) {
          return { index: _emptyWorkshopIndex(repo), sha: null, source: "raw_empty" };
        }
        return null;
      }
      const parsed = _normalizeLoadedIndex(await resp.json().catch(() => null), repo);
      if (!parsed) return null;
      return { index: parsed, sha: null, source: "raw" };
    };

    let result = null;
    if (!forceRefresh) {
      try {
        result = await fetchRaw(false);
      } catch {
        result = null;
      }
      if (!result && token) {
        try {
          const apiRes = await getIndexJson(repo, token);
          if (apiRes && apiRes.index) {
            result = { index: _normalizeLoadedIndex(apiRes.index, repo), sha: apiRes.sha || null, source: "api" };
          }
        } catch {
          result = null;
        }
      }
    } else {
      if (token) {
        try {
          const apiRes = await getIndexJson(repo, token);
          if (apiRes && apiRes.index) {
            result = { index: _normalizeLoadedIndex(apiRes.index, repo), sha: apiRes.sha || null, source: "api" };
          }
        } catch {
          result = null;
        }
      }
      if (!result) {
        try {
          result = await fetchRaw(true);
        } catch {
          result = null;
        }
      }
    }

    if (result && result.index) {
      _publicIndexCache.set(repo, { ts: Date.now(), index: result.index });
      return result;
    }

    if (cached && cached.index) {
      return { index: cached.index, sha: null, source: "stale" };
    }
    return { index: _emptyWorkshopIndex(repo), sha: null, source: "empty" };
  })();

  _publicIndexInflight.set(inflightKey, job);
  try {
    const resolved = await job;
    return {
      index: clone ? JSON.parse(JSON.stringify(resolved.index)) : resolved.index,
      sha: resolved.sha || null,
      source: resolved.source || "raw",
    };
  } finally {
    _publicIndexInflight.delete(inflightKey);
  }
}

export async function getIndexJson(repo, token) {
  const url = `${API_BASE}/repos/${repo}/contents/index.json?ref=main&_t=${Date.now()}`;
  try {
    const data = await ghJson(url, token);
    const decoded = base64ToUtf8(String(data.content || ""));
    const parsed = JSON.parse(decoded);
    if (!Array.isArray(parsed.mods)) parsed.mods = [];
    return { index: parsed, sha: data.sha };
  } catch (err) {
    if (err.status === 404) {
      return {
        index: {
          schema_version: 1,
          updated_at: new Date().toISOString(),
          repo,
          mods: [],
        },
        sha: null,
      };
    }
    throw err;
  }
}

export async function putIndexJson(repo, token, mutateFn, commitMessage = "Update workshop index.json") {
  let attempt = 0;
  while (attempt < 2) {
    attempt += 1;
    const { index, sha } = await getIndexJson(repo, token);
    const nextIndex = mutateFn(JSON.parse(JSON.stringify(index)));
    nextIndex.schema_version = nextIndex.schema_version || 1;
    nextIndex.repo = repo;
    nextIndex.updated_at = new Date().toISOString();
    const contentB64 = utf8ToBase64(JSON.stringify(nextIndex, null, 2) + "\n");
    const body = {
      message: commitMessage,
      content: contentB64,
      branch: "main",
    };
    if (sha) body.sha = sha;
    try {
      await ghJson(`${API_BASE}/repos/${repo}/contents/index.json`, token, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      _publicIndexCache.set(repo, { ts: Date.now(), index: JSON.parse(JSON.stringify(nextIndex)) });
      return nextIndex;
    } catch (err) {
      if (err.status === 409 && attempt < 2) {
        continue;
      }
      throw err;
    }
  }
  throw new Error("更新 index.json 时发生并发冲突");
}

export async function listReleases(repo, token, perPage = 30, timeoutMs = 8000) {
  return await ghJson(`${API_BASE}/repos/${repo}/releases?per_page=${perPage}&_t=${Date.now()}`, token, {}, timeoutMs);
}

export async function getReleaseById(repo, token, releaseId) {
  return await ghJson(`${API_BASE}/repos/${repo}/releases/${releaseId}?_t=${Date.now()}`, token);
}

export async function getReleaseByTag(repo, token, tagName) {
  return await ghJson(`${API_BASE}/repos/${repo}/releases/tags/${encodeURIComponent(tagName)}?_t=${Date.now()}`, token);
}

export async function createPublishedRelease(repo, token, { tagName, name, body = "" }) {
  return await ghJson(`${API_BASE}/repos/${repo}/releases`, token, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      tag_name: tagName,
      target_commitish: "main",
      name,
      body,
      draft: false,
      prerelease: false,
    }),
  });
}

export async function createDraftRelease(repo, token, { tagName, name, body = "" }) {
  return await ghJson(`${API_BASE}/repos/${repo}/releases`, token, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      tag_name: tagName,
      target_commitish: "main",
      name,
      body,
      draft: true,
      prerelease: false,
    }),
  });
}

export async function updateRelease(repo, token, releaseId, patch) {
  return await ghJson(`${API_BASE}/repos/${repo}/releases/${releaseId}`, token, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
}

export async function deleteRelease(repo, token, releaseId) {
  const resp = await fetch(`${API_BASE}/repos/${repo}/releases/${releaseId}`, {
    method: "DELETE",
    headers: ghHeaders(token),
  });
  if (!resp.ok && resp.status !== 404) {
    throw new Error(`删除 Release 失败: HTTP ${resp.status}`);
  }
  return true;
}

export async function deleteGitTag(repo, token, tagName) {
  if (!tagName) return false;
  const resp = await fetch(`${API_BASE}/repos/${repo}/git/refs/tags/${encodeURIComponent(tagName)}`, {
    method: "DELETE",
    headers: ghHeaders(token),
  });
  return resp.ok || resp.status === 404;
}

export async function uploadReleaseAsset(repo, token, uploadUrlTemplate, filename, bytes, contentType = "application/octet-stream", timeoutMs = 30000) {
  let baseUpload = String(uploadUrlTemplate || "").replace(/\{[^}]*\}/g, "");
  if (!baseUpload) {
    throw new Error("缺少 GitHub Release upload_url");
  }
  const url = `${baseUpload}?name=${encodeURIComponent(filename)}`;
  const bodyData = typeof bytes === "string" ? utf8ToBytes(bytes) : toUint8Array(bytes);
  const sig = _buildTimeoutSignal(timeoutMs);
  const resp = await fetch(url, {
    method: "POST",
    headers: ghHeaders(token, {
      "Content-Type": contentType,
      "Content-Length": String(bodyData.byteLength),
    }),
    body: bodyData,
    ...(sig ? { signal: sig } : {}),
  });
  const text = await resp.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!resp.ok) {
    throw new Error(`上传资产 ${filename} 失败: HTTP ${resp.status} ${(data && data.message) || text}`);
  }
  return data;
}

export async function deleteReleaseAsset(repo, token, assetId) {
  const resp = await fetch(`${API_BASE}/repos/${repo}/releases/assets/${assetId}`, {
    method: "DELETE",
    headers: ghHeaders(token),
  });
  return resp.ok || resp.status === 404;
}

async function _fetchReleaseAssetResponse(repo, token, assetId, timeoutMs = 25000) {
  const apiUrl = `${API_BASE}/repos/${repo}/releases/assets/${assetId}`;
  const sig1 = _buildTimeoutSignal(timeoutMs);
  const resp = await fetch(apiUrl, {
    method: "GET",
    headers: ghHeaders(token, { Accept: "application/octet-stream" }),
    redirect: "manual",
    ...(sig1 ? { signal: sig1 } : {}),
  });
  if ([301, 302, 303, 307, 308].includes(resp.status)) {
    const location = resp.headers.get("location");
    if (!location) {
      throw new Error(`GitHub 资产重定向缺少 Location (${assetId})`);
    }
    // 跳转到 AWS S3 签名链接时绝不能携带 Authorization 头，否则 S3 会返回 400
    const sig2 = _buildTimeoutSignal(timeoutMs);
    const s3Resp = await fetch(location, {
      method: "GET",
      ...(sig2 ? { signal: sig2 } : {}),
    });
    if (!s3Resp.ok) {
      throw new Error(`拉取资产内容失败: HTTP ${s3Resp.status}`);
    }
    return s3Resp;
  }
  if (!resp.ok) {
    throw new Error(`下载 GitHub 资产失败: HTTP ${resp.status}`);
  }
  return resp;
}

export async function downloadReleaseAssetStream(repo, token, assetId, timeoutMs = 25000) {
  const res = await _fetchReleaseAssetResponse(repo, token, assetId, timeoutMs);
  const size = Number(res.headers.get("content-length") || 0);
  return { response: res, size };
}

export async function downloadReleaseAsset(repo, token, assetId, timeoutMs = 25000) {
  const res = await _fetchReleaseAssetResponse(repo, token, assetId, timeoutMs);
  return new Uint8Array(await res.arrayBuffer());
}
