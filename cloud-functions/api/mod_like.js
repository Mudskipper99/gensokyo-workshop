import { getEnv, jsonResponse, optionsResponse } from "../../_lib/auth.js";
import { checkBodySizeLimit, checkSlidingRateLimit, extractClientIp, hashClientIp } from "../../_lib/rate_limit.js";
import { guardNotPaused } from "../../_lib/service_state.js";
import { toggleModLike } from "../../_lib/stats.js";

export function onRequestOptions() {
  return optionsResponse();
}

export async function onRequestPost(context) {
  try {
    const pausedResp = await guardNotPaused(context);
    if (pausedResp) return pausedResp;
    const sizeCheck = checkBodySizeLimit(context.request, 4096);
    if (!sizeCheck.ok) {
      return jsonResponse({ ok: false, error: sizeCheck.error }, sizeCheck.status);
    }

    const fallbackIp = extractClientIp(context.request);
    const ipHash = hashClientIp(fallbackIp);
    const likeLim = checkSlidingRateLimit("like_ip", ipHash || "anon", [
      { windowMs: 60 * 1000, maxHits: 20, blockMs: 60 * 1000 },
      { windowMs: 10 * 60 * 1000, maxHits: 80, blockMs: 5 * 60 * 1000 },
    ]);
    if (!likeLim.ok) {
      const resp = jsonResponse(
        { ok: false, rate_limited: true, error: `点赞请求过于频繁，请 ${likeLim.retryAfterSec} 秒后再试` },
        429
      );
      resp.headers.set("Retry-After", String(likeLim.retryAfterSec));
      return resp;
    }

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
