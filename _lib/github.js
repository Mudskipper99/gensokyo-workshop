import { base64ToUtf8, toUint8Array, utf8ToBase64, utf8ToBytes } from "./bytes.js";

const API_BASE = "https://api.github.com";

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
    const msg = (data && data.message) || text || `HTTP ${resp.status}`;
    const err = new Error(`GitHub API ${resp.status}: ${msg}`);
    err.status = resp.status;
    err.data = data;
    throw err;
  }
  return data;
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
