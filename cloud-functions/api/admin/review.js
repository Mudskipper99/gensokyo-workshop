import { checkAdminSecret, corsHeaders, getEnv, jsonResponse, optionsResponse } from "../../../_lib/auth.js";
import {
  deleteModRecord,
  getModById,
  patchModRecord,
  stripPrivateModFields,
  updateSubmissionStatus,
} from "../../../_lib/db.js";
import { extractScriptFromPck } from "../../../_lib/pck_audit.js";
import {
  cleanupContainersByTags,
  deleteStagingContainer,
  downloadBinaryAsset,
  downloadBinaryAssetStream,
  getStagingContainer,
} from "../../../_lib/storage.js";
import {
  findMobilePckAsset,
  findPckAsset,
  loadSubmissionRecord,
  normalizeDependenciesWithDb,
  publishSubmissionRelease,
} from "../../../_lib/workshop_ops.js";

const VALID_CATEGORIES = new Set(["gameplay", "story", "visual", "utility", "overhaul", "other"]);

function parseSubmissionLocator(body) {
  const rawRel = body && body.release_id !== undefined && body.release_id !== null ? String(body.release_id).trim() : "";
  const rawSub = body && body.submission_id ? String(body.submission_id).trim() : "";
  if (rawSub) {
    const num = /^\d+$/.test(rawRel) ? Number(rawRel) : 0;
    return { submissionId: rawSub, releaseId: num };
  }
  if (/^\d+$/.test(rawRel)) {
    return { submissionId: "", releaseId: Number(rawRel) };
  }
  return { submissionId: rawRel, releaseId: 0 };
}

export function onRequestOptions() {
  return optionsResponse();
}

export async function onRequestPost(context) {
  try {
    const auth = checkAdminSecret(context);
    if (!auth.ok) {
      return jsonResponse({ ok: false, error: auth.error }, auth.status);
    }

    const token = getEnv(context, "GITHUB_TOKEN", "");
    const repo = getEnv(context, "GITHUB_REPO", "Mudskipper99/gensokyo-workshop");

    let body;
    try {
      body = await context.request.json();
    } catch {
      return jsonResponse({ ok: false, error: "请求体不是合法 JSON" }, 400);
    }

    const action = String(body.action || "").trim().toLowerCase();

    if (action === "approve") {
      const loc = parseSubmissionLocator(body);
      const note = String(body.note || "").trim();
      if (!loc.submissionId && !loc.releaseId) {
        return jsonResponse({ ok: false, error: "缺少 release_id 或 submission_id" }, 400);
      }

      let subObj = await loadSubmissionRecord(context, {
        submissionId: loc.submissionId,
        releaseId: loc.releaseId,
      });

      const resolvedRelId = Number((subObj && subObj.release_id) || loc.releaseId || 0);
      let release = null;
      if (resolvedRelId > 0) {
        if (!token) return jsonResponse({ ok: false, error: "服务端未配置 GITHUB_TOKEN" }, 500);
        release = await getStagingContainer(repo, token, resolvedRelId);
        if (!subObj) {
          subObj = await loadSubmissionRecord(context, {
            releaseId: resolvedRelId,
            repo,
            token,
            release,
          });
        }
      }

      if (!subObj) {
        return jsonResponse({ ok: false, error: "未找到待审投稿元数据" }, 404);
      }

      const published = await publishSubmissionRelease(context, repo, token, release, subObj, note);
      return jsonResponse({ ok: true, action: "approve", published: stripPrivateModFields(published) });
    }

    if (action === "reject") {
      const loc = parseSubmissionLocator(body);
      if (!loc.submissionId && !loc.releaseId) {
        return jsonResponse({ ok: false, error: "缺少 release_id 或 submission_id" }, 400);
      }

      const subObj = await loadSubmissionRecord(context, {
        submissionId: loc.submissionId,
        releaseId: loc.releaseId,
      });

      const resolvedRelId = Number((subObj && subObj.release_id) || loc.releaseId || 0);
      let tagName = String((subObj && subObj.tag_name) || "").trim();

      if (resolvedRelId > 0 && token) {
        if (!tagName) {
          try {
            const rel = await getStagingContainer(repo, token, resolvedRelId);
            tagName = (rel && rel.tag_name) || "";
          } catch {
            tagName = "";
          }
        }
        await deleteStagingContainer(repo, token, resolvedRelId, tagName);
      }

      await updateSubmissionStatus(context, {
        submissionId: (subObj && subObj.submission_id) || loc.submissionId,
        releaseId: resolvedRelId,
        status: "rejected",
      }).catch(() => {});

      return jsonResponse({
        ok: true,
        action: "reject",
        release_id: body.release_id || loc.submissionId,
      });
    }

    if (action === "takedown") {
      const modId = String(body.mod_id || "").trim();
      if (!modId) return jsonResponse({ ok: false, error: "缺少 mod_id" }, 400);

      const removed = await deleteModRecord(context, modId);
      if (!removed) {
        return jsonResponse({ ok: false, error: `未找到已上架 MOD: ${modId}` }, 404);
      }

      if (token) {
        await cleanupContainersByTags(repo, token, [removed.release_tag, removed.media_release_tag]);
      }

      return jsonResponse({ ok: true, action: "takedown", mod_id: modId, title: removed.title || modId });
    }

    if (action === "edit_meta") {
      const modId = String(body.mod_id || "").trim();
      if (!modId) return jsonResponse({ ok: false, error: "缺少 mod_id" }, 400);

      const hasTitle = Object.prototype.hasOwnProperty.call(body, "title");
      const hasAuthor = Object.prototype.hasOwnProperty.call(body, "author");
      const hasCategory = Object.prototype.hasOwnProperty.call(body, "category");
      const hasDesc = Object.prototype.hasOwnProperty.call(body, "description");
      const hasDeps = Object.prototype.hasOwnProperty.call(body, "dependencies");
      if (!hasTitle && !hasAuthor && !hasCategory && !hasDesc && !hasDeps) {
        return jsonResponse({ ok: false, error: "缺少需要修改的字段" }, 400);
      }
      if (hasDeps && !Array.isArray(body.dependencies)) {
        return jsonResponse({ ok: false, error: "dependencies 必须为数组" }, 400);
      }

      const patch = {};
      if (hasTitle) {
        const nextTitle = String(body.title || "").trim();
        if (nextTitle.length < 2 || nextTitle.length > 60) {
          return jsonResponse({ ok: false, error: "MOD 标题长度需在 2~60 字之间" }, 400);
        }
        patch.title = nextTitle;
      }
      if (hasAuthor && String(body.author || "").trim() !== "") {
        const nextAuthor = String(body.author || "").trim();
        if (nextAuthor.length > 32) {
          return jsonResponse({ ok: false, error: "作者署名不能超过 32 字" }, 400);
        }
        patch.author = nextAuthor;
      }
      if (hasCategory) {
        const catRaw = String(body.category || "").trim().toLowerCase();
        if (!VALID_CATEGORIES.has(catRaw)) {
          return jsonResponse({ ok: false, error: "MOD 分类不合法" }, 400);
        }
        patch.category = catRaw;
      }
      if (hasDesc && typeof body.description === "string") {
        patch.description = body.description.trim().slice(0, 4000);
      }

      const existing = await getModById(context, modId);
      if (!existing) {
        return jsonResponse({ ok: false, error: `未找到已上架 MOD: ${modId}` }, 404);
      }
      if (hasDeps) {
        patch.dependencies = await normalizeDependenciesWithDb(context, body.dependencies, modId);
      }
      patch.updated_at = new Date().toISOString();

      const updated = await patchModRecord(context, modId, patch);
      return jsonResponse({ ok: true, action: "edit_meta", mod: stripPrivateModFields(updated) });
    }

    if (action === "get_source") {
      const loc = parseSubmissionLocator(body);
      const filePath = String(body.file_path || "").trim();
      const variant = String(body.variant || "pc").trim().toLowerCase() === "mobile" ? "mobile" : "pc";
      if (!loc.submissionId && !loc.releaseId) {
        return jsonResponse({ ok: false, error: "缺少 release_id" }, 400);
      }
      if (!token) return jsonResponse({ ok: false, error: "服务端未配置 GITHUB_TOKEN" }, 500);

      let subObj = await loadSubmissionRecord(context, {
        submissionId: loc.submissionId,
        releaseId: loc.releaseId,
      });
      const resolvedRelId = Number((subObj && subObj.release_id) || loc.releaseId || 0);
      if (!resolvedRelId) {
        return jsonResponse({ ok: false, error: "该草稿不含 .pck 资产（可能为外链投稿）" }, 404);
      }

      const release = await getStagingContainer(repo, token, resolvedRelId);
      if (!subObj) {
        subObj = await loadSubmissionRecord(context, { releaseId: resolvedRelId, repo, token, release });
      }
      const pckAsset =
        variant === "mobile"
          ? findMobilePckAsset(release.assets, subObj || {})
          : findPckAsset(release.assets, subObj || {});
      if (!pckAsset) {
        return jsonResponse(
          {
            ok: false,
            error:
              variant === "mobile"
                ? "该草稿不含手机优化版 .pck 资产"
                : "该草稿不含 .pck 资产（可能为外链投稿）",
          },
          404
        );
      }
      const pckBuf = await downloadBinaryAsset(repo, token, pckAsset.id, 25000);
      const extracted = extractScriptFromPck(pckBuf, filePath);
      return jsonResponse(extracted, extracted.ok ? 200 : 400);
    }

    if (action === "download_pck") {
      const loc = parseSubmissionLocator(body);
      const variant = String(body.variant || "pc").trim().toLowerCase() === "mobile" ? "mobile" : "pc";
      if (!loc.submissionId && !loc.releaseId) {
        return jsonResponse({ ok: false, error: "缺少 release_id" }, 400);
      }
      if (!token) return jsonResponse({ ok: false, error: "服务端未配置 GITHUB_TOKEN" }, 500);

      let subObj = await loadSubmissionRecord(context, {
        submissionId: loc.submissionId,
        releaseId: loc.releaseId,
      });
      const resolvedRelId = Number((subObj && subObj.release_id) || loc.releaseId || 0);
      if (!resolvedRelId) {
        return jsonResponse({ ok: false, error: "该草稿不含 .pck 资产（可能为外链投稿）" }, 404);
      }

      const release = await getStagingContainer(repo, token, resolvedRelId);
      if (!subObj) {
        subObj = await loadSubmissionRecord(context, { releaseId: resolvedRelId, repo, token, release }).catch(
          () => null
        );
      }
      const pckAsset =
        variant === "mobile"
          ? findMobilePckAsset(release.assets, subObj || {})
          : findPckAsset(release.assets, subObj || {});
      if (!pckAsset) {
        return jsonResponse(
          {
            ok: false,
            error:
              variant === "mobile"
                ? "该草稿不含手机优化版 .pck 资产"
                : "该草稿不含 .pck 资产（可能为外链投稿）",
          },
          404
        );
      }
      const rawName =
        variant === "mobile"
          ? (subObj && subObj.mobile_filename) || pckAsset.name || "mobile.pck"
          : (subObj && subObj.filename) || pckAsset.name || "mod.pck";
      const downloadName = String(rawName).replace(/[\\/:*?"<>|\r\n]+/g, "_").trim() || "mod.pck";
      const encName = encodeURIComponent(downloadName);
      const streamRes = await downloadBinaryAssetStream(repo, token, pckAsset.id, 25000);
      return new Response(streamRes.response.body, {
        status: 200,
        headers: corsHeaders({
          "Content-Type": "application/octet-stream",
          "Content-Disposition": `attachment; filename="mod.pck"; filename*=UTF-8''${encName}`,
          "X-Download-Filename": encName,
          "Cache-Control": "no-store",
        }),
      });
    }

    return jsonResponse({ ok: false, error: `不支持的 action: ${action}` }, 400);
  } catch (err) {
    const status = err && err.status >= 400 && err.status < 600 ? err.status : 500;
    return jsonResponse({ ok: false, error: (err && err.message) || String(err) }, status);
  }
}
