import {
  deriveAuthorKeyHash,
  getEnv,
  jsonResponse,
  optionsResponse,
  timingSafeEqualStr,
  validateAuthorCredentials,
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

    const cred = validateAuthorCredentials(body.new_author_id, body.new_master_key);
    if (!cred.ok) {
      return jsonResponse({ ok: false, error: cred.error }, 400);
    }
    const newHash = deriveAuthorKeyHash(cred.authorId, cred.masterKey);
    const items = Array.isArray(body.items) ? body.items : null;
    const oldAuthorId = String(body.old_author_id || "").trim();
    const oldMasterKey = String(body.old_master_key || "").trim();

    if ((!items || !items.length) && !(oldAuthorId && oldMasterKey)) {
      return jsonResponse({ ok: false, error: "请提供要收编的旧版 MOD 列表或原通用更新码凭证" }, 400);
    }

    const rekeyedIds = [];
    const failed = [];
    const nowIso = new Date().toISOString();

    await putIndexJson(
      repo,
      token,
      (idx) => {
        const list = Array.isArray(idx.mods) ? idx.mods : [];
        rekeyedIds.length = 0;
        failed.length = 0;

        if (items && items.length > 0) {
          const byId = new Map(list.map((m) => [m.id, m]));
          for (const rawIt of items) {
            const modId = String((rawIt && rawIt.mod_id) || "").trim();
            const oldKey = String((rawIt && rawIt.old_update_key) || "").trim();
            if (!modId) continue;
            const target = byId.get(modId);
            if (!target) {
              failed.push({ mod_id: modId, error: "未在工坊列表中找到" });
              continue;
            }
            if (!verifyModCredential(target, { updateKey: oldKey })) {
              failed.push({ mod_id: modId, error: "原独立更新码校验失败" });
              continue;
            }
            target.update_key_hash = newHash;
            target.key_scheme = "author_v2";
            target.author_id = cred.authorId;
            target.updated_at = nowIso;
            rekeyedIds.push(modId);
          }
          if (!rekeyedIds.length) {
            const err = new Error("没有任何旧版 MOD 通过更新码校验，无法收编");
            err.status = 403;
            throw err;
          }
        } else {
          const oldHash = deriveAuthorKeyHash(oldAuthorId, oldMasterKey);
          for (const m of list) {
            if (m && m.update_key_hash && timingSafeEqualStr(m.update_key_hash, oldHash)) {
              m.update_key_hash = newHash;
              m.key_scheme = "author_v2";
              m.author_id = cred.authorId;
              m.updated_at = nowIso;
              rekeyedIds.push(m.id);
            }
          }
        }
        return idx;
      },
      `Author rekey ${cred.authorId}`
    );

    return jsonResponse({
      ok: true,
      author_id: cred.authorId,
      rekeyed_ids: rekeyedIds,
      count: rekeyedIds.length,
      failed,
      message: rekeyedIds.length
        ? `已将 ${rekeyedIds.length} 款 MOD 统一绑定至当前通用更新码！`
        : "云端暂无绑定在旧通用凭证下的 MOD，已为您启用新凭证。",
    });
  } catch (err) {
    const status = err && err.status >= 400 && err.status < 600 ? err.status : 500;
    return jsonResponse({ ok: false, error: (err && err.message) || String(err) }, status);
  }
}
