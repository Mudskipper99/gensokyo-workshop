import {
  deriveAuthorKeyHash,
  jsonResponse,
  optionsResponse,
  validateAuthorCredentials,
} from "../../../_lib/auth.js";
import { getModsByUpdateKeyHash, stripPrivateModFields } from "../../../_lib/db.js";

export function onRequestOptions() {
  return optionsResponse();
}

export async function onRequestPost(context) {
  try {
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
    const matched = (await getModsByUpdateKeyHash(context, targetHash)).map(stripPrivateModFields);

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
