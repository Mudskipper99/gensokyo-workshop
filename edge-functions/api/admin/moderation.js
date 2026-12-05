import { checkAdminSecret, getEnv, jsonResponse, optionsResponse } from "../../../_lib/auth.js";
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
    const repo = getEnv(context, "GITHUB_REPO", "Mudskipper99/gensokyo-workshop");
    const token = getEnv(context, "GITHUB_TOKEN", "");
    const rules = await loadDynamicModerationRules(repo, token, { forceRefresh: true });
    const envBlockWords = getExtraBlockWords(context);
    return jsonResponse({
      ok: true,
      rules,
      env_block_count: envBlockWords.length,
      builtin_stats: getBuiltinModerationStats(),
    });
  } catch (err) {
    return jsonResponse({ ok: false, error: (err && err.message) || String(err) }, 500);
  }
}

export async function onRequestPost(context) {
  const auth = checkAdminSecret(context);
  if (!auth.ok) {
    return jsonResponse({ ok: false, error: auth.error }, auth.status);
  }
  try {
    const repo = getEnv(context, "GITHUB_REPO", "Mudskipper99/gensokyo-workshop");
    const token = getEnv(context, "GITHUB_TOKEN", "");
    const body = await context.request.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return jsonResponse({ ok: false, error: "请求体必须是合法 JSON" }, 400);
    }

    const action = String(body.action || "save").trim().toLowerCase();
    const envBlockWords = getExtraBlockWords(context);

    if (action === "test") {
      const rules = body.rules && typeof body.rules === "object"
        ? normalizeModerationRules(body.rules)
        : await loadDynamicModerationRules(repo, token);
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
      if (!token) {
        return jsonResponse({ ok: false, error: "服务端未配置 GITHUB_TOKEN，暂无法持久化规则" }, 500);
      }
      const patch = body.rules && typeof body.rules === "object" ? body.rules : body;
      const saved = await saveDynamicModerationRules(repo, token, patch);
      return jsonResponse({
        ok: true,
        action: "save",
        rules: saved,
        env_block_count: envBlockWords.length,
        builtin_stats: getBuiltinModerationStats(),
        message: "动态屏蔽词规则已保存并全网生效（0 Git 提交，不消耗构建额度）",
      });
    }

    if (action === "ban_ip" || action === "unban_ip") {
      if (!token) {
        return jsonResponse({ ok: false, error: "服务端未配置 GITHUB_TOKEN，暂无法持久化封禁列表" }, 500);
      }
      const targetHash = String(body.ip_hash || "").trim().toLowerCase();
      if (!/^[a-f0-9]{8,64}$/.test(targetHash)) {
        return jsonResponse({ ok: false, error: "缺少合法的匿名 IP 哈希标识 (ip_hash)" }, 400);
      }
      const current = await loadDynamicModerationRules(repo, token, { forceRefresh: true });
      const prevList = Array.isArray(current.banned_ip_hashes) ? current.banned_ip_hashes : [];
      const nextList = action === "ban_ip"
        ? (prevList.includes(targetHash) ? prevList : [...prevList, targetHash])
        : prevList.filter((h) => h !== targetHash);
      const saved = await saveDynamicModerationRules(repo, token, { banned_ip_hashes: nextList });
      return jsonResponse({
        ok: true,
        action,
        rules: saved,
        env_block_count: envBlockWords.length,
        builtin_stats: getBuiltinModerationStats(),
        message: action === "ban_ip"
          ? `已拉黑匿名 IP 标识 ${targetHash}（0 Git 提交即时生效）`
          : `已解除拉黑 ${targetHash}`,
      });
    }

    return jsonResponse({ ok: false, error: `不支持的屏蔽词操作: ${action}` }, 400);
  } catch (err) {
    return jsonResponse({ ok: false, error: (err && err.message) || String(err) }, 500);
  }
}
