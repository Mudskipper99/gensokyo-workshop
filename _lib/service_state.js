import { getEnv, getReadToken, jsonResponse } from "./auth.js";
import { readLatestJsonAsset, writeVersionedJsonAsset } from "./data_store.js";

export const SERVICE_STATE_PREFIX = "service_state";
const STATE_CACHE_TTL_MS = 30 * 1000;
export const DEFAULT_PAUSE_REASON = "幻想工坊维护暂停中，当前仅开放浏览、下载与框架更新，稍后恢复上传与互动。";

const _stateCache = new Map(); // repo -> { ts, state }
const _stateInflight = new Map(); // `${repo}::${forceRefresh}` -> Promise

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

  const repo = getEnv(context, "GITHUB_REPO", "Mudskipper99/gensokyo-workshop");
  const token = getReadToken(context);
  const now = Date.now();
  const cached = _stateCache.get(repo);
  if (!forceRefresh && cached && now - cached.ts < STATE_CACHE_TTL_MS && cached.state) {
    return { ...cached.state, env_forced: false };
  }

  const inflightKey = `${repo}::${forceRefresh ? "1" : "0"}`;
  if (_stateInflight.has(inflightKey)) {
    const shared = await _stateInflight.get(inflightKey);
    return { ...shared, env_forced: false };
  }

  const job = (async () => {
    try {
      const res = await readLatestJsonAsset(repo, token, SERVICE_STATE_PREFIX, {
        forceRefresh,
        timeoutMs: 6000,
      });
      const st = res && res.exists && res.data
        ? normalizeStateDoc(res.data)
        : { schema_version: 1, paused: false, reason: DEFAULT_PAUSE_REASON, updated_at: "" };
      _stateCache.set(repo, { ts: Date.now(), state: st });
      return st;
    } catch {
      if (cached && cached.state) {
        return cached.state;
      }
      return { schema_version: 1, paused: false, reason: DEFAULT_PAUSE_REASON, updated_at: "" };
    }
  })();

  _stateInflight.set(inflightKey, job);
  try {
    const resolved = await job;
    return { ...resolved, env_forced: false };
  } finally {
    _stateInflight.delete(inflightKey);
  }
}

export async function setServiceState(repo, token, { paused, reason = "" } = {}) {
  const nextDoc = {
    schema_version: 1,
    paused: Boolean(paused),
    reason: String(reason || "").trim().slice(0, 200) || DEFAULT_PAUSE_REASON,
    updated_at: new Date().toISOString(),
  };
  await writeVersionedJsonAsset(repo, token, SERVICE_STATE_PREFIX, nextDoc);
  _stateCache.set(repo, { ts: Date.now(), state: nextDoc });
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
  _stateCache.clear();
  _stateInflight.clear();
}
