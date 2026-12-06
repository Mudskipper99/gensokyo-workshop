import { checkAdminSecret, getEnv, jsonResponse, optionsResponse } from "../../../_lib/auth.js";
import { getPublicIndexJson } from "../../../_lib/github.js";
import { getServiceState, setServiceState } from "../../../_lib/service_state.js";
import { syncReleaseDownloadsSnapshot } from "../../../_lib/stats.js";

export function onRequestOptions() {
  return optionsResponse();
}

export async function onRequestGet(context) {
  const auth = checkAdminSecret(context);
  if (!auth.ok) {
    return jsonResponse({ ok: false, error: auth.error }, auth.status);
  }
  const st = await getServiceState(context, { forceRefresh: true });
  return jsonResponse({ ok: true, ...st });
}

export async function onRequestPost(context) {
  const auth = checkAdminSecret(context);
  if (!auth.ok) {
    return jsonResponse({ ok: false, error: auth.error }, auth.status);
  }
  try {
    const repo = getEnv(context, "GITHUB_REPO", "Mudskipper99/gensokyo-workshop");
    const token = getEnv(context, "GITHUB_TOKEN", "");
    if (!token) {
      return jsonResponse({ ok: false, error: "服务端未配置 GITHUB_TOKEN，暂无法持久化暂停开关" }, 500);
    }
    const body = await context.request.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return jsonResponse({ ok: false, error: "请求体必须是合法 JSON" }, 400);
    }
    if (String(body.action || "").trim().toLowerCase() === "sync_downloads") {
      const idxRes = await getPublicIndexJson(repo, token, { forceRefresh: true });
      const knownIds = ((idxRes && idxRes.index && idxRes.index.mods) || []).map((m) => m && m.id).filter(Boolean);
      const synced = await syncReleaseDownloadsSnapshot(repo, token, knownIds);
      return jsonResponse({
        ok: true,
        action: "sync_downloads",
        ...synced,
        message: `已刷新全站下载量快照（覆盖 ${Object.keys(synced.counts || {}).length} 款 MOD）`,
      });
    }
    const saved = await setServiceState(repo, token, {
      paused: Boolean(body.paused),
      reason: body.reason || "",
    });
    return jsonResponse({
      ok: true,
      ...saved,
      message: saved.paused
        ? "已开启「一键暂停维护模式」（零构建耗时即时生效，仅开放只读浏览/下载/框架更新）"
        : "已恢复幻想工坊正常开放（上传、评论、点赞全功能已重新启用）",
    });
  } catch (err) {
    const status = err && err.status >= 400 && err.status < 600 ? err.status : 500;
    return jsonResponse({ ok: false, error: (err && err.message) || String(err) }, status);
  }
}
