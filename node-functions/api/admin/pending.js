import { checkAdminSecret, getEnv, jsonResponse, optionsResponse } from "../../../_lib/auth.js";
import { getIndexJson, listReleases } from "../../../_lib/github.js";
import { findPckAsset, readSubmissionFromRelease } from "../../../_lib/workshop_ops.js";

export function onRequestOptions() {
  return optionsResponse();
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

    const [releases, idxRes] = await Promise.all([
      listReleases(repo, token, 60),
      getIndexJson(repo, token),
    ]);
    const drafts = releases.filter((r) => r.draft && String(r.tag_name || "").startsWith("pending-"));

    const pending = await Promise.all(
      drafts.map(async (rel) => {
        try {
          const sub = await readSubmissionFromRelease(repo, token, rel);
          if (!sub) return null;
          const clean = { ...sub };
          delete clean.update_key_hash;
          clean.release_id = rel.id;
          clean.tag_name = rel.tag_name;
          clean.has_pck_asset = Boolean(findPckAsset(rel.assets, clean));
          return clean;
        } catch (err) {
          return {
            submission_id: rel.tag_name,
            release_id: rel.id,
            title: rel.name || rel.tag_name,
            error: err.message,
          };
        }
      })
    );
    const validPending = pending.filter(Boolean);

    const published = (idxRes.index.mods || []).map((m) => {
      const c = { ...m };
      delete c.update_key_hash;
      return c;
    });

    return jsonResponse({
      ok: true,
      repo,
      pending_count: validPending.length,
      pending: validPending,
      published_count: published.length,
      published,
    });
  } catch (err) {
    const status = err && err.status >= 400 && err.status < 600 ? err.status : 500;
    return jsonResponse({ ok: false, error: (err && err.message) || String(err) }, status);
  }
}
