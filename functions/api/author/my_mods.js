import {
  deriveAuthorKeyHash,
  getEnv,
  getReadToken,
  jsonResponse,
  optionsResponse,
  timingSafeEqualStr,
  validateAuthorCredentials,
} from "../../../_lib/auth.js";
import { getPublicIndexJson } from "../../../_lib/github.js";

export function onRequestOptions() {
  return optionsResponse();
}

export async function onRequestPost(context) {
  try {
    const readToken = getReadToken(context);
    const repo = getEnv(context, "GITHUB_REPO", "Mudskipper99/gensokyo-workshop");

    let body;
    try {
      body = await context.request.json();
    } catch {
      return jsonResponse({ ok: false, error: "请求体不是合法 JSON" }, 400);
    }

    const cred = validateAuthorCredentials(body.author_id, body.master_key);
    if (!cred.ok) {
      return jsonResponse({ ok: false, error: cred.error }, 400);
    }

    const targetHash = deriveAuthorKeyHash(cred.authorId, cred.masterKey);
    const { index } = await getPublicIndexJson(repo, readToken, { forceRefresh: Boolean(body.nocache) });
    const mods = Array.isArray(index && index.mods) ? index.mods : [];

    const matched = mods
      .filter((m) => m && m.update_key_hash && timingSafeEqualStr(m.update_key_hash, targetHash))
      .map((m) => {
        const copy = { ...m };
        delete copy.update_key_hash;
        return copy;
      });

    return jsonResponse({
      ok: true,
      author_id: cred.authorId,
      total: matched.length,
      mods: matched,
    });
  } catch (err) {
    const status = err && err.status >= 400 && err.status < 600 ? err.status : 500;
    return jsonResponse({ ok: false, error: (err && err.message) || String(err) }, status);
  }
}
