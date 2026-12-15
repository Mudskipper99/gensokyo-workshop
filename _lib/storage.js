/**
 * Pluggable Binary Storage Abstraction (Phase 1: GitHub Releases driver, Phase 2: S3 / Cloudflare R2 ready).
 *
 * 将 `.pck`、封面图、说明书、热更新补丁等二进制资产读写收口到统一抽象层，
 * Phase 1 默认继续沿用 GitHub Releases 以零成本向后兼容现有下载地址，
 * Phase 2 接入 Cloudflare R2 + EdgeOne 回源或任意 S3 对象存储时只需在此新增驱动即可。
 */

import { getEnv } from "./auth.js";
import {
  createDraftRelease,
  createPublishedRelease,
  deleteGitTag,
  deleteRelease,
  deleteReleaseAsset,
  downloadReleaseAsset,
  downloadReleaseAssetStream,
  getReleaseById,
  getReleaseByTag,
  listReleases,
  updateRelease,
  uploadReleaseAsset,
} from "./github.js";

export const DEFAULT_GITHUB_MIRRORS = [
  "https://gh-proxy.com/",
  "https://ghfast.top/",
  "https://mirror.ghproxy.com/",
];

export function getStorageDriverName(context) {
  const configured = getEnv(context, "STORAGE_DRIVER", "github-releases").toLowerCase();
  if (configured === "r2" || configured === "s3") {
    return configured;
  }
  return "github-releases";
}

/**
 * 为二进制直链构建下载候选列表：
 * - GitHub Releases 直链自动附加国内镜像加速候选；
 * - 对象存储 / EdgeOne 自定义域名直链原样直出，不套多余反代。
 */
export function resolveDownloadTargets(directUrl, { preferDirect = false } = {}) {
  const url = String(directUrl || "").trim();
  if (!url) {
    return { primary: "", mirrors: [] };
  }
  if (url.startsWith("https://github.com/")) {
    const mirrorUrls = DEFAULT_GITHUB_MIRRORS.map((p) => `${p}${url}`);
    const mirrors = preferDirect ? [url, ...mirrorUrls] : [...mirrorUrls, url];
    return {
      primary: preferDirect ? url : mirrorUrls[0],
      mirrors,
    };
  }
  return {
    primary: url,
    mirrors: [url],
  };
}

export async function createStagingContainer(repo, token, { tagName, name, body = "" }) {
  return await createDraftRelease(repo, token, { tagName, name, body });
}

export async function getStagingContainer(repo, token, containerId) {
  return await getReleaseById(repo, token, containerId);
}

export async function publishStagingContainer(repo, token, containerId, patch) {
  return await updateRelease(repo, token, containerId, patch);
}

export async function deleteStagingContainer(repo, token, containerId, tagName = "") {
  if (containerId) {
    await deleteRelease(repo, token, containerId).catch(() => false);
  }
  if (tagName) {
    await deleteGitTag(repo, token, tagName).catch(() => false);
  }
  return true;
}

export async function getOrCreateMediaContainer(repo, token, { preferredTag = "", fallbackTag = "", name = "", body = "" }) {
  let targetRelease = null;
  let resolvedTag = String(preferredTag || "").trim();
  let created = false;
  if (resolvedTag) {
    try {
      targetRelease = await getReleaseByTag(repo, token, resolvedTag);
    } catch {
      targetRelease = null;
    }
  }
  if (!targetRelease) {
    resolvedTag = String(fallbackTag || "").trim();
    targetRelease = await createPublishedRelease(repo, token, {
      tagName: resolvedTag,
      name,
      body,
    });
    created = true;
  }
  return { container: targetRelease, tag: resolvedTag, created };
}

export async function getPublishedContainerByTag(repo, token, tagName) {
  return await getReleaseByTag(repo, token, tagName);
}

export async function createPublishedContainer(repo, token, { tagName, name, body = "" }) {
  return await createPublishedRelease(repo, token, { tagName, name, body });
}

export async function uploadBinaryAsset(repo, token, uploadTarget, filename, bytes, contentType = "application/octet-stream", timeoutMs = 30000) {
  return await uploadReleaseAsset(repo, token, uploadTarget, filename, bytes, contentType, timeoutMs);
}

export async function downloadBinaryAsset(repo, token, assetId, timeoutMs = 25000) {
  return await downloadReleaseAsset(repo, token, assetId, timeoutMs);
}

export async function downloadBinaryAssetStream(repo, token, assetId, timeoutMs = 25000) {
  return await downloadReleaseAssetStream(repo, token, assetId, timeoutMs);
}

export async function deleteBinaryAsset(repo, token, assetId) {
  return await deleteReleaseAsset(repo, token, assetId);
}

export async function cleanupContainersByTags(repo, token, tags = []) {
  const uniqueTags = Array.from(new Set((Array.isArray(tags) ? tags : []).map((t) => String(t || "").trim()).filter(Boolean)));
  if (!uniqueTags.length) return;
  try {
    // 优先按 tag 精确查找并删除，避免 listReleases 50 条分页漏删老 Release
    for (const tag of uniqueTags) {
      try {
        const rel = await getReleaseByTag(repo, token, tag);
        if (rel && rel.id) {
          await deleteRelease(repo, token, rel.id).catch(() => {});
        }
      } catch {
        // Fallback if release already deleted or draft
      }
      await deleteGitTag(repo, token, tag).catch(() => {});
    }
  } catch {
    // Fallback best-effort scan
    try {
      const allRel = await listReleases(repo, token, 50);
      for (const t of uniqueTags) {
        const rel = allRel.find((r) => r.tag_name === t);
        if (rel) await deleteRelease(repo, token, rel.id).catch(() => {});
        await deleteGitTag(repo, token, t).catch(() => {});
      }
    } catch {
      // best-effort
    }
  }
}
