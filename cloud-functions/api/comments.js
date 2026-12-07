import {
  checkAdminSecret,
  deriveAuthorKeyHash,
  getEnv,
  getReadToken,
  jsonResponse,
  optionsResponse,
  timingSafeEqualStr,
  validateAuthorCredentials,
  verifyModCredential,
} from "../../_lib/auth.js";
import {
  createModComment,
  deleteModComment,
  getCommentsMeta,
  getModComments,
  pinModComment,
  toggleModCommentsEnabled,
} from "../../_lib/comments.js";
import { getPublicIndexJson } from "../../_lib/github.js";
import { getExtraBlockWords } from "../../_lib/moderation.js";
import {
  checkBodySizeLimit,
  checkSlidingRateLimit,
  extractClientIp,
  getIpPenaltyRemainingSec,
  hashClientIp,
  recordAbuseStrike,
} from "../../_lib/rate_limit.js";
import { guardNotPaused } from "../../_lib/service_state.js";

export function onRequestOptions() {
  return optionsResponse();
}

function getClientIp(request) {
  return extractClientIp(request);
}

function rateLimitResponse(message, retryAfterSec = 60, extra = {}) {
  const resp = jsonResponse(
    { ok: false, rate_limited: true, retry_after: retryAfterSec, ...extra, error: message },
    429
  );
  resp.headers.set("Retry-After", String(Math.max(1, Math.floor(Number(retryAfterSec) || 60))));
  return resp;
}

export async function onRequestGet(context) {
  try {
    const reqUrl = new URL(context.request.url);
    const modId = String(reqUrl.searchParams.get("mod_id") || reqUrl.searchParams.get("id") || "").trim();
    const clientId = String(reqUrl.searchParams.get("client_id") || "").trim().slice(0, 128);
    const nocache = reqUrl.searchParams.get("nocache") === "1";
    if (!modId) {
      return jsonResponse({ ok: false, error: "缺少 mod_id 参数" }, 400);
    }

    const repo = getEnv(context, "GITHUB_REPO", "Mudskipper99/gensokyo-workshop");
    const token = getReadToken(context);
    const fallbackIp = getClientIp(context.request);

    const res = await getModComments(repo, token, modId, {
      clientId,
      fallbackIp,
      forceRefresh: nocache,
    });
    const cacheHeader =
      !nocache && !clientId
        ? "public, max-age=15, s-maxage=30, stale-while-revalidate=60"
        : "no-store";
    return jsonResponse({ ok: true, ...res }, 200, { "Cache-Control": cacheHeader });
  } catch (err) {
    const status = err && err.status >= 400 && err.status < 600 ? err.status : 500;
    return jsonResponse({ ok: false, error: (err && err.message) || String(err) }, status);
  }
}

export async function onRequestPost(context) {
  let reqIpHash = "";
  let isPlayerWriteAction = false;
  try {
    if (!checkAdminSecret(context).ok) {
      const pausedResp = await guardNotPaused(context);
      if (pausedResp) return pausedResp;
    }
    const sizeCheck = checkBodySizeLimit(context.request, 8192);
    if (!sizeCheck.ok) {
      return jsonResponse({ ok: false, error: sizeCheck.error }, sizeCheck.status);
    }

    const repo = getEnv(context, "GITHUB_REPO", "Mudskipper99/gensokyo-workshop");
    const token = getEnv(context, "GITHUB_TOKEN", "");
    const readToken = getReadToken(context);
    if (!token) {
      return jsonResponse({ ok: false, error: "服务端未配置 GITHUB_TOKEN，暂无法操作评论区" }, 500);
    }

    const loadModOrIndex = async (targetModId) => {
      const { index } = await getPublicIndexJson(repo, readToken);
      let mods = Array.isArray(index && index.mods) ? index.mods : [];
      if (targetModId && !mods.find((m) => m.id === targetModId)) {
        const fresh = await getPublicIndexJson(repo, readToken, { forceRefresh: true });
        mods = Array.isArray(fresh && fresh.index && fresh.index.mods) ? fresh.index.mods : mods;
      }
      return mods;
    };

    const body = await context.request.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return jsonResponse({ ok: false, error: "请求体必须是合法 JSON" }, 400);
    }

    const action = String(body.action || "create").trim().toLowerCase();
    const modId = String(body.mod_id || body.id || "").trim();
    const clientId = String(body.client_id || "").trim().slice(0, 128);
    const fallbackIp = getClientIp(context.request);
    reqIpHash = hashClientIp(fallbackIp);
    const extraBlockWords = getExtraBlockWords(context);

    const updateKey = String(body.update_key || "").trim();
    const authorId = String(body.author_id || "").trim();
    const masterKey = String(body.master_key || "").trim();

    if (action === "create" || action === "delete_own") {
      isPlayerWriteAction = true;
      const penSec = getIpPenaltyRemainingSec(reqIpHash);
      if (penSec > 0) {
        return rateLimitResponse(`触发异常频繁/违规保护，请 ${penSec} 秒后再试`, penSec);
      }
      const ipWindows = [
        { windowMs: 60 * 1000, maxHits: 4, blockMs: 60 * 1000 },
        { windowMs: 10 * 60 * 1000, maxHits: 15, blockMs: 5 * 60 * 1000 },
      ];
      const ipLim = checkSlidingRateLimit("cmt_ip", reqIpHash || "anon", ipWindows);
      if (!ipLim.ok) {
        recordAbuseStrike(reqIpHash);
        return rateLimitResponse(`操作过于频繁，请 ${ipLim.retryAfterSec} 秒后再试`, ipLim.retryAfterSec);
      }
      if (clientId) {
        const cidLim = checkSlidingRateLimit("cmt_cid", clientId, ipWindows);
        if (!cidLim.ok) {
          recordAbuseStrike(reqIpHash);
          return rateLimitResponse(`账号操作过于频繁，请 ${cidLim.retryAfterSec} 秒后再试`, cidLim.retryAfterSec);
        }
      }
    }

    if (action === "create") {
      if (!modId) return jsonResponse({ ok: false, error: "缺少 mod_id 参数" }, 400);
      const mods = await loadModOrIndex(modId);
      const existing = mods.find((m) => m.id === modId);
      if (!existing) {
        return jsonResponse({ ok: false, error: `未找到已上架的 MOD: ${modId}` }, 404);
      }
      const res = await createModComment(repo, token, {
        modId,
        nickname: body.nickname || "",
        content: body.content || "",
        clientId,
        fallbackIp,
        isAuthor: false,
        replyTo: body.reply_to || "",
        extraBlockWords,
      });
      return jsonResponse({ ok: true, action: "create", ...res, message: "评论已发表！" });
    }

    if (action === "delete_own") {
      if (!modId) return jsonResponse({ ok: false, error: "缺少 mod_id 参数" }, 400);
      const res = await deleteModComment(repo, token, {
        modId,
        commentId: body.comment_id || "",
        clientId,
        fallbackIp,
        privileged: false,
      });
      return jsonResponse({ ok: true, action: "delete_own", ...res, message: "已删除你的评论" });
    }

    if (action === "author_list") {
      const mods = await loadModOrIndex(modId);

      if (modId) {
        const targetMod = mods.find((m) => m.id === modId);
        if (!targetMod) {
          return jsonResponse({ ok: false, error: `未找到已上架的 MOD: ${modId}` }, 404);
        }
        const adminOk = checkAdminSecret(context).ok;
        if (!adminOk && !verifyModCredential(targetMod, { updateKey, authorId, masterKey })) {
          return jsonResponse({ ok: false, error: "创作者更新码校验失败，无权维护该 MOD 评论区" }, 403);
        }
        const res = await getModComments(repo, token, modId, {
          forceRefresh: true,
          includeIpHash: adminOk,
        });
        return jsonResponse({
          ok: true,
          action: "author_list",
          title: targetMod.title,
          author: targetMod.author,
          ...res,
        });
      }

      const cred = validateAuthorCredentials(authorId, masterKey);
      if (!cred.ok) {
        return jsonResponse({ ok: false, error: cred.error }, 400);
      }
      const targetHash = deriveAuthorKeyHash(cred.authorId, cred.masterKey);
      const myMods = mods.filter(
        (m) => m && m.update_key_hash && timingSafeEqualStr(m.update_key_hash, targetHash)
      );
      const meta = await getCommentsMeta(repo, token, { forceRefresh: true });
      const metaMap = (meta && meta.mods) || {};
      const summaries = myMods.map((m) => {
        const rec = metaMap[m.id] || {};
        return {
          mod_id: m.id,
          title: m.title,
          version: m.version,
          comment_count: Number(rec.count || 0),
          comments_enabled: rec.enabled === undefined ? true : Boolean(rec.enabled),
          last_comment_at: rec.last_comment_at || "",
        };
      });
      return jsonResponse({ ok: true, action: "author_list", total: summaries.length, mods: summaries });
    }

    if (["author_reply", "author_delete", "author_pin", "author_toggle"].includes(action)) {
      if (!modId) return jsonResponse({ ok: false, error: "缺少 mod_id 参数" }, 400);
      const mods = await loadModOrIndex(modId);
      const targetMod = mods.find((m) => m.id === modId);
      if (!targetMod) {
        return jsonResponse({ ok: false, error: `未找到已上架的 MOD: ${modId}` }, 404);
      }
      const isAdmin = action === "author_delete" && checkAdminSecret(context).ok;
      const isAuthorAuthed = verifyModCredential(targetMod, { updateKey, authorId, masterKey });
      if (!isAdmin && !isAuthorAuthed) {
        return jsonResponse({ ok: false, error: "创作者更新码校验失败，无权管理该 MOD 评论区" }, 403);
      }

      if (action === "author_reply") {
        const res = await createModComment(repo, token, {
          modId,
          nickname: body.nickname || targetMod.author || "MOD 作者",
          content: body.content || "",
          clientId: "author_official",
          fallbackIp,
          isAuthor: true,
          replyTo: body.reply_to || "",
          extraBlockWords,
        });
        return jsonResponse({ ok: true, action, ...res, message: "作者回复已发布！" });
      }

      if (action === "author_delete") {
        const res = await deleteModComment(repo, token, {
          modId,
          commentId: body.comment_id || "",
          clientId,
          fallbackIp,
          privileged: true,
        });
        return jsonResponse({ ok: true, action, ...res, message: "已删除该评论" });
      }

      if (action === "author_pin") {
        const res = await pinModComment(repo, token, {
          modId,
          commentId: body.comment_id || "",
          pinned: body.pinned === undefined ? true : Boolean(body.pinned),
        });
        return jsonResponse({
          ok: true,
          action,
          ...res,
          message: res.pinned_id ? "已置顶该评论" : "已取消置顶",
        });
      }

      if (action === "author_toggle") {
        const res = await toggleModCommentsEnabled(repo, token, {
          modId,
          enabled: body.enabled,
        });
        return jsonResponse({
          ok: true,
          action,
          ...res,
          message: res.comments_enabled ? "已开启该 MOD 评论区" : "已关闭该 MOD 评论区",
        });
      }
    }

    return jsonResponse({ ok: false, error: `不支持的评论操作: ${action}` }, 400);
  } catch (err) {
    const status = err && err.status >= 400 && err.status < 600 ? err.status : 500;
    if (isPlayerWriteAction && (status === 429 || (err && err.blocked))) {
      recordAbuseStrike(reqIpHash);
    }
    const resp = jsonResponse(
      { ok: false, blocked: Boolean(err && err.blocked), category: (err && err.category) || "", error: (err && err.message) || String(err) },
      status
    );
    if (status === 429 || (err && err.retryAfter)) {
      resp.headers.set("Retry-After", String(Math.max(1, Math.floor(Number((err && err.retryAfter) || 20)))));
    }
    return resp;
  }
}
