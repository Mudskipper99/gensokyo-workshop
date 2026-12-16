import {
  getEnv,
  jsonResponse,
  optionsResponse,
  sha256HexAsync,
  shouldAutoApprove,
  verifyUploadToken,
} from "../../../_lib/auth.js";
import { concatBytes } from "../../../_lib/bytes.js";
import { deleteSubmissionByReleaseOrId } from "../../../_lib/db.js";
import { auditPckBuffer } from "../../../_lib/pck_audit.js";
import { guardNotPaused } from "../../../_lib/service_state.js";
import {
  deleteBinaryAsset,
  deleteStagingContainer,
  downloadBinaryAsset,
  getStagingContainer,
  uploadBinaryAsset,
} from "../../../_lib/storage.js";
import {
  loadSubmissionRecord,
  makeSafeMobileAssetName,
  makeSafeReleaseAssetName,
  mergeAuditSeverity,
  publishSubmissionRelease,
  saveSubmissionRecord,
} from "../../../_lib/workshop_ops.js";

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

    const cleanupAbandoned = async () => {
      await Promise.all([
        deleteStagingContainer(repo, ghToken, tok.release_id),
        deleteSubmissionByReleaseOrId(context, { submissionId: tok.sub_id, releaseId: tok.release_id }).catch(() => {}),
      ]);
    };

    const release = await getStagingContainer(repo, ghToken, tok.release_id);
    const assets = Array.isArray(release.assets) ? release.assets : [];
    const tempAssetIds = [];
    const isExternalPc = tok.mode === "external";

    const pcPartAssets = [];
    if (!isExternalPc) {
      const totalParts = Number(tok.total_parts || 1);
      for (let i = 0; i < totalParts; i++) {
        const partName = `__part_${i}.bin`;
        const asset = assets.find((a) => a.name === partName);
        if (!asset) {
          return jsonResponse({ ok: false, error: `缺少上传分片 ${partName}` }, 400);
        }
        tempAssetIds.push(asset.id);
        pcPartAssets.push(asset);
      }
    }

    const mobilePartAssets = [];
    if (tok.has_mobile) {
      const mTotal = Number(tok.mobile_total_parts || 1);
      for (let i = 0; i < mTotal; i++) {
        const partName = `__mpart_${i}.bin`;
        const asset = assets.find((a) => a.name === partName);
        if (!asset) {
          return jsonResponse({ ok: false, error: `缺少手机版上传分片 ${partName}` }, 400);
        }
        tempAssetIds.push(asset.id);
        mobilePartAssets.push(asset);
      }
    }

    const [pcPartBufs, mobilePartBufs, fetchedSubObj] = await Promise.all([
      Promise.all(pcPartAssets.map((asset) => downloadBinaryAsset(repo, ghToken, asset.id, 25000))),
      Promise.all(mobilePartAssets.map((asset) => downloadBinaryAsset(repo, ghToken, asset.id, 25000))),
      loadSubmissionRecord(context, {
        submissionId: tok.sub_id,
        releaseId: tok.release_id,
        repo,
        token: ghToken,
        release,
        timeoutMs: 12000,
      }).catch(() => null),
    ]);

    const subObj = fetchedSubObj || {
      submission_id: tok.sub_id,
      mod_id: tok.mod_id,
      mode: tok.mode || "direct",
      filename: tok.filename,
      size: tok.expected_size,
      sha256: tok.expected_sha256,
      release_id: tok.release_id,
      tag_name: release.tag_name || "",
    };

    const uploadedFinalAssets = [];
    let pcServerAudit = subObj.server_audit || null;

    if (!isExternalPc) {
      const fullBuf = concatBytes(pcPartBufs);
      if (fullBuf.byteLength !== Number(tok.expected_size)) {
        await cleanupAbandoned();
        return jsonResponse({ ok: false, error: "合并后文件大小与声明不一致，草稿已丢弃" }, 400);
      }
      const actualSha = await sha256HexAsync(fullBuf);
      if (actualSha !== String(tok.expected_sha256 || "").toLowerCase()) {
        await cleanupAbandoned();
        return jsonResponse({ ok: false, error: "合并后 SHA-256 校验失败，请重新上传" }, 400);
      }

      pcServerAudit = auditPckBuffer(fullBuf, tok.filename);
      if (pcServerAudit.level === "blocked") {
        await cleanupAbandoned();
        return jsonResponse(
          {
            ok: false,
            blocked: true,
            error: `云端安检一票拒收：${pcServerAudit.blocked_reason || pcServerAudit.summary}`,
            server_audit: pcServerAudit,
          },
          400
        );
      }

      const safeAssetName = makeSafeReleaseAssetName(tok.mod_id, tok.filename);
      const pckAsset = await uploadBinaryAsset(
        repo,
        ghToken,
        release.upload_url,
        safeAssetName,
        fullBuf,
        "application/octet-stream"
      );
      uploadedFinalAssets.push(pckAsset);
      subObj.asset_name = pckAsset.name || safeAssetName;
      subObj.server_audit = pcServerAudit;
      subObj.pck_asset_id = pckAsset.id;
      subObj.has_pck_asset = true;
    }

    let mobileServerAudit = null;
    if (tok.has_mobile) {
      const mobileBuf = concatBytes(mobilePartBufs);
      if (mobileBuf.byteLength !== Number(tok.mobile_expected_size)) {
        await cleanupAbandoned();
        return jsonResponse({ ok: false, error: "手机优化版合并大小与声明不一致，草稿已丢弃" }, 400);
      }
      const mobileSha = await sha256HexAsync(mobileBuf);
      if (mobileSha !== String(tok.mobile_expected_sha256 || "").toLowerCase()) {
        await cleanupAbandoned();
        return jsonResponse({ ok: false, error: "手机优化版 SHA-256 校验失败，请重新上传" }, 400);
      }

      mobileServerAudit = auditPckBuffer(mobileBuf, tok.mobile_filename);
      if (mobileServerAudit.level === "blocked") {
        await cleanupAbandoned();
        return jsonResponse(
          {
            ok: false,
            blocked: true,
            error: `手机优化版云端安检一票拒收：${mobileServerAudit.blocked_reason || mobileServerAudit.summary}`,
            server_audit: mobileServerAudit,
          },
          400
        );
      }

      const safeMobileName = makeSafeMobileAssetName(tok.mod_id, tok.mobile_filename);
      const mobileAsset = await uploadBinaryAsset(
        repo,
        ghToken,
        release.upload_url,
        safeMobileName,
        mobileBuf,
        "application/octet-stream"
      );
      uploadedFinalAssets.push(mobileAsset);
      subObj.has_mobile = true;
      subObj.has_mobile_pck = true;
      subObj.mobile_asset_name = mobileAsset.name || safeMobileName;
      subObj.mobile_filename = tok.mobile_filename;
      subObj.mobile_size = tok.mobile_expected_size;
      subObj.mobile_sha256 = tok.mobile_expected_sha256;
      subObj.mobile_server_audit = mobileServerAudit;
      subObj.mobile_pck_asset_id = mobileAsset.id;
    }

    subObj.status = "pending_review";
    const effectiveLevel = mergeAuditSeverity(
      (pcServerAudit && pcServerAudit.level) || (isExternalPc ? "warn" : "safe"),
      mobileServerAudit ? mobileServerAudit.level : ""
    );

    if (shouldAutoApprove(context, effectiveLevel, tok.whitelisted)) {
      const noteTag = tok.whitelisted ? "whitelist-auto" : "auto-security-pass";
      const releaseForPublish = {
        ...release,
        assets: [...assets.filter((a) => !tempAssetIds.includes(a.id)), ...uploadedFinalAssets],
      };
      const [published] = await Promise.all([
        publishSubmissionRelease(context, repo, ghToken, releaseForPublish, subObj, noteTag),
        Promise.all(tempAssetIds.map((tid) => deleteBinaryAsset(repo, ghToken, tid).catch(() => false))),
      ]);
      return jsonResponse({
        ok: true,
        completed: true,
        status: "published",
        submission_id: tok.sub_id,
        mod_id: tok.mod_id,
        server_audit: pcServerAudit,
        mobile_server_audit: mobileServerAudit,
        published,
        message: tok.whitelisted
          ? "白名单口令验证通过！已免审直接上架幻想工坊！"
          : "已通过云端防偷 API Key 安检闸机并自动上架幻想工坊！",
      });
    }

    await Promise.all([
      saveSubmissionRecord(context, subObj),
      Promise.all(tempAssetIds.map((tid) => deleteBinaryAsset(repo, ghToken, tid).catch(() => false))),
    ]);

    return jsonResponse({
      ok: true,
      completed: true,
      status: "pending_review",
      submission_id: tok.sub_id,
      mod_id: tok.mod_id,
      server_audit: pcServerAudit,
      mobile_server_audit: mobileServerAudit,
      message: tok.has_mobile
        ? "双端包体合并与云端安检完成！已进入站长审核队列。"
        : "多分片合并与云端安检完成！已进入站长审核队列。",
    });
  } catch (err) {
    const status = err && err.status >= 400 && err.status < 600 ? err.status : 500;
    return jsonResponse({ ok: false, error: (err && err.message) || String(err) }, status);
  }
}
