import { checkAdminSecret, getEnv, jsonResponse, optionsResponse } from "../../../_lib/auth.js";
import { getIndexJson, listReleases } from "../../../_lib/github.js";
import { readSubmissionFromRelease } from "../../../_lib/workshop_ops.js";

export function onRequestOptions() {
  return optionsResponse();
}

export async function onRequestGet(context) {
  const auth = checkAdminSecret(context);
  if (!auth.ok) {
    return jsonResponse({ ok: false, error: auth.error }, auth.status);
  }

  const token = getEnv(context, "GITHUB_TOKEN", "");
  const repo = getEnv(context, "GITHUB_REPO", "Mudskipper99/gensokyo-workshop");
  if (!token) {
    return jsonResponse({ ok: false, error: "服务端未配置 GITHUB_TOKEN" }, 500);
  }

  const releases = await listReleases(repo, token, 60);
  const drafts = releases.filter((r) => r.draft && String(r.tag_name || "").startsWith("pending-"));

  const pending = [];
  for (const rel of drafts) {
    try {
      const sub = await readSubmissionFromRelease(repo, token, rel);
      if (sub) {
        const clean = { ...sub };
        delete clean.update_key_hash;
        clean.release_id = rel.id;
        clean.tag_name = rel.tag_name;
        clean.has_pck_asset = Array.isArray(rel.assets) && rel.assets.some((a) => a.name === clean.filename);
        pending.push(clean);
      }
    } catch (err) {
      pending.push({
        submission_id: rel.tag_name,
        release_id: rel.id,
        title: rel.name || rel.tag_name,
        error: err.message,
      });
    }
  }

  const { index } = await getIndexJson(repo, token);
  const published = (index.mods || []).map((m) => {
    const c = { ...m };
    delete c.update_key_hash;
    return c;
  });

  return jsonResponse({
    ok: true,
    repo,
    pending_count: pending.length,
    pending,
    published_count: published.length,
    published,
  });
}
