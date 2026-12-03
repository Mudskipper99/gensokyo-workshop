import {
  getEnv,
  jsonResponse,
  optionsResponse,
  sha256HexAsync,
  shouldAutoApprove,
  verifyUploadToken,
} from "../../../_lib/auth.js";
import { concatBytes } from "../../../_lib/bytes.js";
import {
  deleteRelease,
  deleteReleaseAsset,
  downloadReleaseAsset,
  getReleaseById,
  uploadReleaseAsset,
} from "../../../_lib/github.js";
import { auditPckBuffer } from "../../../_lib/pck_audit.js";
import {
  makeSafeReleaseAssetName,
  publishSubmissionRelease,
  readSubmissionFromRelease,
  saveSubmissionToRelease,
} from "../../../_lib/workshop_ops.js";

export function onRequestOptions() {
  return optionsResponse();
}

export async function onRequestPost(context) {
  try {
    const ghToken = getEnv(context, "GITHUB_TOKEN", "");
    const repo = getEnv(context, "GITHUB_REPO", "Mudskipper99/gensokyo-workshop");
    if (!ghToken) {
      return jsonResponse({ ok: false, error: "服务端未配置 GITHUB_TOKEN" }, 500);
    }

    let body;
    try {
      body = await context.request.json();
    } catch {
      return jsonResponse({ ok: false, error: "请求体不是合法 JSON" }, 400);
    }

    const verified = verifyUploadToken(context, body.token || "");
    if (!verified.ok) {
      return jsonResponse({ ok: false, error: verified.error }, 401);
    }
    const tok = verified.payload;

    const release = await getReleaseById(repo, ghToken, tok.release_id);
    const assets = Array.isArray(release.assets) ? release.assets : [];

    const totalParts = Number(tok.total_parts || 1);
    const partAssets = [];
    const tempAssetIds = [];

    for (let i = 0; i < totalParts; i++) {
      const partName = `__part_${i}.bin`;
      const asset = assets.find((a) => a.name === partName);
      if (!asset) {
        return jsonResponse({ ok: false, error: `缺少上传分片 ${partName}` }, 400);
      }
      tempAssetIds.push(asset.id);
      partAssets.push(asset);
    }

    const [partBufs, fetchedSubObj] = await Promise.all([
      Promise.all(partAssets.map((asset) => downloadReleaseAsset(repo, ghToken, asset.id, 25000))),
      readSubmissionFromRelease(repo, ghToken, release, 15000).catch(() => null),
    ]);

    const fullBuf = concatBytes(partBufs);
    if (fullBuf.byteLength !== Number(tok.expected_size)) {
      await deleteRelease(repo, ghToken, tok.release_id).catch(() => {});
      return jsonResponse({ ok: false, error: "合并后文件大小与声明不一致，草稿已丢弃" }, 400);
    }
    const actualSha = await sha256HexAsync(fullBuf);
    if (actualSha !== String(tok.expected_sha256 || "").toLowerCase()) {
      await deleteRelease(repo, ghToken, tok.release_id).catch(() => {});
      return jsonResponse({ ok: false, error: "合并后 SHA-256 校验失败，请重新上传" }, 400);
    }

    const serverAudit = auditPckBuffer(fullBuf, tok.filename);
    if (serverAudit.level === "blocked") {
      await deleteRelease(repo, ghToken, tok.release_id).catch(() => {});
      return jsonResponse(
        {
          ok: false,
          blocked: true,
          error: `云端安检一票拒收：${serverAudit.blocked_reason || serverAudit.summary}`,
          server_audit: serverAudit,
        },
        400
      );
    }

    const safeAssetName = makeSafeReleaseAssetName(tok.mod_id, tok.filename);
    const pckAsset = await uploadReleaseAsset(
      repo,
      ghToken,
      release.upload_url,
      safeAssetName,
      fullBuf,
      "application/octet-stream"
    );

    const subObj = fetchedSubObj || {
      submission_id: tok.sub_id,
      mod_id: tok.mod_id,
      filename: tok.filename,
      size: tok.expected_size,
      sha256: tok.expected_sha256,
    };
    subObj.asset_name = pckAsset.name || safeAssetName;
    subObj.server_audit = serverAudit;
    subObj.pck_asset_id = pckAsset.id;
    subObj.status = "pending_review";

    if (shouldAutoApprove(context, serverAudit.level, tok.whitelisted)) {
      const noteTag = tok.whitelisted ? "whitelist-auto" : "auto-security-pass";
      const releaseForPublish = {
        ...release,
        assets: [...assets.filter((a) => !tempAssetIds.includes(a.id)), pckAsset],
      };
      const [published] = await Promise.all([
        publishSubmissionRelease(repo, ghToken, releaseForPublish, subObj, noteTag),
        Promise.all(tempAssetIds.map((tid) => deleteReleaseAsset(repo, ghToken, tid).catch(() => false))),
      ]);
      return jsonResponse({
        ok: true,
        completed: true,
        status: "published",
        submission_id: tok.sub_id,
        mod_id: tok.mod_id,
        server_audit: serverAudit,
        published,
        message: tok.whitelisted
          ? "白名单口令验证通过！已免审直接上架幻想工坊！"
          : "已通过云端防偷 API Key 安检闸机并自动上架幻想工坊！",
      });
    }

    await Promise.all([
      saveSubmissionToRelease(repo, ghToken, release, subObj),
      Promise.all(tempAssetIds.map((tid) => deleteReleaseAsset(repo, ghToken, tid).catch(() => false))),
    ]);

    return jsonResponse({
      ok: true,
      completed: true,
      status: "pending_review",
      submission_id: tok.sub_id,
      mod_id: tok.mod_id,
      server_audit: serverAudit,
      message: "多分片合并与云端安检完成！已进入站长审核队列。",
    });
  } catch (err) {
    const status = err && err.status >= 400 && err.status < 600 ? err.status : 500;
    return jsonResponse({ ok: false, error: (err && err.message) || String(err) }, status);
  }
}
