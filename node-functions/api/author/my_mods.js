import {
  deriveAuthorKeyHash,
  getEnv,
  jsonResponse,
  optionsResponse,
  timingSafeEqualStr,
  validateAuthorCredentials,
} from "../../../_lib/auth.js";
import { getIndexJson } from "../../../_lib/github.js";

export function onRequestOptions() {
  return optionsResponse();
}

export async function onRequestPost(context) {
  try {
    const token = getEnv(context, "GITHUB_TOKEN", "");
    const repo = getEnv(context, "GITHUB_REPO", "Mudskipper99/gensokyo-workshop");
    if (!token) {
      return jsonResponse({ ok: false, error: "服务端未配置 GITHUB_TOKEN 环境变量" }, 500);
    }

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
    const { index } = await getIndexJson(repo, token);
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
