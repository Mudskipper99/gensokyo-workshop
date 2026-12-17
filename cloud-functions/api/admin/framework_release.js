import { checkAdminSecret, getEnv, jsonResponse, optionsResponse, sha256HexAsync } from "../../../_lib/auth.js";
import { bytesToAscii, concatBytes, utf8ToBase64 } from "../../../_lib/bytes.js";
import { publishFrameworkReleaseRecord } from "../../../_lib/db.js";
import {
  createPublishedContainer,
  createStagingContainer,
  deleteBinaryAsset,
  deleteStagingContainer,
  downloadBinaryAsset,
  getStagingContainer,
  publishStagingContainer,
  uploadBinaryAsset,
} from "../../../_lib/storage.js";
import {
  clearFrameworkManifestCacheForTest,
  fetchLegacyFrameworkManifestSha,
} from "../framework/update.js";

const API_BASE = "https://api.github.com";
const CHUNK_BYTES = 750000;
const MAX_HOTFIX_BYTES = 10 * 1024 * 1024;
const MAX_HOTFIX_PARTS = 16;
const MAX_PART_BYTES = 1.2 * 1024 * 1024;
const UNTAGGED_RELEASE_RE = /\/releases\/download\/untagged-[^/]+\//i;

function validPartCount(count) {
  return Number.isInteger(count) && count >= 1 && count <= MAX_HOTFIX_PARTS;
}

export function onRequestOptions() {
  return optionsResponse();
}

function makeAssetMeta(version) {
  const safeVer = String(version || "").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "latest";
  const shortTs = Date.now().toString(36).slice(-5);
  return {
    safeVer,
    tagName: `fw-${safeVer}-${shortTs}`,
    assetName: `gensokyo_hotfix_${safeVer}.zip`,
  };
}

function resolvePublishedAsset(repo, publishedRel, uploadedAsset, fallbackTag, fallbackAssetName) {
  const pubAssets = Array.isArray(publishedRel && publishedRel.assets) ? publishedRel.assets : [];
  const matched =
    pubAssets.find((a) => a && uploadedAsset && Number(a.id) === Number(uploadedAsset.id)) ||
    pubAssets.find((a) => a && a.name === fallbackAssetName) ||
    uploadedAsset ||
    {};
  const finalName = String(matched.name || (uploadedAsset && uploadedAsset.name) || fallbackAssetName || "").trim();
  const finalTag = String((publishedRel && publishedRel.tag_name) || fallbackTag || "").trim();
  const rawUrl = String(matched.browser_download_url || "").trim();
  const finalUrl =
    rawUrl && !UNTAGGED_RELEASE_RE.test(rawUrl)
      ? rawUrl
      : finalTag && finalName
        ? `https://github.com/${repo}/releases/download/${encodeURIComponent(finalTag)}/${encodeURIComponent(finalName)}`
        : rawUrl;
  return {
    ...matched,
    id: matched.id || (uploadedAsset && uploadedAsset.id) || 0,
    name: finalName,
    browser_download_url: finalUrl,
  };
}

async function mirrorFrameworkManifestToGitHubBestEffort(repo, token, manifest) {
  if (!repo || !token) return;
  try {
    const existingSha = await fetchLegacyFrameworkManifestSha(repo, token);
    const putBody = {
      message: `Release framework hotfix ${manifest.version}`,
      content: utf8ToBase64(JSON.stringify(manifest, null, 2) + "\n"),
      branch: "main",
    };
    if (existingSha) putBody.sha = existingSha;
    await fetch(`${API_BASE}/repos/${repo}/contents/framework_update.json`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "gensokyo-framework-releaser/2.0",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(putBody),
    });
  } catch {
    // 非关键操作：仅用于兜底老客户端直连 GitHub Raw 容灾，失败不阻断发布
  }
}

async function publishManifestAndRespond(context, repo, token, { version, changelog, asset, actualSha, size, requireFull }) {
  const patchUrl = String((asset && asset.browser_download_url) || "").trim();
  if (!patchUrl || UNTAGGED_RELEASE_RE.test(patchUrl)) {
    throw new Error(`发布热更新失败：无效的下载链接 (${patchUrl || "empty"})`);
  }

  const nextManifest = {
    schema_version: 1,
    version,
    changelog,
    patch_filename: asset.name,
    patch_url: patchUrl,
    patch_asset_id: asset.id,
    patch_sha256: actualSha,
    patch_size: size,
    require_full_package: requireFull,
    published_at: new Date().toISOString(),
  };

  await publishFrameworkReleaseRecord(context, nextManifest);

  const mirrorFlag = getEnv(context, "MIRROR_FRAMEWORK_MANIFEST_TO_GITHUB", "1").toLowerCase();
  if (mirrorFlag !== "0" && mirrorFlag !== "false") {
    const mirrorJob = mirrorFrameworkManifestToGitHubBestEffort(repo, token, nextManifest);
    if (typeof context.waitUntil === "function") {
      try {
        context.waitUntil(mirrorJob);
      } catch {
        await mirrorJob;
      }
    } else {
      await mirrorJob;
    }
  }

  clearFrameworkManifestCacheForTest();
  return jsonResponse({
    ok: true,
    manifest: nextManifest,
    message: `框架热更新 ${version} 已正式发布！所有旧版玩家启动即可收到更新推送。`,
  });
}

export async function onRequestPost(context) {
  try {
    const auth = checkAdminSecret(context);
    if (!auth.ok) {
      return jsonResponse({ ok: false, error: auth.error }, auth.status);
    }

    const token = getEnv(context, "GITHUB_TOKEN", "");
    const repo = getEnv(context, "GITHUB_REPO", "Mudskipper99/gensokyo-workshop");
    if (!token) {
      return jsonResponse({ ok: false, error: "服务端未配置 GITHUB_TOKEN" }, 500);
    }

    const reqUrl = new URL(context.request.url);
    const action = String(reqUrl.searchParams.get("action") || "").trim().toLowerCase();

    if (action === "init") {
      const body = await context.request.json().catch(() => null);
      if (!body || typeof body !== "object") {
        return jsonResponse({ ok: false, error: "请求体不是合法 JSON" }, 400);
      }
      const version = String(body.version || "").trim();
      const changelog = String(body.changelog || "").trim().slice(0, 4000);
      const size = Number(body.size || 0);
      const totalParts = Number(body.total_parts ?? 1);
      const expectedSha = String(body.sha256 || "").trim().toLowerCase();

      if (!version || version.length > 32) {
        return jsonResponse({ ok: false, error: "缺少有效版本号（例如 v1.80.2）" }, 400);
      }
      if (!Number.isInteger(size) || size < 100 || size > MAX_HOTFIX_BYTES) {
        return jsonResponse({ ok: false, error: "热更新补丁包体积无效或超过 10 MiB 上限" }, 400);
      }
      if (!validPartCount(totalParts)) {
        return jsonResponse({ ok: false, error: `分片数量必须在 1~${MAX_HOTFIX_PARTS} 之间` }, 400);
      }

      const { tagName, assetName } = makeAssetMeta(version);
      const relBody = changelog || `热更新补丁 ${version}${expectedSha ? `\nSHA-256: \`${expectedSha}\`` : ""}`;
      const relObj = await createStagingContainer(repo, token, {
        tagName,
        name: `东方幻想绘卷框架 热更新 ${version}`,
        body: relBody,
      });

      return jsonResponse({
        ok: true,
        release_id: relObj.id,
        tag_name: relObj.tag_name || tagName,
        asset_name: assetName,
        chunk_bytes: CHUNK_BYTES,
      });
    }

    if (action === "part") {
      const releaseId = Number(reqUrl.searchParams.get("release_id") || 0);
      const partIdx = Number(reqUrl.searchParams.get("part") ?? 0);
      if (!Number.isFinite(releaseId) || releaseId <= 0 || !Number.isInteger(partIdx) || partIdx < 0 || partIdx >= MAX_HOTFIX_PARTS) {
        return jsonResponse({ ok: false, error: "缺少合法的 release_id 或 part 序号" }, 400);
      }

      const partBuf = new Uint8Array(await context.request.arrayBuffer());
      if (!partBuf.byteLength || partBuf.byteLength > MAX_PART_BYTES) {
        return jsonResponse({ ok: false, error: `分片大小异常 (${partBuf.byteLength} bytes)` }, 400);
      }
      if (partIdx === 0 && (partBuf.byteLength < 2 || bytesToAscii(partBuf.subarray(0, 2)) !== "PK")) {
        await deleteStagingContainer(repo, token, releaseId);
        return jsonResponse({ ok: false, error: "上传的文件不是有效的 .zip 热更新补丁包" }, 400);
      }

      const relObj = await getStagingContainer(repo, token, releaseId);
      const partName = `__fw_part_${partIdx}.bin`;
      await uploadBinaryAsset(repo, token, relObj.upload_url, partName, partBuf, "application/octet-stream");
      return jsonResponse({ ok: true, part: partIdx, size: partBuf.byteLength });
    }

    if (action === "complete") {
      const body = await context.request.json().catch(() => null);
      if (!body || typeof body !== "object") {
        return jsonResponse({ ok: false, error: "请求体不是合法 JSON" }, 400);
      }
      const releaseId = Number(body.release_id || 0);
      const version = String(body.version || "").trim();
      const changelog = String(body.changelog || "").trim().slice(0, 4000);
      const expectedSha = String(body.sha256 || "").trim().toLowerCase();
      const requireFull = Boolean(body.require_full);
      const totalParts = Number(body.total_parts ?? 1);
      const expectedSize = Number(body.size ?? 0);
      if (!validPartCount(totalParts)) {
        return jsonResponse({ ok: false, error: `分片数量必须在 1~${MAX_HOTFIX_PARTS} 之间` }, 400);
      }
      if (!Number.isInteger(expectedSize) || expectedSize < 0 || expectedSize > MAX_HOTFIX_BYTES) {
        return jsonResponse({ ok: false, error: "热更新补丁包体积无效或超过 10 MiB 上限" }, 400);
      }

      if (!Number.isFinite(releaseId) || releaseId <= 0 || !version) {
        return jsonResponse({ ok: false, error: "缺少合法的 release_id 或版本号" }, 400);
      }

      const relObj = await getStagingContainer(repo, token, releaseId);
      const assets = Array.isArray(relObj.assets) ? relObj.assets : [];
      const partAssets = [];
      const tempAssetIds = [];

      for (let i = 0; i < totalParts; i++) {
        const partName = `__fw_part_${i}.bin`;
        const a = assets.find((item) => item.name === partName);
        if (!a) {
          return jsonResponse({ ok: false, error: `缺少上传分片 ${partName}` }, 400);
        }
        partAssets.push(a);
        tempAssetIds.push(a.id);
      }

      const partBufs = await Promise.all(partAssets.map((a) => downloadBinaryAsset(repo, token, a.id, 25000)));
      const zipBuf = concatBytes(partBufs);

      if (expectedSize > 0 && zipBuf.byteLength !== expectedSize) {
        await deleteStagingContainer(repo, token, releaseId);
        return jsonResponse({ ok: false, error: "合并后补丁体积与声明不一致，草稿已丢弃" }, 400);
      }
      if (zipBuf.byteLength < 100 || zipBuf.byteLength > MAX_HOTFIX_BYTES || bytesToAscii(zipBuf.subarray(0, 2)) !== "PK") {
        await deleteStagingContainer(repo, token, releaseId);
        return jsonResponse({ ok: false, error: "合并后的文件不是有效的 .zip 热更新补丁包" }, 400);
      }

      const actualSha = await sha256HexAsync(zipBuf);
      if (expectedSha && expectedSha !== actualSha) {
        await deleteStagingContainer(repo, token, releaseId);
        return jsonResponse({ ok: false, error: "补丁包 SHA-256 与清单不一致，请检查是否选对了对应版本的补丁" }, 400);
      }

      const meta = makeAssetMeta(version);
      const assetName = meta.assetName;
      const uploadedAsset = await uploadBinaryAsset(repo, token, relObj.upload_url, assetName, zipBuf, "application/zip");
      await Promise.all(tempAssetIds.map((tid) => deleteBinaryAsset(repo, token, tid).catch(() => false)));
      const finalTag = String(relObj.tag_name || "").trim() || meta.tagName;
      const publishedRel = await publishStagingContainer(repo, token, releaseId, {
        tag_name: finalTag,
        draft: false,
        prerelease: false,
      });
      const finalAsset = resolvePublishedAsset(repo, publishedRel, uploadedAsset, finalTag, assetName);

      return await publishManifestAndRespond(context, repo, token, {
        version,
        changelog,
        asset: finalAsset,
        actualSha,
        size: zipBuf.byteLength,
        requireFull,
      });
    }

    // 单次 POST 兼容路径
    const hdrs = context.request.headers;
    const version = decodeURIComponent(hdrs.get("X-Fw-Version") || "").trim();
    const changelog = decodeURIComponent(hdrs.get("X-Fw-Changelog") || "").trim().slice(0, 4000);
    const expectedSha = (hdrs.get("X-Fw-Sha256") || "").trim().toLowerCase();
    const requireFull = (hdrs.get("X-Fw-Require-Full") || "0") === "1";

    if (!version || version.length > 32) {
      return jsonResponse({ ok: false, error: "缺少有效版本号（例如 v1.63）" }, 400);
    }

    const zipBuf = new Uint8Array(await context.request.arrayBuffer());
    if (zipBuf.byteLength < 100 || bytesToAscii(zipBuf.subarray(0, 2)) !== "PK") {
      return jsonResponse({ ok: false, error: "上传的文件不是有效的 .zip 热更新补丁包" }, 400);
    }
    if (zipBuf.byteLength > MAX_HOTFIX_BYTES) {
      return jsonResponse({ ok: false, error: "补丁包体积超过 10 MiB，请确认上传的是热更新补丁包而非完整整合包" }, 400);
    }

    const actualSha = await sha256HexAsync(zipBuf);
    if (expectedSha && expectedSha !== actualSha) {
      return jsonResponse({ ok: false, error: "补丁包 SHA-256 与清单不一致，请检查是否选对了对应版本的补丁" }, 400);
    }

    const { tagName, assetName } = makeAssetMeta(version);
    const relObj = await createPublishedContainer(repo, token, {
      tagName,
      name: `东方幻想绘卷框架 热更新 ${version}`,
      body: changelog || `热更新补丁 ${version}\nSHA-256: \`${actualSha}\``,
    });

    const uploadedAsset = await uploadBinaryAsset(repo, token, relObj.upload_url, assetName, zipBuf, "application/zip");
    const finalAsset = resolvePublishedAsset(repo, relObj, uploadedAsset, tagName, assetName);
    return await publishManifestAndRespond(context, repo, token, {
      version,
      changelog,
      asset: finalAsset,
      actualSha,
      size: zipBuf.byteLength,
      requireFull,
    });
  } catch (err) {
    const status = err && err.status >= 400 && err.status < 600 ? err.status : 500;
    return jsonResponse({ ok: false, error: (err && err.message) || String(err) }, status);
  }
}
