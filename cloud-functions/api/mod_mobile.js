import {
  getEnv,
  isWhitelistedKey,
  jsonResponse,
  optionsResponse,
  randomTokenStr,
  sha256HexAsync,
  signUploadToken,
  verifyModCredential,
  verifyUploadToken,
} from "../../_lib/auth.js";
import { bytesToAscii, concatBytes } from "../../_lib/bytes.js";
import { getModById, patchModRecord, stripPrivateModFields } from "../../_lib/db.js";
import { extractReleaseTagFromMod } from "../../_lib/media.js";
import { auditPckBuffer } from "../../_lib/pck_audit.js";
import { guardNotPaused } from "../../_lib/service_state.js";
import {
  createStagingContainer,
  deleteBinaryAsset,
  deleteStagingContainer,
  downloadBinaryAsset,
  getOrCreateMediaContainer,
  getPublishedContainerByTag,
  getStagingContainer,
  uploadBinaryAsset,
} from "../../_lib/storage.js";
import {
  buildMobilePackageRecord,
  isMobilePckAssetName,
  makeSafeMobileAssetName,
} from "../../_lib/workshop_ops.js";

const MAX_DIRECT_BYTES = 25 * 1024 * 1024;
const CHUNK_BYTES = 750000;
const MAX_PART_BYTES = 4.5 * 1024 * 1024;

function sanitizeFilename(raw) {
  const base = String(raw || "").replace(/\\/g, "/").split("/").pop() || "mobile.pck";
  const cleaned = base.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").trim();
  return cleaned || "mobile.pck";
}

function sanitizeTagPart(str) {
  return String(str || "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32) || "mod";
}

export function onRequestOptions() {
  return optionsResponse();
}

export async function onRequestPost(context) {
  try {
    const pausedResp = await guardNotPaused(context);
    if (pausedResp) return pausedResp;
    const token = getEnv(context, "GITHUB_TOKEN", "");
    const repo = getEnv(context, "GITHUB_REPO", "Mudskipper99/gensokyo-workshop");

    const reqUrl = new URL(context.request.url);
    const contentType = String(context.request.headers.get("content-type") || "").toLowerCase();
    const urlAction = String(reqUrl.searchParams.get("action") || "").trim().toLowerCase();

    // 分片二进制上传：?action=part&token=...&part=i
    if (urlAction === "part" || (!contentType.includes("application/json") && reqUrl.searchParams.get("token"))) {
      if (!token) {
        return jsonResponse({ ok: false, error: "服务端未配置 GITHUB_TOKEN 环境变量" }, 500);
      }
      const uploadToken = reqUrl.searchParams.get("token") || "";
      const partIdx = parseInt(reqUrl.searchParams.get("part") || "0", 10);
      const verified = verifyUploadToken(context, uploadToken);
      if (!verified.ok) {
        return jsonResponse({ ok: false, error: verified.error }, 401);
      }
      const tok = verified.payload;
      if (tok.purpose !== "mod_mobile") {
        return jsonResponse({ ok: false, error: "上传令牌用途不匹配" }, 401);
      }
      const totalParts = Number(tok.total_parts || 1);
      if (!Number.isInteger(partIdx) || partIdx < 0 || partIdx >= totalParts) {
        return jsonResponse({ ok: false, error: "分片序号非法" }, 400);
      }

      let chunkBuf;
      try {
        chunkBuf = new Uint8Array(await context.request.arrayBuffer());
      } catch (err) {
        return jsonResponse({ ok: false, error: `读取分片失败: ${err.message}` }, 400);
      }
      if (!chunkBuf.byteLength || chunkBuf.byteLength > MAX_PART_BYTES) {
        return jsonResponse({ ok: false, error: `分片大小异常 (${chunkBuf.byteLength} bytes)` }, 400);
      }
      if (partIdx === 0 && bytesToAscii(chunkBuf.subarray(0, 4)) !== "GDPC") {
        await deleteStagingContainer(repo, token, tok.release_id, tok.draft_tag || "");
        return jsonResponse({ ok: false, error: "手机优化版文件魔数不是 GDPC，已拒绝并清理草稿" }, 400);
      }

      const draftRel = await getStagingContainer(repo, token, tok.release_id);
      await uploadBinaryAsset(
        repo,
        token,
        draftRel.upload_url,
        `__mpart_${partIdx}.bin`,
        chunkBuf,
        "application/octet-stream"
      );
      return jsonResponse({
        ok: true,
        part: partIdx,
        total_parts: totalParts,
        received_bytes: chunkBuf.byteLength,
      });
    }

    let body;
    try {
      body = await context.request.json();
    } catch {
      return jsonResponse({ ok: false, error: "请求体不是合法 JSON" }, 400);
    }

    const action = String(body.action || urlAction || "").trim().toLowerCase();

    if (action === "clear") {
      const modId = String(body.mod_id || "").trim();
      const updateKey = String(body.update_key || "").trim();
      const authorId = String(body.author_id || "").trim();
      const masterKey = String(body.master_key || "").trim();
      if (!modId) return jsonResponse({ ok: false, error: "缺少目标 MOD ID" }, 400);
      if (!updateKey && !(authorId && masterKey)) {
        return jsonResponse({ ok: false, error: "请提供创作者更新码，或作者代号 + 通用更新码" }, 400);
      }

      const existing = await getModById(context, modId);
      if (!existing) return jsonResponse({ ok: false, error: `未找到已上架的 MOD ID: ${modId}` }, 404);
      if (!verifyModCredential(existing, { updateKey, authorId, masterKey })) {
        return jsonResponse({ ok: false, error: "创作者更新码校验失败，无权修改他人 MOD" }, 403);
      }

      const relTag = String(
        (existing.mobile_package && existing.mobile_package.release_tag) ||
          existing.release_tag ||
          existing.media_release_tag ||
          ""
      ).trim();
      if (relTag && token) {
        try {
          const rel = await getPublishedContainerByTag(repo, token, relTag);
          const oldMobileAssets = (Array.isArray(rel.assets) ? rel.assets : []).filter((a) =>
            isMobilePckAssetName(a.name)
          );
          await Promise.all(oldMobileAssets.map((a) => deleteBinaryAsset(repo, token, a.id).catch(() => false)));
        } catch {
          // best-effort cleanup
        }
      }

      const updatedMod = await patchModRecord(context, modId, {
        mobile_package: null,
        dual_platform: false,
        updated_at: new Date().toISOString(),
      });
      return jsonResponse({
        ok: true,
        action: "clear",
        mod: stripPrivateModFields(updatedMod),
        message: "已移除手机优化版 .pck",
      });
    }

    if (!token) {
      return jsonResponse({ ok: false, error: "服务端未配置 GITHUB_TOKEN 环境变量" }, 500);
    }

    if (action === "init") {
      const modId = String(body.mod_id || "").trim();
      const updateKey = String(body.update_key || "").trim();
      const authorId = String(body.author_id || "").trim();
      const masterKey = String(body.master_key || "").trim();
      const whitelistKey = String(body.whitelist_key || "").trim();
      const filename = sanitizeFilename(body.filename || "mobile.pck");
      const size = Number(body.size || 0);
      const sha256 = String(body.sha256 || "").trim().toLowerCase();
      const clientAudit = body.client_audit && typeof body.client_audit === "object" ? body.client_audit : null;

      if (!modId) return jsonResponse({ ok: false, error: "缺少目标 MOD ID" }, 400);
      if (!updateKey && !(authorId && masterKey)) {
        return jsonResponse({ ok: false, error: "请提供创作者更新码，或作者代号 + 通用更新码" }, 400);
      }
      if (!filename.toLowerCase().endsWith(".pck")) {
        return jsonResponse({ ok: false, error: "手机优化版文件名必须以 .pck 结尾" }, 400);
      }
      if (!/^[a-f0-9]{64}$/.test(sha256)) {
        return jsonResponse({ ok: false, error: "缺少合法的 64 位 SHA-256 摘要" }, 400);
      }
      if (!Number.isFinite(size) || size <= 32 || size > MAX_DIRECT_BYTES) {
        return jsonResponse({ ok: false, error: "手机优化版体积需在 32 B ~ 25 MB 之间" }, 400);
      }
      if (clientAudit && clientAudit.level === "blocked") {
        return jsonResponse(
          { ok: false, error: `本地安检拒收：${clientAudit.blocked_reason || "包含违禁文件或加密"}` },
          400
        );
      }

      const existing = await getModById(context, modId);
      if (!existing) return jsonResponse({ ok: false, error: `未找到已上架的 MOD ID: ${modId}` }, 404);
      if (!verifyModCredential(existing, { updateKey, authorId, masterKey })) {
        return jsonResponse({ ok: false, error: "创作者更新码校验失败，无权修改他人 MOD" }, 403);
      }

      const whitelisted = isWhitelistedKey(context, whitelistKey);
      const totalParts = Math.max(1, Math.ceil(size / CHUNK_BYTES));
      if (totalParts > 40) {
        return jsonResponse({ ok: false, error: "手机优化版分片数量超限（最多 40 片）" }, 400);
      }

      const subId = `msub_${Date.now().toString(36)}_${randomTokenStr(4).toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 6)}`;
      const draftRelease = await createStagingContainer(repo, token, {
        tagName: `mpending-${subId}`,
        name: `[手机版暂存] ${existing.title || modId}`,
        body: `mod_id=${modId}\nfilename=${filename}\nsha256=${sha256}`,
      });

      const uploadToken = signUploadToken(context, {
        purpose: "mod_mobile",
        sub_id: subId,
        release_id: draftRelease.id,
        draft_tag: draftRelease.tag_name,
        mod_id: modId,
        filename,
        expected_sha256: sha256,
        expected_size: size,
        total_parts: totalParts,
        whitelisted,
      });

      return jsonResponse({
        ok: true,
        action: "init",
        mod_id: modId,
        upload_token: uploadToken,
        total_parts: totalParts,
        chunk_bytes: CHUNK_BYTES,
      });
    }

    if (action === "complete") {
      const verified = verifyUploadToken(context, body.token || "");
      if (!verified.ok) {
        return jsonResponse({ ok: false, error: verified.error }, 401);
      }
      const tok = verified.payload;
      if (tok.purpose !== "mod_mobile") {
        return jsonResponse({ ok: false, error: "上传令牌用途不匹配" }, 401);
      }

      const cleanupDraft = async () => {
        await deleteStagingContainer(repo, token, tok.release_id, tok.draft_tag || "");
      };

      const draftRel = await getStagingContainer(repo, token, tok.release_id);
      const draftAssets = Array.isArray(draftRel.assets) ? draftRel.assets : [];
      const totalParts = Number(tok.total_parts || 1);
      const partAssets = [];
      for (let i = 0; i < totalParts; i++) {
        const pname = `__mpart_${i}.bin`;
        const a = draftAssets.find((x) => x.name === pname);
        if (!a) {
          return jsonResponse({ ok: false, error: `缺少手机版上传分片 ${pname}` }, 400);
        }
        partAssets.push(a);
      }

      const partBufs = await Promise.all(partAssets.map((a) => downloadBinaryAsset(repo, token, a.id, 25000)));
      const fullBuf = concatBytes(partBufs);
      if (fullBuf.byteLength !== Number(tok.expected_size)) {
        await cleanupDraft();
        return jsonResponse({ ok: false, error: "手机优化版合并大小与声明不一致，草稿已清理" }, 400);
      }
      const actualSha = await sha256HexAsync(fullBuf);
      if (actualSha !== String(tok.expected_sha256 || "").toLowerCase()) {
        await cleanupDraft();
        return jsonResponse({ ok: false, error: "手机优化版 SHA-256 校验失败，请重新上传" }, 400);
      }

      const mobileAudit = auditPckBuffer(fullBuf, tok.filename);
      if (mobileAudit.level === "blocked") {
        await cleanupDraft();
        return jsonResponse(
          {
            ok: false,
            blocked: true,
            error: `手机优化版云端安检一票拒收：${mobileAudit.blocked_reason || mobileAudit.summary}`,
            server_audit: mobileAudit,
          },
          400
        );
      }
      if (mobileAudit.level === "danger" && !tok.whitelisted) {
        await cleanupDraft();
        return jsonResponse(
          {
            ok: false,
            error: "该手机优化版触发高危静态安检（红标），无法在编辑弹窗直接上架，请通过「⬆️ 发新版」提交人工审核通道。",
            server_audit: mobileAudit,
          },
          403
        );
      }

      const existing = await getModById(context, tok.mod_id);
      if (!existing) {
        await cleanupDraft();
        return jsonResponse({ ok: false, error: `未找到已上架的 MOD ID: ${tok.mod_id}` }, 404);
      }

      const shortTs = Date.now().toString(36).slice(-4);
      const preferredTag = String(
        existing.release_tag || existing.media_release_tag || extractReleaseTagFromMod(existing) || ""
      ).trim();
      const { container: targetRelease, tag: resolvedTag, created: createdNewMediaTag } =
        await getOrCreateMediaContainer(repo, token, {
          preferredTag,
          fallbackTag: `media-${sanitizeTagPart(tok.mod_id)}-${shortTs}`,
          name: `[手机版/附件] ${existing.title || tok.mod_id}`,
          body: `MOD ${tok.mod_id} 手机优化版与媒体附件`,
        });

      const existingAssets = Array.isArray(targetRelease.assets) ? targetRelease.assets : [];
      const oldMobileAssets = existingAssets.filter((a) => isMobilePckAssetName(a.name));
      await Promise.all(oldMobileAssets.map((a) => deleteBinaryAsset(repo, token, a.id).catch(() => false)));

      const safeMobileName = makeSafeMobileAssetName(tok.mod_id, tok.filename);
      const uploadedMobile = await uploadBinaryAsset(
        repo,
        token,
        targetRelease.upload_url,
        safeMobileName,
        fullBuf,
        "application/octet-stream",
        45000
      );

      const mobilePkg = buildMobilePackageRecord(
        {
          mobile_filename: tok.filename,
          mobile_asset_name: uploadedMobile.name || safeMobileName,
          mobile_size: tok.expected_size,
          mobile_sha256: tok.expected_sha256,
          mobile_server_audit: mobileAudit,
        },
        uploadedMobile,
        resolvedTag
      );

      const patch = {
        mobile_package: mobilePkg,
        dual_platform: true,
        updated_at: new Date().toISOString(),
      };
      if (createdNewMediaTag && !existing.media_release_tag) {
        patch.media_release_tag = resolvedTag;
      }

      const updatedMod = await patchModRecord(context, tok.mod_id, patch);
      await cleanupDraft();

      return jsonResponse({
        ok: true,
        action: "complete",
        mod: stripPrivateModFields(updatedMod),
        mobile_package: mobilePkg,
        server_audit: mobileAudit,
        message: "手机优化版 .pck 已上传并立即生效，已自动亮起「📱 双端通用」标签！",
      });
    }

    return jsonResponse({ ok: false, error: `不支持的 action: ${action}` }, 400);
  } catch (err) {
    const status = err && err.status >= 400 && err.status < 600 ? err.status : 500;
    return jsonResponse({ ok: false, error: (err && err.message) || String(err) }, status);
  }
}
