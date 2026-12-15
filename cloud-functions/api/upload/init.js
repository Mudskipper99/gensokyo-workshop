import {
  deriveAuthorKeyHash,
  getEnv,
  isWhitelistedKey,
  jsonResponse,
  optionsResponse,
  randomTokenStr,
  sha256Hex,
  signUploadToken,
  validateAuthorCredentials,
  verifyModCredential,
} from "../../../_lib/auth.js";
import { getModById } from "../../../_lib/db.js";
import { guardNotPaused } from "../../../_lib/service_state.js";
import { createStagingContainer, deleteStagingContainer } from "../../../_lib/storage.js";
import {
  normalizeDependenciesWithDb,
  publishSubmissionRelease,
  saveSubmissionRecord,
} from "../../../_lib/workshop_ops.js";

const VALID_CATEGORIES = new Set(["gameplay", "story", "visual", "utility", "overhaul", "other"]);
const MAX_DIRECT_BYTES = 25 * 1024 * 1024;
const CHUNK_BYTES = 750000;

function sanitizeFilename(raw) {
  const base = String(raw || "").replace(/\\/g, "/").split("/").pop() || "mod.pck";
  const cleaned = base.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").trim();
  return cleaned || "mod.pck";
}

function makeModSlug(title, filename) {
  const raw = String(title || filename || "mod")
    .toLowerCase()
    .replace(/\.pck$/i, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24);
  const rand = randomTokenStr(4).toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 6) || "01";
  return `${raw || "mod"}-${rand}`;
}

export function onRequestOptions() {
  return optionsResponse();
}

export async function onRequestPost(context) {
  const pausedResp = await guardNotPaused(context);
  if (pausedResp) return pausedResp;
  const token = getEnv(context, "GITHUB_TOKEN", "");
  const repo = getEnv(context, "GITHUB_REPO", "Mudskipper99/gensokyo-workshop");
  let draftRelease = null;
  try {
    let body;
    try {
      body = await context.request.json();
    } catch {
      return jsonResponse({ ok: false, error: "请求体不是合法 JSON" }, 400);
    }

    const title = String(body.title || "").trim();
    const version = String(body.version || "").trim();
    const author = String(body.author || "").trim() || "匿名作者";
    const categoryRaw = String(body.category || "gameplay").trim().toLowerCase();
    const category = VALID_CATEGORIES.has(categoryRaw) ? categoryRaw : "other";
    let description = String(body.description || "").trim().slice(0, 4000);
    const changelog = String(body.changelog || "").trim().slice(0, 600);
    const mode = String(body.mode || "direct").trim().toLowerCase() === "external" ? "external" : "direct";
    const filename = sanitizeFilename(body.filename || `${title}.pck`);
    const size = Number(body.size || 0);
    const sha256 = String(body.sha256 || "").trim().toLowerCase();
    const externalUrl = String(body.external_url || "").trim();
    const reqModId = String(body.mod_id || "").trim();
    const providedUpdateKey = String(body.update_key || "").trim();
    const authorId = String(body.author_id || "").trim();
    const masterKey = String(body.master_key || "").trim();
    const whitelistKey = String(body.whitelist_key || "").trim();
    const clientAudit = body.client_audit && typeof body.client_audit === "object" ? body.client_audit : null;
    const hasDeps = Object.prototype.hasOwnProperty.call(body, "dependencies");
    const coverFitProvided = Object.prototype.hasOwnProperty.call(body, "cover_fit");
    const coverFit = String(body.cover_fit || "").trim().toLowerCase() === "contain" ? "contain" : "cover";
    const clearCover = Boolean(body.clear_cover);
    const clearManual = Boolean(body.clear_manual);
    const clearMobile = Boolean(body.clear_mobile);

    const mobileFileRaw = body.mobile_file && typeof body.mobile_file === "object" ? body.mobile_file : null;
    const hasMobile = Boolean(mobileFileRaw && mobileFileRaw.filename);
    let mobileFilename = "";
    let mobileSize = 0;
    let mobileSha256 = "";
    let mobileClientAudit = null;
    let mobileTotalParts = 0;

    if (hasDeps && !Array.isArray(body.dependencies)) {
      return jsonResponse({ ok: false, error: "dependencies 必须为数组" }, 400);
    }
    const rawDependencies = hasDeps ? body.dependencies : [];

    if (title.length < 2 || title.length > 60) {
      return jsonResponse({ ok: false, error: "MOD 标题长度需在 2~60 字之间" }, 400);
    }
    if (!version || version.length > 24) {
      return jsonResponse({ ok: false, error: "请填写有效版本号（不超过 24 字）" }, 400);
    }
    if (author.length > 32) {
      return jsonResponse({ ok: false, error: "作者署名不能超过 32 字" }, 400);
    }
    if (!filename.toLowerCase().endsWith(".pck")) {
      return jsonResponse({ ok: false, error: "文件名必须以 .pck 结尾" }, 400);
    }
    if (!/^[a-f0-9]{64}$/.test(sha256)) {
      return jsonResponse({ ok: false, error: "缺少合法的 64 位 SHA-256 文件摘要" }, 400);
    }
    if (!Number.isFinite(size) || size <= 32) {
      return jsonResponse({ ok: false, error: "文件体积无效" }, 400);
    }
    if (clientAudit && clientAudit.level === "blocked") {
      return jsonResponse(
        { ok: false, error: `本地安检已拒收：${clientAudit.blocked_reason || "包含违禁文件或加密"}` },
        400
      );
    }

    if (hasMobile) {
      mobileFilename = sanitizeFilename(mobileFileRaw.filename || "mobile.pck");
      mobileSize = Number(mobileFileRaw.size || 0);
      mobileSha256 = String(mobileFileRaw.sha256 || "").trim().toLowerCase();
      mobileClientAudit =
        mobileFileRaw.client_audit && typeof mobileFileRaw.client_audit === "object"
          ? mobileFileRaw.client_audit
          : null;
      if (!mobileFilename.toLowerCase().endsWith(".pck")) {
        return jsonResponse({ ok: false, error: "手机优化版文件名必须以 .pck 结尾" }, 400);
      }
      if (!/^[a-f0-9]{64}$/.test(mobileSha256)) {
        return jsonResponse({ ok: false, error: "手机优化版缺少合法的 64 位 SHA-256 摘要" }, 400);
      }
      if (!Number.isFinite(mobileSize) || mobileSize <= 32 || mobileSize > MAX_DIRECT_BYTES) {
        return jsonResponse({ ok: false, error: "手机优化版直传体积需在 32 B ~ 25 MB 之间" }, 400);
      }
      if (mobileClientAudit && mobileClientAudit.level === "blocked") {
        return jsonResponse(
          { ok: false, error: `手机优化版安检拒收：${mobileClientAudit.blocked_reason || "包含违禁文件或加密"}` },
          400
        );
      }
      mobileTotalParts = Math.max(1, Math.ceil(mobileSize / CHUNK_BYTES));
      if (mobileTotalParts > 40) {
        return jsonResponse({ ok: false, error: "手机优化版分片数量超限（最多 40 片）" }, 400);
      }
    }

    let totalParts = 1;
    if (mode === "direct") {
      if (size > MAX_DIRECT_BYTES) {
        return jsonResponse(
          { ok: false, error: "直传上限为 25 MB，超大立绘/音频包请选择「外链投稿」模式" },
          400
        );
      }
      totalParts = Math.max(1, Math.ceil(size / CHUNK_BYTES));
      if (totalParts > 40) {
        return jsonResponse({ ok: false, error: "分片数量超限（最多 40 片）" }, 400);
      }
    } else {
      if (!/^https:\/\/[^\s]+$/i.test(externalUrl)) {
        return jsonResponse({ ok: false, error: "外链模式必须填写 https:// 开头的真实直链" }, 400);
      }
    }

    const needsBinaryStorage = mode === "direct" || hasMobile;
    if (needsBinaryStorage && !token) {
      return jsonResponse({ ok: false, error: "服务端未配置 GITHUB_TOKEN 环境变量" }, 500);
    }

    let modId = reqModId;
    let updateKeyToReturn = "";
    let updateKeyHash = "";
    let keyScheme = "legacy";
    let boundAuthorId = "";

    if (modId) {
      const existing = await getModById(context, modId);
      if (!existing) {
        return jsonResponse({ ok: false, error: `未找到要更新的 MOD ID: ${modId}` }, 404);
      }
      if (!verifyModCredential(existing, { updateKey: providedUpdateKey, authorId, masterKey })) {
        return jsonResponse({ ok: false, error: "创作者更新码（或通用更新码）校验失败，无法覆盖更新他人 MOD" }, 403);
      }
      if (!description && existing.description) {
        description = String(existing.description).trim().slice(0, 4000);
      }
      updateKeyHash = existing.update_key_hash;
      keyScheme = existing.key_scheme || "legacy";
      boundAuthorId = existing.author_id || "";
    } else {
      modId = makeModSlug(title, filename);
      if (authorId || masterKey) {
        const cred = validateAuthorCredentials(authorId, masterKey);
        if (!cred.ok) {
          return jsonResponse({ ok: false, error: cred.error }, 400);
        }
        updateKeyHash = deriveAuthorKeyHash(cred.authorId, cred.masterKey);
        keyScheme = "author_v2";
        boundAuthorId = cred.authorId;
        updateKeyToReturn = "";
      } else {
        updateKeyToReturn = randomTokenStr(18);
        updateKeyHash = sha256Hex(updateKeyToReturn);
        keyScheme = "legacy";
        boundAuthorId = "";
      }
    }

    const dependencies = hasDeps ? await normalizeDependenciesWithDb(context, rawDependencies, modId) : [];

    const whitelisted = isWhitelistedKey(context, whitelistKey);
    if (whitelistKey && !whitelisted) {
      return jsonResponse(
        { ok: false, error: "白名单口令不正确，请核对后再试（或留空走普通审核通道）" },
        403
      );
    }
    const subId = `sub_${Date.now().toString(36)}_${randomTokenStr(4).toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 6)}`;
    const createdAt = new Date().toISOString();

    if (mode === "external" && whitelisted && !hasMobile) {
      const extSubmissionObj = {
        submission_id: subId,
        mod_id: modId,
        is_update: Boolean(reqModId),
        title,
        version,
        author,
        category,
        description,
        changelog,
        mode,
        filename,
        size,
        sha256,
        external_url: externalUrl,
        total_parts: 0,
        has_mobile: false,
        whitelisted: true,
        update_key_hash: updateKeyHash,
        key_scheme: keyScheme,
        author_id: boundAuthorId,
        dependencies,
        dependencies_provided: hasDeps,
        cover_fit: coverFit,
        cover_fit_provided: coverFitProvided,
        clear_cover: clearCover,
        clear_manual: clearManual,
        clear_mobile: clearMobile,
        client_audit: clientAudit,
        server_audit: clientAudit || {
          level: "warn",
          badge: "🟡 外链包·白名单直通",
          zero_network: false,
          summary: "白名单直通外链投稿，已免审直接上架。",
          findings: [],
        },
        status: "published",
        created_at: createdAt,
        release_id: 0,
      };
      const published = await publishSubmissionRelease(context, repo, token, null, extSubmissionObj, "whitelist-auto");
      return jsonResponse({
        ok: true,
        completed: true,
        mode: "external",
        status: "published",
        submission_id: subId,
        mod_id: modId,
        update_key: updateKeyToReturn,
        key_scheme: keyScheme,
        author_id: boundAuthorId,
        published,
        message: "白名单口令验证通过！外链 MOD 已免审直接上架幻想工坊！",
      });
    }

    // 纯外链（无手机版）待审直接写进 Supabase 审核队列表，无需在 GitHub 创建垃圾 Draft Release
    if (mode === "external" && !hasMobile) {
      const extPendingObj = {
        submission_id: subId,
        mod_id: modId,
        is_update: Boolean(reqModId),
        title,
        version,
        author,
        category,
        description,
        changelog,
        mode,
        filename,
        size,
        sha256,
        external_url: externalUrl,
        total_parts: 0,
        has_mobile: false,
        whitelisted,
        update_key_hash: updateKeyHash,
        key_scheme: keyScheme,
        author_id: boundAuthorId,
        dependencies,
        dependencies_provided: hasDeps,
        cover_fit: coverFit,
        cover_fit_provided: coverFitProvided,
        clear_cover: clearCover,
        clear_manual: clearManual,
        clear_mobile: clearMobile,
        client_audit: clientAudit,
        server_audit: clientAudit || {
          level: "warn",
          badge: "🟡 外链包·待审",
          zero_network: false,
          summary: "超大外链包（客户端提交，站长需复核外链域名与内容）。",
          findings: [],
        },
        status: "pending_review",
        created_at: createdAt,
        release_id: 0,
        tag_name: `pending-${subId}`,
      };
      await saveSubmissionRecord(context, extPendingObj);
      return jsonResponse({
        ok: true,
        mode: "external",
        status: "pending_review",
        submission_id: subId,
        mod_id: modId,
        release_id: subId,
        update_key: updateKeyToReturn,
        key_scheme: keyScheme,
        author_id: boundAuthorId,
        message: updateKeyToReturn
          ? "外链投稿已提交待审队列，请妥善保管您的创作者更新码！"
          : "外链投稿已提交待审队列，已绑定您的作者通用更新码！",
      });
    }

    draftRelease = await createStagingContainer(repo, token, {
      tagName: `pending-${subId}`,
      name: `[待审] ${title} ${version} (${modId})`,
      body: `submission_id=${subId}\nauthor=${author}\nmode=${mode}\nsha256=${sha256}${hasMobile ? `\nmobile=${mobileFilename}` : ""}`,
    });

    const submissionObj = {
      submission_id: subId,
      mod_id: modId,
      is_update: Boolean(reqModId),
      title,
      version,
      author,
      category,
      description,
      changelog,
      mode,
      filename,
      size,
      sha256,
      external_url: mode === "external" ? externalUrl : "",
      total_parts: mode === "direct" ? totalParts : 0,
      has_mobile: hasMobile,
      mobile_filename: mobileFilename,
      mobile_size: mobileSize,
      mobile_sha256: mobileSha256,
      mobile_total_parts: mobileTotalParts,
      mobile_client_audit: mobileClientAudit,
      whitelisted,
      update_key_hash: updateKeyHash,
      key_scheme: keyScheme,
      author_id: boundAuthorId,
      dependencies,
      dependencies_provided: hasDeps,
      cover_fit: coverFit,
      cover_fit_provided: coverFitProvided,
      clear_cover: clearCover,
      clear_manual: clearManual,
      clear_mobile: clearMobile,
      client_audit: clientAudit,
      server_audit:
        mode === "external"
          ? clientAudit || {
              level: "warn",
              badge: "🟡 外链包·待审",
              zero_network: false,
              summary: "超大外链包（客户端提交，站长需复核外链域名与内容）。",
              findings: [],
            }
          : null,
      status: "uploading",
      created_at: createdAt,
      release_id: draftRelease.id,
      tag_name: draftRelease.tag_name || `pending-${subId}`,
    };

    try {
      await saveSubmissionRecord(context, submissionObj);
    } catch (dbErr) {
      await deleteStagingContainer(repo, token, draftRelease.id, draftRelease.tag_name || "");
      throw dbErr;
    }

    const uploadToken = signUploadToken(context, {
      sub_id: subId,
      release_id: draftRelease.id,
      mod_id: modId,
      mode,
      filename,
      expected_sha256: sha256,
      expected_size: size,
      total_parts: mode === "direct" ? totalParts : 0,
      has_mobile: hasMobile,
      mobile_filename: mobileFilename,
      mobile_expected_sha256: mobileSha256,
      mobile_expected_size: mobileSize,
      mobile_total_parts: mobileTotalParts,
      whitelisted,
    });

    return jsonResponse({
      ok: true,
      mode,
      submission_id: subId,
      mod_id: modId,
      release_id: draftRelease.id,
      upload_token: uploadToken,
      total_parts: mode === "direct" ? totalParts : 0,
      has_mobile: hasMobile,
      mobile_total_parts: mobileTotalParts,
      chunk_bytes: CHUNK_BYTES,
      update_key: updateKeyToReturn,
      key_scheme: keyScheme,
      author_id: boundAuthorId,
    });
  } catch (err) {
    const status = err && err.status >= 400 && err.status < 600 ? err.status : 500;
    return jsonResponse({ ok: false, error: (err && err.message) || String(err) }, status);
  }
}
