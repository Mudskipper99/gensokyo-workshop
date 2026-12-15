import {
  getEnv,
  jsonResponse,
  optionsResponse,
  verifyUploadToken,
} from "../../../_lib/auth.js";
import {
  isCoverAssetName,
  isManualAssetName,
  normalizeCoverFit,
  safeDecodeHeader,
  validateCoverBuffer,
  validateManualBuffer,
} from "../../../_lib/media.js";
import { guardNotPaused } from "../../../_lib/service_state.js";
import { deleteBinaryAsset, getStagingContainer, uploadBinaryAsset } from "../../../_lib/storage.js";
import { loadSubmissionRecord, saveSubmissionRecord } from "../../../_lib/workshop_ops.js";

export function onRequestOptions() {
  return optionsResponse();
}

export async function onRequestPost(context) {
  try {
    const pausedResp = await guardNotPaused(context);
    if (pausedResp) return pausedResp;
    const ghToken = getEnv(context, "GITHUB_TOKEN", "");
    const repo = getEnv(context, "GITHUB_REPO", "Mudskipper99/gensokyo-workshop");
    if (!ghToken) {
      return jsonResponse({ ok: false, error: "服务端未配置 GITHUB_TOKEN" }, 500);
    }

    const reqUrl = new URL(context.request.url);
    const uploadToken = reqUrl.searchParams.get("token") || "";
    const kind = String(reqUrl.searchParams.get("kind") || "").trim().toLowerCase();
    const rawFilename =
      reqUrl.searchParams.get("filename") || safeDecodeHeader(context.request.headers.get("X-Filename"));
    const fitRaw = reqUrl.searchParams.get("fit") || context.request.headers.get("X-Cover-Fit") || "cover";

    const verified = verifyUploadToken(context, uploadToken);
    if (!verified.ok) {
      return jsonResponse({ ok: false, error: verified.error }, 401);
    }
    const tok = verified.payload;

    if (kind !== "cover" && kind !== "manual") {
      return jsonResponse({ ok: false, error: "kind 参数必须为 cover 或 manual" }, 400);
    }

    let rawBuf;
    try {
      const ab = await context.request.arrayBuffer();
      rawBuf = new Uint8Array(ab);
    } catch (err) {
      return jsonResponse({ ok: false, error: `读取附件数据失败: ${err.message}` }, 400);
    }

    const check =
      kind === "cover"
        ? validateCoverBuffer(rawBuf, rawFilename || "cover.webp")
        : validateManualBuffer(rawBuf, rawFilename || "manual.pdf");
    if (!check.ok) {
      return jsonResponse({ ok: false, error: check.error }, 400);
    }

    const release = await getStagingContainer(repo, ghToken, tok.release_id);
    const assets = Array.isArray(release.assets) ? release.assets : [];

    // 清理同一草稿中之前的同类型附件
    const oldAssets = assets.filter((a) =>
      kind === "cover" ? isCoverAssetName(a.name) : isManualAssetName(a.name)
    );
    await Promise.all(oldAssets.map((a) => deleteBinaryAsset(repo, ghToken, a.id).catch(() => false)));

    const uploaded = await uploadBinaryAsset(
      repo,
      ghToken,
      release.upload_url,
      check.assetName,
      check.bytes,
      check.mime,
      45000
    );

    const subObj =
      (await loadSubmissionRecord(context, {
        submissionId: tok.sub_id,
        releaseId: tok.release_id,
        repo,
        token: ghToken,
        release,
        timeoutMs: 12000,
      }).catch(() => null)) || {
        submission_id: tok.sub_id,
        mod_id: tok.mod_id,
        filename: tok.filename,
        size: tok.expected_size,
        sha256: tok.expected_sha256,
        release_id: tok.release_id,
        tag_name: release.tag_name || "",
      };

    if (kind === "cover") {
      subObj.pending_cover_asset = uploaded.name || check.assetName;
      subObj.cover_fit = normalizeCoverFit(fitRaw);
      subObj.cover_fit_provided = true;
      subObj.clear_cover = false;
    } else {
      subObj.pending_manual_asset = uploaded.name || check.assetName;
      subObj.pending_manual_type = check.manualType;
      subObj.pending_manual_filename = check.cleanName;
      subObj.pending_manual_size = check.size;
      subObj.clear_manual = false;
    }

    await saveSubmissionRecord(context, subObj);

    return jsonResponse({
      ok: true,
      kind,
      asset_name: uploaded.name || check.assetName,
      size: check.size,
      manual_type: check.manualType || "",
      filename: check.cleanName,
    });
  } catch (err) {
    const status = err && err.status >= 400 && err.status < 600 ? err.status : 500;
    return jsonResponse({ ok: false, error: (err && err.message) || String(err) }, status);
  }
}
