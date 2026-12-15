import {
  deriveAuthorKeyHash,
  jsonResponse,
  optionsResponse,
  validateAuthorCredentials,
  verifyModCredential,
} from "../../../_lib/auth.js";
import {
  dbUpdate,
  getModsByIds,
  getModsByUpdateKeyHash,
  invalidateModsCache,
  patchModRecord,
} from "../../../_lib/db.js";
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

    if (items && items.length > 0) {
      const requestedIds = items
        .map((it) => String((it && it.mod_id) || "").trim())
        .filter(Boolean);
      const foundMods = await getModsByIds(context, requestedIds);
      const byId = new Map(foundMods.map((m) => [m.id, m]));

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
        await patchModRecord(context, modId, {
          update_key_hash: newHash,
          key_scheme: "author_v2",
          author_id: cred.authorId,
          updated_at: nowIso,
        });
        rekeyedIds.push(modId);
      }

      if (!rekeyedIds.length) {
        return jsonResponse({ ok: false, error: "没有任何旧版 MOD 通过更新码校验，无法收编" }, 403);
      }
    } else {
      const oldHash = deriveAuthorKeyHash(oldAuthorId, oldMasterKey);
      const oldMods = await getModsByUpdateKeyHash(context, oldHash);
      if (oldMods.length > 0) {
        await dbUpdate(
          context,
          "mods",
          { update_key_hash: `eq.${oldHash}` },
          {
            update_key_hash: newHash,
            key_scheme: "author_v2",
            author_id: cred.authorId,
            updated_at: nowIso,
          },
          { returning: false }
        );
        invalidateModsCache();
        for (const m of oldMods) {
          rekeyedIds.push(m.id);
        }
      }
    }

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
