import { checkAdminSecret, jsonResponse, optionsResponse } from "../../../_lib/auth.js";
import {
  getBuiltinModerationStats,
  getExtraBlockWords,
  loadDynamicModerationRules,
  moderateCommentInput,
  normalizeModerationRules,
  saveDynamicModerationRules,
} from "../../../_lib/moderation.js";

export function onRequestOptions() {
  return optionsResponse();
}

export async function onRequestGet(context) {
  const auth = checkAdminSecret(context);
  if (!auth.ok) {
    return jsonResponse({ ok: false, error: auth.error }, auth.status);
  }
  try {
    const rules = await loadDynamicModerationRules(context, { forceRefresh: true });
    const envBlockWords = getExtraBlockWords(context);
    return jsonResponse({
      ok: true,
      rules,
      env_block_count: envBlockWords.length,
      builtin_stats: getBuiltinModerationStats(),
    });
  } catch (err) {
    const status = err && err.status >= 400 && err.status < 600 ? err.status : 500;
    return jsonResponse({ ok: false, error: (err && err.message) || String(err) }, status);
  }
}

export async function onRequestPost(context) {
  const auth = checkAdminSecret(context);
  if (!auth.ok) {
    return jsonResponse({ ok: false, error: auth.error }, auth.status);
  }
  try {
    const body = await context.request.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return jsonResponse({ ok: false, error: "请求体必须是合法 JSON" }, 400);
    }

    const action = String(body.action || "save").trim().toLowerCase();
    const envBlockWords = getExtraBlockWords(context);

    if (action === "test") {
      const rules =
        body.rules && typeof body.rules === "object"
          ? normalizeModerationRules(body.rules)
          : await loadDynamicModerationRules(context);
      const result = moderateCommentInput({
        nickname: body.nickname || "测试玩家",
        content: body.content || "",
        extraBlockWords: envBlockWords,
        rules,
        includeMatched: true,
      });
      return jsonResponse({ ok: true, action: "test", result });
    }

    if (action === "save") {
      const patch = body.rules && typeof body.rules === "object" ? body.rules : body;
      const saved = await saveDynamicModerationRules(context, patch);
      return jsonResponse({
        ok: true,
        action: "save",
        rules: saved,
        env_block_count: envBlockWords.length,
        builtin_stats: getBuiltinModerationStats(),
        message: "动态屏蔽词规则已保存至数据库并全网即时生效",
      });
    }

    if (action === "ban_ip" || action === "unban_ip") {
      const targetHash = String(body.ip_hash || "").trim().toLowerCase();
      if (!/^[a-f0-9]{8,64}$/.test(targetHash)) {
        return jsonResponse({ ok: false, error: "缺少合法的匿名 IP 哈希标识 (ip_hash)" }, 400);
      }
      const current = await loadDynamicModerationRules(context, { forceRefresh: true });
      const prevList = Array.isArray(current.banned_ip_hashes) ? current.banned_ip_hashes : [];
      const nextList =
        action === "ban_ip"
          ? prevList.includes(targetHash)
            ? prevList
            : [...prevList, targetHash]
          : prevList.filter((h) => h !== targetHash);
      const saved = await saveDynamicModerationRules(context, { banned_ip_hashes: nextList });
      return jsonResponse({
        ok: true,
        action,
        rules: saved,
        env_block_count: envBlockWords.length,
        builtin_stats: getBuiltinModerationStats(),
        message:
          action === "ban_ip"
            ? `已拉黑匿名 IP 标识 ${targetHash}（数据库即时生效）`
            : `已解除拉黑 ${targetHash}`,
      });
    }

    return jsonResponse({ ok: false, error: `不支持的屏蔽词操作: ${action}` }, 400);
  } catch (err) {
    const status = err && err.status >= 400 && err.status < 600 ? err.status : 500;
    return jsonResponse({ ok: false, error: (err && err.message) || String(err) }, status);
  }
}
