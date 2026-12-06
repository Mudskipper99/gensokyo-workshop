import {
  getEnv,
  jsonResponse,
  optionsResponse,
  verifyModCredential,
} from "../../../_lib/auth.js";
import { putIndexJson } from "../../../_lib/github.js";
import { guardNotPaused } from "../../../_lib/service_state.js";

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

    let removedTitle = "";
    await putIndexJson(
      repo,
      token,
      (idx) => {
        const list = Array.isArray(idx.mods) ? idx.mods : [];
        const targetIdx = list.findIndex((m) => m.id === modId);
        if (targetIdx < 0) {
          const err = new Error(`未找到已上架的 MOD ID: ${modId}`);
          err.status = 404;
          throw err;
        }
        const existing = list[targetIdx];
        if (!verifyModCredential(existing, { updateKey, authorId, masterKey })) {
          const err = new Error("创作者更新码（或通用更新码）校验失败，无权下架他人 MOD");
          err.status = 403;
          throw err;
        }
        removedTitle = existing.title || modId;
        list.splice(targetIdx, 1);
        idx.mods = list;
        return idx;
      },
      `Author unpublish MOD ${modId}`
    );

    return jsonResponse({
      ok: true,
      mod_id: modId,
      title: removedTitle,
      message: "MOD 已从幻想工坊列表下架（历史 Release 仍保留云端备份）。",
    });
  } catch (err) {
    const status = err && err.status >= 400 && err.status < 600 ? err.status : 500;
    return jsonResponse({ ok: false, error: (err && err.message) || String(err) }, status);
  }
}
