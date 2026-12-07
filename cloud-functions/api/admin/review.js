import { checkAdminSecret, corsHeaders, getEnv, jsonResponse, optionsResponse } from "../../../_lib/auth.js";
import {
  deleteGitTag,
  deleteRelease,
  downloadReleaseAsset,
  downloadReleaseAssetStream,
  getReleaseById,
  listReleases,
  putIndexJson,
} from "../../../_lib/github.js";
import { extractScriptFromPck } from "../../../_lib/pck_audit.js";
import {
  findMobilePckAsset,
  findPckAsset,
  normalizeDependencies,
  publishSubmissionRelease,
  readSubmissionFromRelease,
} from "../../../_lib/workshop_ops.js";

const VALID_CATEGORIES = new Set(["gameplay", "story", "visual", "utility", "overhaul", "other"]);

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
    if (!token) {
      return jsonResponse({ ok: false, error: "服务端未配置 GITHUB_TOKEN" }, 500);
    }

    let body;
    try {
      body = await context.request.json();
    } catch {
      return jsonResponse({ ok: false, error: "请求体不是合法 JSON" }, 400);
    }

    const action = String(body.action || "").trim().toLowerCase();

    if (action === "approve") {
      const releaseId = body.release_id;
      const note = String(body.note || "").trim();
      if (!releaseId) return jsonResponse({ ok: false, error: "缺少 release_id" }, 400);

      const release = await getReleaseById(repo, token, releaseId);
      const subObj = await readSubmissionFromRelease(repo, token, release);
      if (!subObj) {
        return jsonResponse({ ok: false, error: "草稿内缺少 submission.json 元数据" }, 404);
      }

      const published = await publishSubmissionRelease(repo, token, release, subObj, note);
      const safeOut = { ...published };
      delete safeOut.update_key_hash;
      return jsonResponse({ ok: true, action: "approve", published: safeOut });
    }

    if (action === "reject") {
      const releaseId = body.release_id;
      if (!releaseId) return jsonResponse({ ok: false, error: "缺少 release_id" }, 400);
      let tagName = "";
      try {
        const rel = await getReleaseById(repo, token, releaseId);
        tagName = rel.tag_name || "";
      } catch {
        tagName = "";
      }
      await deleteRelease(repo, token, releaseId);
      if (tagName) {
        await deleteGitTag(repo, token, tagName).catch(() => {});
      }
      return jsonResponse({ ok: true, action: "reject", release_id: releaseId });
    }

    if (action === "takedown") {
      const modId = String(body.mod_id || "").trim();
      if (!modId) return jsonResponse({ ok: false, error: "缺少 mod_id" }, 400);
      let removed = null;
      let removedTag = "";
      let removedMediaTag = "";
      await putIndexJson(
        repo,
        token,
        (idx) => {
          const list = Array.isArray(idx.mods) ? idx.mods : [];
          const target = list.find((m) => m.id === modId);
          if (target) {
            removed = target.title || modId;
            removedTag = target.release_tag || "";
            removedMediaTag = target.media_release_tag || "";
          }
          idx.mods = list.filter((m) => m.id !== modId);
          return idx;
        },
        `Takedown MOD ${modId}`
      );
      if (!removed) {
        return jsonResponse({ ok: false, error: `未找到已上架 MOD: ${modId}` }, 404);
      }
      // 顺带清理对应的公开 Release 与 Git Tag，避免仓库堆积废弃附件
      const tagsToClean = Array.from(new Set([removedTag, removedMediaTag].filter(Boolean)));
      if (tagsToClean.length) {
        try {
          const allRel = await listReleases(repo, token, 50);
          for (const t of tagsToClean) {
            const rel = allRel.find((r) => r.tag_name === t);
            if (rel) await deleteRelease(repo, token, rel.id).catch(() => {});
            await deleteGitTag(repo, token, t).catch(() => {});
          }
        } catch {
          // ignore cleanup failure
        }
      }
      return jsonResponse({ ok: true, action: "takedown", mod_id: modId, title: removed });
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

      let nextTitle;
      if (hasTitle) {
        nextTitle = String(body.title || "").trim();
        if (nextTitle.length < 2 || nextTitle.length > 60) {
          return jsonResponse({ ok: false, error: "MOD 标题长度需在 2~60 字之间" }, 400);
        }
      }
      let nextAuthor;
      if (hasAuthor && String(body.author || "").trim() !== "") {
        nextAuthor = String(body.author || "").trim();
        if (nextAuthor.length > 32) {
          return jsonResponse({ ok: false, error: "作者署名不能超过 32 字" }, 400);
        }
      }
      let nextCategory;
      if (hasCategory) {
        const catRaw = String(body.category || "").trim().toLowerCase();
        if (!VALID_CATEGORIES.has(catRaw)) {
          return jsonResponse({ ok: false, error: "MOD 分类不合法" }, 400);
        }
        nextCategory = catRaw;
      }
      let nextDesc;
      if (hasDesc && typeof body.description === "string") {
        nextDesc = body.description.trim().slice(0, 4000);
      }

      let updated = null;
      await putIndexJson(
        repo,
        token,
        (idx) => {
          const list = Array.isArray(idx.mods) ? idx.mods : [];
          const target = list.find((m) => m.id === modId);
          if (!target) return idx;
          if (nextTitle !== undefined) target.title = nextTitle;
          if (nextAuthor !== undefined) target.author = nextAuthor;
          if (nextCategory !== undefined) target.category = nextCategory;
          if (nextDesc !== undefined) target.description = nextDesc;
          if (hasDeps) target.dependencies = normalizeDependencies(body.dependencies, list, modId);
          target.updated_at = new Date().toISOString();
          updated = { ...target };
          return idx;
        },
        `Admin edit MOD metadata ${modId}`
      );
      if (!updated) {
        return jsonResponse({ ok: false, error: `未找到已上架 MOD: ${modId}` }, 404);
      }
      delete updated.update_key_hash;
      return jsonResponse({ ok: true, action: "edit_meta", mod: updated });
    }

    if (action === "get_source") {
      const releaseId = body.release_id;
      const filePath = String(body.file_path || "").trim();
      const variant = String(body.variant || "pc").trim().toLowerCase() === "mobile" ? "mobile" : "pc";
      if (!releaseId) return jsonResponse({ ok: false, error: "缺少 release_id" }, 400);
      const release = await getReleaseById(repo, token, releaseId);
      const subObj = await readSubmissionFromRelease(repo, token, release);
      const pckAsset = variant === "mobile"
        ? findMobilePckAsset(release.assets, subObj || {})
        : findPckAsset(release.assets, subObj || {});
      if (!pckAsset) {
        return jsonResponse({ ok: false, error: variant === "mobile" ? "该草稿不含手机优化版 .pck 资产" : "该草稿不含 .pck 资产（可能为外链投稿）" }, 404);
      }
      const pckBuf = await downloadReleaseAsset(repo, token, pckAsset.id, 25000);
      const extracted = extractScriptFromPck(pckBuf, filePath);
      return jsonResponse(extracted, extracted.ok ? 200 : 400);
    }

    if (action === "download_pck") {
      const releaseId = body.release_id;
      const variant = String(body.variant || "pc").trim().toLowerCase() === "mobile" ? "mobile" : "pc";
      if (!releaseId) return jsonResponse({ ok: false, error: "缺少 release_id" }, 400);
      const release = await getReleaseById(repo, token, releaseId);
      let subObj = null;
      try {
        subObj = await readSubmissionFromRelease(repo, token, release);
      } catch {
        subObj = null;
      }
      const pckAsset = variant === "mobile"
        ? findMobilePckAsset(release.assets, subObj || {})
        : findPckAsset(release.assets, subObj || {});
      if (!pckAsset) {
        return jsonResponse({ ok: false, error: variant === "mobile" ? "该草稿不含手机优化版 .pck 资产" : "该草稿不含 .pck 资产（可能为外链投稿）" }, 404);
      }
      const rawName = variant === "mobile"
        ? ((subObj && subObj.mobile_filename) || pckAsset.name || "mobile.pck")
        : ((subObj && subObj.filename) || pckAsset.name || "mod.pck");
      const downloadName = String(rawName)
        .replace(/[\\/:*?"<>|\r\n]+/g, "_")
        .trim() || "mod.pck";
      const encName = encodeURIComponent(downloadName);
      const streamRes = await downloadReleaseAssetStream(repo, token, pckAsset.id, 25000);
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
