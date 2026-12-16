import { checkAdminSecret, getEnv, jsonResponse, optionsResponse } from "../../../_lib/auth.js";
import { listAllMods, listPendingSubmissions, stripPrivateModFields } from "../../../_lib/db.js";

export function onRequestOptions() {
  return optionsResponse();
}

export async function onRequestGet(context) {
  try {
    const auth = checkAdminSecret(context);
    if (!auth.ok) {
      return jsonResponse({ ok: false, error: auth.error }, auth.status);
    }

    const repo = getEnv(context, "GITHUB_REPO", "Mudskipper99/gensokyo-workshop");
    const reqUrl = new URL(context.request.url);
    if (reqUrl.searchParams.get("light") === "1") {
      return jsonResponse({ ok: true, mode: "light", repo });
    }

    const [pendingSettled, modsSettled] = await Promise.allSettled([
      listPendingSubmissions(context, { limit: 200 }),
      listAllMods(context, { forceRefresh: true }),
    ]);

    let pendingWarning = "";
    let publishedWarning = "";
    let validPending = [];

    if (pendingSettled.status === "fulfilled" && Array.isArray(pendingSettled.value)) {
      validPending = pendingSettled.value.map((sub) => {
        const clean = { ...sub };
        delete clean.update_key_hash;
        // 兼容 public/admin.html：纯外链草稿无 GitHub release_id 时回退传 submission_id
        clean.release_id = clean.release_id || clean.submission_id;
        clean.has_pck_asset =
          clean.has_pck_asset !== undefined ? Boolean(clean.has_pck_asset) : clean.mode !== "external";
        clean.has_mobile_pck = Boolean(clean.has_mobile_pck || clean.has_mobile || clean.mobile_filename);
        return clean;
      });
    } else {
      pendingWarning = "待审队列读取失败，请检查 Supabase 连接后重试";
    }

    let published = [];
    if (modsSettled.status === "fulfilled" && modsSettled.value && Array.isArray(modsSettled.value.mods)) {
      published = modsSettled.value.mods.map(stripPrivateModFields);
    } else {
      publishedWarning = "已上架清单读取失败，请检查 Supabase 连接后重试";
    }

    return jsonResponse({
      ok: true,
      repo,
      pending_count: validPending.length,
      pending: validPending,
      published_count: published.length,
      published,
      pending_warning: pendingWarning,
      published_warning: publishedWarning,
    });
  } catch (err) {
    const status = err && err.status >= 400 && err.status < 600 ? err.status : 500;
    return jsonResponse({ ok: false, error: (err && err.message) || String(err) }, status);
  }
}
