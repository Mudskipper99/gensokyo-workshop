import { getEnv, jsonResponse, optionsResponse } from "../../_lib/auth.js";
import { isSupabaseConfigured } from "../../_lib/db.js";
import { getServiceState } from "../../_lib/service_state.js";
import { getStorageDriverName } from "../../_lib/storage.js";

export function onRequestOptions() {
  return optionsResponse();
}

export async function onRequestGet(context) {
  const repo = getEnv(context, "GITHUB_REPO", "Mudskipper99/gensokyo-workshop");
  const hasToken = Boolean(getEnv(context, "GITHUB_TOKEN", ""));
  const hasReadToken = Boolean(getEnv(context, "GITHUB_READ_TOKEN", ""));
  const hasAdmin = Boolean(getEnv(context, "ADMIN_SECRET", ""));
  const hasWhitelist = Boolean(getEnv(context, "WHITELIST_KEYS", ""));
  const hasSupabase = isSupabaseConfigured(context);
  const autoApprove = getEnv(context, "AUTO_APPROVE_LEVEL", "none").toLowerCase();
  const svcState = await getServiceState(context);

  const runtime =
    typeof process !== "undefined" && process && process.versions && process.versions.node
      ? "cloud-node"
      : "edge";

  return jsonResponse(
    {
      ok: true,
      service: "gensokyo-workshop-gateway",
      runtime,
      database: hasSupabase ? "supabase" : "unconfigured",
      storage_driver: getStorageDriverName(context),
      repo,
      paused: Boolean(svcState && svcState.paused),
      pause_reason: (svcState && svcState.paused && svcState.reason) || "",
      pause_env_forced: Boolean(svcState && svcState.env_forced),
      configured: {
        has_supabase: hasSupabase,
        has_token: hasToken,
        has_read_token: hasReadToken,
        has_admin_secret: hasAdmin,
        has_whitelist: hasWhitelist,
        auto_approve_level: autoApprove,
      },
      limits: {
        max_direct_bytes: 25 * 1024 * 1024,
        chunk_bytes: 750000,
      },
    },
    200,
    { "Cache-Control": "public, max-age=15, s-maxage=30" }
  );
}
