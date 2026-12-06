import {
  getEnv,
  jsonResponse,
  optionsResponse,
  verifyModCredential,
} from "../../_lib/auth.js";
import { getIndexJson, putIndexJson } from "../../_lib/github.js";
import { guardNotPaused } from "../../_lib/service_state.js";
import { normalizeDependencies } from "../../_lib/workshop_ops.js";

const VALID_CATEGORIES = new Set(["gameplay", "story", "visual", "utility", "overhaul", "other"]);

export function onRequestOptions() {
  return optionsResponse();
}

export async function onRequestPost(context) {
  try {
    const pausedResp = await guardNotPaused(context);
    if (pausedResp) return pausedResp;
    const token = getEnv(context, "GITHUB_TOKEN", "");
    const repo = getEnv(context, "GITHUB_REPO", "Mudskipper99/gensokyo-workshop");
    if (!token) {
      return jsonResponse({ ok: false, error: "服务端未配置 GITHUB_TOKEN 环境变量" }, 500);
    }

    let body;
    try {
      body = await context.request.json();
    } catch {
      return jsonResponse({ ok: false, error: "请求体不是合法 JSON" }, 400);
    }

    const modId = String(body.mod_id || "").trim();
    const updateKey = String(body.update_key || "").trim();
    const authorId = String(body.author_id || "").trim();
    const masterKey = String(body.master_key || "").trim();
    if (!modId) {
      return jsonResponse({ ok: false, error: "缺少目标 MOD ID" }, 400);
    }
    if (!updateKey && !(authorId && masterKey)) {
      return jsonResponse({ ok: false, error: "请提供创作者更新码，或作者代号 + 通用更新码" }, 400);
    }

    const hasTitle = Object.prototype.hasOwnProperty.call(body, "title");
    const hasVersion = Object.prototype.hasOwnProperty.call(body, "version");
    const hasAuthor = Object.prototype.hasOwnProperty.call(body, "author");
    const hasCategory = Object.prototype.hasOwnProperty.call(body, "category");
    const hasDesc = Object.prototype.hasOwnProperty.call(body, "description");
    const hasDeps = Object.prototype.hasOwnProperty.call(body, "dependencies");
    if (!hasTitle && !hasVersion && !hasAuthor && !hasCategory && !hasDesc && !hasDeps) {
      return jsonResponse({ ok: false, error: "至少需修改标题、版本号、作者署名、分类、简介或前置依赖中的一项" }, 400);
    }
    if (hasDeps && !Array.isArray(body.dependencies)) {
      return jsonResponse({ ok: false, error: "前置依赖列表必须为数组" }, 400);
    }

    let nextTitle;
    if (hasTitle) {
      nextTitle = String(body.title || "").trim();
      if (nextTitle.length < 2 || nextTitle.length > 60) {
        return jsonResponse({ ok: false, error: "MOD 标题长度需在 2~60 字之间" }, 400);
      }
    }

    let nextVersion;
    if (hasVersion && String(body.version || "").trim() !== "") {
      nextVersion = String(body.version || "").trim();
      if (nextVersion.length > 24) {
        return jsonResponse({ ok: false, error: "版本号长度不能超过 24 字" }, 400);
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

    const { index } = await getIndexJson(repo, token);
    const existing = (index.mods || []).find((m) => m.id === modId);
    if (!existing) {
      return jsonResponse({ ok: false, error: `未找到已上架的 MOD ID: ${modId}` }, 404);
    }

    if (!verifyModCredential(existing, { updateKey, authorId, masterKey })) {
      return jsonResponse({ ok: false, error: "创作者更新码（或通用更新码）校验失败，无权编辑他人 MOD" }, 403);
    }

    let updatedEntry = null;
    await putIndexJson(
      repo,
      token,
      (idx) => {
        const list = Array.isArray(idx.mods) ? idx.mods : [];
        const target = list.find((m) => m.id === modId);
        if (!target) {
          const err = new Error(`未找到已上架的 MOD ID: ${modId}`);
          err.status = 404;
          throw err;
        }
        if (nextTitle !== undefined) target.title = nextTitle;
        if (nextVersion !== undefined) target.version = nextVersion;
        if (nextAuthor !== undefined) target.author = nextAuthor;
        if (nextCategory !== undefined) target.category = nextCategory;
        if (nextDesc !== undefined) target.description = nextDesc;
        if (hasDeps) target.dependencies = normalizeDependencies(body.dependencies, list, modId);
        target.updated_at = new Date().toISOString();
        updatedEntry = { ...target };
        return idx;
      },
      `Edit MOD metadata ${modId}`
    );

    if (!updatedEntry) {
      return jsonResponse({ ok: false, error: `未找到已上架的 MOD ID: ${modId}` }, 404);
    }
    delete updatedEntry.update_key_hash;

    return jsonResponse({
      ok: true,
      mod: updatedEntry,
      message: "MOD 信息已更新并立即生效！",
    });
  } catch (err) {
    const status = err && err.status >= 400 && err.status < 600 ? err.status : 500;
    return jsonResponse({ ok: false, error: (err && err.message) || String(err) }, status);
  }
}
