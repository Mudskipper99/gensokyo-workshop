import { getEnv, jsonResponse, optionsResponse } from "../../_lib/auth.js";
import { toggleModLike } from "../../_lib/stats.js";

export function onRequestOptions() {
  return optionsResponse();
}

export async function onRequestPost(context) {
  try {
    const body = await context.request.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return jsonResponse({ ok: false, error: "请求体必须是合法 JSON" }, 400);
    }

    const modId = String(body.mod_id || body.id || "").trim();
    if (!modId) {
      return jsonResponse({ ok: false, error: "缺少 mod_id 参数" }, 400);
    }
    const clientId = String(body.client_id || "").trim().slice(0, 128);
    const action = String(body.action || "toggle").trim().toLowerCase();
    if (!["toggle", "like", "unlike"].includes(action)) {
      return jsonResponse({ ok: false, error: "不支持的 action 参数" }, 400);
    }

    const hdrs = context.request.headers;
    const fallbackIp =
      String(hdrs.get("x-forwarded-for") || hdrs.get("eo-connecting-ip") || hdrs.get("cf-connecting-ip") || "")
        .split(",")[0]
        .trim();

    const repo = getEnv(context, "GITHUB_REPO", "Mudskipper99/gensokyo-workshop");
    const token = getEnv(context, "GITHUB_TOKEN", "");
    if (!token) {
      return jsonResponse({ ok: false, error: "服务端未配置 GITHUB_TOKEN，暂无法点赞" }, 500);
    }

    const res = await toggleModLike(repo, token, {
      modId,
      clientId,
      fallbackIp,
      action,
    });

    return jsonResponse({
      ok: true,
      ...res,
    });
  } catch (err) {
    const status = err && err.status >= 400 && err.status < 600 ? err.status : 500;
    return jsonResponse({ ok: false, error: (err && err.message) || String(err) }, status);
  }
}
