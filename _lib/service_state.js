import { getEnv, jsonResponse } from "./auth.js";
import { getAppSetting, invalidateSettingCache, isSupabaseConfigured, setAppSetting } from "./db.js";

export const SERVICE_STATE_SETTING_KEY = "service_state";
const STATE_CACHE_TTL_MS = 20 * 1000;
export const DEFAULT_PAUSE_REASON =
  "幻想工坊维护暂停中，当前仅开放浏览、下载与框架更新，稍后恢复上传与互动。";

function isTruthyFlag(raw) {
  return ["1", "true", "yes", "on"].includes(String(raw || "").trim().toLowerCase());
}

export function isEnvForcePaused(context) {
  return isTruthyFlag(getEnv(context, "WORKSHOP_PAUSED", ""));
}

function normalizeStateDoc(raw) {
  const obj = raw && typeof raw === "object" ? raw : {};
  return {
    schema_version: 1,
    paused: Boolean(obj.paused),
    reason: String(obj.reason || "").trim().slice(0, 200) || DEFAULT_PAUSE_REASON,
    updated_at: String(obj.updated_at || ""),
  };
}

export async function getServiceState(context, { forceRefresh = false } = {}) {
  if (isEnvForcePaused(context)) {
    return {
      paused: true,
      reason: getEnv(context, "WORKSHOP_PAUSE_REASON", DEFAULT_PAUSE_REASON),
      updated_at: "",
      env_forced: true,
    };
  }

  if (!isSupabaseConfigured(context)) {
    return {
      schema_version: 1,
      paused: false,
      reason: DEFAULT_PAUSE_REASON,
      updated_at: "",
      env_forced: false,
    };
  }

  try {
    const raw = await getAppSetting(context, SERVICE_STATE_SETTING_KEY, {
      forceRefresh,
      ttlMs: STATE_CACHE_TTL_MS,
    });
    const st = raw
      ? normalizeStateDoc(raw)
      : { schema_version: 1, paused: false, reason: DEFAULT_PAUSE_REASON, updated_at: "" };
    return { ...st, env_forced: false };
  } catch {
    return {
      schema_version: 1,
      paused: false,
      reason: DEFAULT_PAUSE_REASON,
      updated_at: "",
      env_forced: false,
    };
  }
}

export async function setServiceState(context, { paused, reason = "" } = {}) {
  const nextDoc = {
    schema_version: 1,
    paused: Boolean(paused),
    reason: String(reason || "").trim().slice(0, 200) || DEFAULT_PAUSE_REASON,
    updated_at: new Date().toISOString(),
  };
  await setAppSetting(context, SERVICE_STATE_SETTING_KEY, nextDoc);
  return { ...nextDoc, env_forced: false };
}

export async function guardNotPaused(context) {
  const st = await getServiceState(context);
  if (!st || !st.paused) {
    return null;
  }
  const msg = String(st.reason || DEFAULT_PAUSE_REASON).trim();
  const resp = jsonResponse(
    {
      ok: false,
      paused: true,
      env_forced: Boolean(st.env_forced),
      error: msg.startsWith("⏸️") ? msg : `⏸️ ${msg}`,
    },
    503
  );
  resp.headers.set("Retry-After", "300");
  return resp;
}

export function clearServiceStateCacheForTest() {
  invalidateSettingCache(SERVICE_STATE_SETTING_KEY);
}
