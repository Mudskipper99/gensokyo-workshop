import { getEnv, jsonResponse, optionsResponse } from "../../_lib/auth.js";

export function onRequestOptions() {
  return optionsResponse();
}

export async function onRequestGet(context) {
  const repo = getEnv(context, "GITHUB_REPO", "Mudskipper99/gensokyo-workshop");
  const hasToken = Boolean(getEnv(context, "GITHUB_TOKEN", ""));
  const hasAdmin = Boolean(getEnv(context, "ADMIN_SECRET", ""));
  const hasWhitelist = Boolean(getEnv(context, "WHITELIST_KEYS", ""));
  const autoApprove = getEnv(context, "AUTO_APPROVE_LEVEL", "none").toLowerCase();

  return jsonResponse({
    ok: true,
    service: "gensokyo-workshop-gateway",
    runtime: "node",
    repo,
    configured: {
      has_token: hasToken,
      has_admin_secret: hasAdmin,
      has_whitelist: hasWhitelist,
      auto_approve_level: autoApprove,
    },
    limits: {
      max_direct_bytes: 25 * 1024 * 1024,
      chunk_bytes: 3500000,
    },
  });
}
