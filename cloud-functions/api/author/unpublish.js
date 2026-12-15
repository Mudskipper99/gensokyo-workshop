import {
  jsonResponse,
  optionsResponse,
  verifyModCredential,
} from "../../../_lib/auth.js";
import { deleteModRecord, getModById } from "../../../_lib/db.js";
import { guardNotPaused } from "../../../_lib/service_state.js";

export function onRequestOptions() {
  return optionsResponse();
}

export async function onRequestPost(context) {
  try {
    const pausedResp = await guardNotPaused(context);
    if (pausedResp) return pausedResp;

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

    const existing = await getModById(context, modId);
    if (!existing) {
      return jsonResponse({ ok: false, error: `未找到已上架的 MOD ID: ${modId}` }, 404);
    }
    if (!verifyModCredential(existing, { updateKey, authorId, masterKey })) {
      return jsonResponse({ ok: false, error: "创作者更新码（或通用更新码）校验失败，无权下架他人 MOD" }, 403);
    }

    await deleteModRecord(context, modId);

    return jsonResponse({
      ok: true,
      mod_id: modId,
      title: existing.title || modId,
      message: "MOD 已从幻想工坊列表下架（历史 Release 仍保留云端备份）。",
    });
  } catch (err) {
    const status = err && err.status >= 400 && err.status < 600 ? err.status : 500;
    return jsonResponse({ ok: false, error: (err && err.message) || String(err) }, status);
  }
}
