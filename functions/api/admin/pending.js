import { checkAdminSecret, getEnv, jsonResponse, optionsResponse } from "../../../_lib/auth.js";
import { getIndexJson, listReleases } from "../../../_lib/github.js";
import { findMobilePckAsset, findPckAsset, readSubmissionFromRelease } from "../../../_lib/workshop_ops.js";

export function onRequestOptions() {
  return optionsResponse();
}

function withTimeout(promise, ms, label = "操作超时") {
  let timer = null;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(label)), ms);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

export async function onRequestGet(context) {
  try {
    const auth = checkAdminSecret(context);
    if (!auth.ok) {
      return jsonResponse({ ok: false, error: auth.error }, auth.status);
    }

    const token = getEnv(context, "GITHUB_TOKEN", "");
    const repo = getEnv(context, "GITHUB_REPO", "Mudskipper99/gensokyo-workshop");
    if (!token) {
      return jsonResponse({ ok: false, error: "服务端未配置 GITHUB_TOKEN" }, 500);
    }

    const reqUrl = new URL(context.request.url);
    if (reqUrl.searchParams.get("light") === "1") {
      return jsonResponse({ ok: true, mode: "light", repo });
    }

    const [relRes, idxSettled] = await Promise.allSettled([
      listReleases(repo, token, 30, 6500),
      getIndexJson(repo, token),
    ]);

    let pendingWarning = "";
    let publishedWarning = "";
    let validPending = [];

    if (relRes.status === "fulfilled" && Array.isArray(relRes.value)) {
      const drafts = relRes.value
        .filter((r) => r && r.draft && String(r.tag_name || "").startsWith("pending-"))
        .slice(0, 12);

      const pending = await Promise.all(
        drafts.map(async (rel) => {
          try {
            const sub = await withTimeout(
              readSubmissionFromRelease(repo, token, rel, 4500),
              4500,
              "读取待审元数据超时"
            );
            if (!sub) return null;
            const clean = { ...sub };
            delete clean.update_key_hash;
            clean.release_id = rel.id;
            clean.tag_name = rel.tag_name;
            clean.has_pck_asset = Boolean(findPckAsset(rel.assets, clean));
            clean.has_mobile_pck = Boolean(findMobilePckAsset(rel.assets, clean)) || Boolean(clean.has_mobile);
            return clean;
          } catch (err) {
            return {
              submission_id: rel.tag_name,
              release_id: rel.id,
              title: rel.name || rel.tag_name,
              error: (err && err.message) || String(err),
            };
          }
        })
      );
      validPending = pending.filter(Boolean);
    } else {
      pendingWarning = "待审草稿列表拉取超时或失败，可点击「刷新队列」重试（已上架与热更新发布不受影响）";
    }

    let published = [];
    if (idxSettled.status === "fulfilled" && idxSettled.value && idxSettled.value.index) {
      published = (idxSettled.value.index.mods || []).map((m) => {
        const c = { ...m };
        delete c.update_key_hash;
        return c;
      });
    } else {
      publishedWarning = "已上架清单拉取超时或失败，可点击「刷新队列」重试";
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
