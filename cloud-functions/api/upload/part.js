import {
  getEnv,
  jsonResponse,
  optionsResponse,
  sha256HexAsync,
  shouldAutoApprove,
  verifyUploadToken,
} from "../../../_lib/auth.js";
import { bytesToAscii } from "../../../_lib/bytes.js";
import { deleteSubmissionByReleaseOrId } from "../../../_lib/db.js";
import { auditPckBuffer } from "../../../_lib/pck_audit.js";
import { guardNotPaused } from "../../../_lib/service_state.js";
import { deleteStagingContainer, getStagingContainer, uploadBinaryAsset } from "../../../_lib/storage.js";
import {
  loadSubmissionRecord,
  makeSafeReleaseAssetName,
  publishSubmissionRelease,
  saveSubmissionRecord,
} from "../../../_lib/workshop_ops.js";

const MAX_PART_BYTES = 4.5 * 1024 * 1024;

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
    const partIdx = parseInt(reqUrl.searchParams.get("part") || "0", 10);
    const variant =
      String(reqUrl.searchParams.get("variant") || "pc").trim().toLowerCase() === "mobile"
        ? "mobile"
        : "pc";

    const verified = verifyUploadToken(context, uploadToken);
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

    if (variant === "mobile") {
      if (!tok.has_mobile) {
        return jsonResponse({ ok: false, error: "本次上传未声明手机优化版 .pck" }, 400);
      }
      const mTotal = Number(tok.mobile_total_parts || 1);
      if (!Number.isInteger(partIdx) || partIdx < 0 || partIdx >= mTotal) {
        return jsonResponse({ ok: false, error: "手机版分片序号非法" }, 400);
      }
    } else {
      if (tok.mode === "external") {
        return jsonResponse({ ok: false, error: "外链投稿模式不接收 PC 主包分片" }, 400);
      }
      if (!Number.isInteger(partIdx) || partIdx < 0 || partIdx >= Number(tok.total_parts || 1)) {
        return jsonResponse({ ok: false, error: "分片序号非法" }, 400);
      }
    }

    let chunkBuf;
    try {
      const ab = await context.request.arrayBuffer();
      chunkBuf = new Uint8Array(ab);
    } catch (err) {
      return jsonResponse({ ok: false, error: `读取上传分片失败: ${err.message}` }, 400);
    }

    if (!chunkBuf.byteLength || chunkBuf.byteLength > MAX_PART_BYTES) {
      return jsonResponse({ ok: false, error: `分片大小异常 (${chunkBuf.byteLength} bytes)` }, 400);
    }

    if (partIdx === 0 && bytesToAscii(chunkBuf.subarray(0, 4)) !== "GDPC") {
      await cleanupAbandoned();
      return jsonResponse(
        { ok: false, error: `${variant === "mobile" ? "手机版" : "主包"}文件魔数不是 GDPC，已拒绝并清理草稿` },
        400
      );
    }

    const release = await getStagingContainer(repo, ghToken, tok.release_id);

    if (variant === "mobile") {
      await uploadBinaryAsset(
        repo,
        ghToken,
        release.upload_url,
        `__mpart_${partIdx}.bin`,
        chunkBuf,
        "application/octet-stream"
      );
      return jsonResponse({
        ok: true,
        completed: false,
        variant: "mobile",
        part: partIdx,
        total_parts: Number(tok.mobile_total_parts || 1),
        received_bytes: chunkBuf.byteLength,
      });
    }

    // 单片快速路径：仅在未附带手机优化版时生效
    if (Number(tok.total_parts) === 1 && !tok.has_mobile) {
      if (chunkBuf.byteLength !== Number(tok.expected_size)) {
        await cleanupAbandoned();
        return jsonResponse({ ok: false, error: "上传字节数与声明不一致，草稿已丢弃" }, 400);
      }
      const actualSha = await sha256HexAsync(chunkBuf);
      if (actualSha !== String(tok.expected_sha256 || "").toLowerCase()) {
        await cleanupAbandoned();
        return jsonResponse({ ok: false, error: "SHA-256 校验失败，上传已损毁" }, 400);
      }

      const serverAudit = auditPckBuffer(chunkBuf, tok.filename);
      if (serverAudit.level === "blocked") {
        await cleanupAbandoned();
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
      const [pckAsset, fetchedSubObj] = await Promise.all([
        uploadBinaryAsset(
          repo,
          ghToken,
          release.upload_url,
          safeAssetName,
          chunkBuf,
          "application/octet-stream"
        ),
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
        filename: tok.filename,
        size: tok.expected_size,
        sha256: tok.expected_sha256,
        release_id: tok.release_id,
        tag_name: release.tag_name || "",
      };
      subObj.asset_name = pckAsset.name || safeAssetName;
      subObj.server_audit = serverAudit;
      subObj.pck_asset_id = pckAsset.id;
      subObj.status = "pending_review";
      subObj.has_pck_asset = true;

      if (shouldAutoApprove(context, serverAudit.level, tok.whitelisted)) {
        const noteTag = tok.whitelisted ? "whitelist-auto" : "auto-security-pass";
        const releaseForPublish = {
          ...release,
          assets: [...(Array.isArray(release.assets) ? release.assets : []), pckAsset],
        };
        const published = await publishSubmissionRelease(context, repo, ghToken, releaseForPublish, subObj, noteTag);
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

      await saveSubmissionRecord(context, subObj);

      return jsonResponse({
        ok: true,
        completed: true,
        status: "pending_review",
        submission_id: tok.sub_id,
        mod_id: tok.mod_id,
        server_audit: serverAudit,
        message: "上传并完成云端安检！已进入站长审核队列，请耐心等待放行。",
      });
    }

    // 多分片（或含双端包待 complete.js 统一合并）暂存至 Draft Release
    await uploadBinaryAsset(
      repo,
      ghToken,
      release.upload_url,
      `__part_${partIdx}.bin`,
      chunkBuf,
      "application/octet-stream"
    );

    return jsonResponse({
      ok: true,
      completed: false,
      variant: "pc",
      part: partIdx,
      total_parts: tok.total_parts,
      received_bytes: chunkBuf.byteLength,
    });
  } catch (err) {
    const status = err && err.status >= 400 && err.status < 600 ? err.status : 500;
    return jsonResponse({ ok: false, error: (err && err.message) || String(err) }, status);
  }
}
