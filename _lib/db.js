import { getEnv } from "./auth.js";

const DEFAULT_TIMEOUT_MS = 12000;
const MODS_LIST_TTL_MS = 20 * 1000;

let _modsCache = null; // { key, ts, mods, updatedAt }
let _modsInflight = null; // { key, promise }
const _settingsCache = new Map(); // `${cacheKey}::${settingKey}` -> { ts, value }

function buildTimeoutSignal(timeoutMs) {
  const ms = Number(timeoutMs || 0);
  if (ms > 0 && typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    return AbortSignal.timeout(ms);
  }
  return undefined;
}

export function getDbConfig(context) {
  const url = getEnv(context, "SUPABASE_URL", "").replace(/\/+$/, "");
  const key =
    getEnv(context, "SUPABASE_SERVICE_ROLE_KEY", "") ||
    getEnv(context, "SUPABASE_SECRET_KEY", "");
  return {
    url,
    key,
    configured: Boolean(url && key),
  };
}

export function requireDbConfig(context) {
  const cfg = getDbConfig(context);
  if (!cfg.configured) {
    const err = new Error(
      "服务端未配置 Supabase 数据库环境变量（需配置 SUPABASE_URL 与 SUPABASE_SERVICE_ROLE_KEY）"
    );
    err.status = 500;
    throw err;
  }
  return cfg;
}

export function isSupabaseConfigured(context) {
  return getDbConfig(context).configured;
}

function buildSupabaseHeaders(serviceKey, extra = {}) {
  const headers = {
    apikey: serviceKey,
    Accept: "application/json",
    "User-Agent": "gensokyo-workshop-gateway/2.0",
    ...extra,
  };
  // Legacy JWT service_role keys require Authorization: Bearer;
  // new Supabase sb_secret_ keys authenticate directly via apikey header.
  if (!String(serviceKey || "").startsWith("sb_secret_")) {
    headers.Authorization = `Bearer ${serviceKey}`;
  }
  return headers;
}

export async function supabaseRequest(
  context,
  path,
  { method = "GET", query = null, body = undefined, headers = {}, timeoutMs = DEFAULT_TIMEOUT_MS } = {}
) {
  const { url, key } = requireDbConfig(context);
  let targetUrl = `${url}${path.startsWith("/") ? "" : "/"}${path}`;
  if (query && typeof query === "object") {
    const parts = [];
    for (const [k, v] of Object.entries(query)) {
      if (v === undefined || v === null) continue;
      parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
    }
    if (parts.length) {
      targetUrl += (targetUrl.includes("?") ? "&" : "?") + parts.join("&");
    }
  }

  const reqHeaders = buildSupabaseHeaders(key, headers);
  let payload;
  if (body !== undefined) {
    if (!reqHeaders["Content-Type"]) {
      reqHeaders["Content-Type"] = "application/json; charset=utf-8";
    }
    payload = typeof body === "string" ? body : JSON.stringify(body);
  }

  const signal = buildTimeoutSignal(timeoutMs);
  const resp = await fetch(targetUrl, {
    method,
    headers: reqHeaders,
    ...(payload !== undefined ? { body: payload } : {}),
    ...(signal ? { signal } : {}),
  });

  const text = await resp.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { raw: text };
    }
  }

  if (!resp.ok) {
    const detail =
      (data && (data.message || data.error_description || data.error || data.hint)) ||
      text ||
      `HTTP ${resp.status}`;
    const err = new Error(`Supabase ${resp.status}: ${detail}`);
    err.status = resp.status >= 400 && resp.status < 600 ? resp.status : 500;
    err.code = (data && data.code) || "";
    err.data = data;
    throw err;
  }

  return data;
}

export async function dbSelect(context, table, query = {}, options = {}) {
  return await supabaseRequest(context, `/rest/v1/${encodeURIComponent(table)}`, {
    method: "GET",
    query,
    ...options,
  });
}

export async function dbInsert(context, table, rows, { upsert = false, onConflict = "", returning = true } = {}) {
  const preferParts = [];
  if (upsert) preferParts.push("resolution=merge-duplicates");
  preferParts.push(returning ? "return=representation" : "return=minimal");
  const query = upsert && onConflict ? { on_conflict: onConflict } : null;
  return await supabaseRequest(context, `/rest/v1/${encodeURIComponent(table)}`, {
    method: "POST",
    query,
    headers: { Prefer: preferParts.join(",") },
    body: rows,
  });
}

export async function dbUpdate(context, table, query, patch, { returning = true } = {}) {
  return await supabaseRequest(context, `/rest/v1/${encodeURIComponent(table)}`, {
    method: "PATCH",
    query,
    headers: { Prefer: returning ? "return=representation" : "return=minimal" },
    body: patch,
  });
}

export async function dbDelete(context, table, query, { returning = false } = {}) {
  return await supabaseRequest(context, `/rest/v1/${encodeURIComponent(table)}`, {
    method: "DELETE",
    query,
    headers: { Prefer: returning ? "return=representation" : "return=minimal" },
  });
}

export async function dbRpc(context, fnName, params = {}, options = {}) {
  return await supabaseRequest(context, `/rest/v1/rpc/${encodeURIComponent(fnName)}`, {
    method: "POST",
    body: params,
    ...options,
  });
}

// =============================================================================
// 业务数据模型映射：mods / mod_submissions / framework_releases / app_settings
// =============================================================================

export function rowToModObject(row) {
  if (!row || typeof row !== "object") return null;
  const mobilePkg =
    row.mobile_package && typeof row.mobile_package === "object" && row.mobile_package.download_url
      ? row.mobile_package
      : null;
  return {
    id: String(row.id || ""),
    title: String(row.title || ""),
    version: String(row.version || ""),
    author: String(row.author || "匿名作者"),
    category: String(row.category || "gameplay"),
    description: String(row.description || ""),
    changelog: String(row.changelog || ""),
    filename: String(row.filename || ""),
    size: Math.max(0, Number(row.size || 0) || 0),
    sha256: String(row.sha256 || "").toLowerCase(),
    mode: String(row.mode || "direct"),
    download_url: String(row.download_url || ""),
    release_url: String(row.release_url || ""),
    release_tag: String(row.release_tag || ""),
    media_release_tag: String(row.media_release_tag || ""),
    cover_url: String(row.cover_url || ""),
    cover_fit: String(row.cover_fit || "cover") === "contain" ? "contain" : "cover",
    manual_url: String(row.manual_url || ""),
    manual_type: String(row.manual_type || ""),
    manual_filename: String(row.manual_filename || ""),
    manual_size: Math.max(0, Number(row.manual_size || 0) || 0),
    mobile_package: mobilePkg,
    dual_platform: Boolean(mobilePkg || row.dual_platform),
    godot_version: String(row.godot_version || ""),
    autoloads: Array.isArray(row.autoloads) ? row.autoloads : [],
    dependencies: Array.isArray(row.dependencies) ? row.dependencies : [],
    security_level: String(row.security_level || "warn"),
    security_badge: String(row.security_badge || "🟡 待复核"),
    zero_network: Boolean(row.zero_network),
    capabilities: Array.isArray(row.capabilities) ? row.capabilities : [],
    audit_summary: String(row.audit_summary || ""),
    update_key_hash: String(row.update_key_hash || ""),
    key_scheme: String(row.key_scheme || "legacy"),
    author_id: String(row.author_id || ""),
    reviewer_note: String(row.reviewer_note || ""),
    downloads: Math.max(0, Math.floor(Number(row.downloads || 0) || 0)),
    likes: Math.max(0, Math.floor(Number(row.likes_count ?? row.likes ?? 0) || 0)),
    comment_count: Math.max(0, Math.floor(Number(row.comment_count || 0) || 0)),
    comments_enabled: row.comments_enabled === undefined ? true : Boolean(row.comments_enabled),
    pinned_comment_id: String(row.pinned_comment_id || ""),
    last_comment_at: row.last_comment_at ? String(row.last_comment_at) : "",
    created_at: row.created_at ? String(row.created_at) : "",
    updated_at: row.updated_at ? String(row.updated_at) : "",
  };
}

export function stripPrivateModFields(mod) {
  if (!mod || typeof mod !== "object") return mod;
  const copy = { ...mod };
  delete copy.update_key_hash;
  delete copy.pinned_comment_id;
  delete copy.last_comment_at;
  return copy;
}

export function modObjectToDbRow(mod, { includeCounters = false } = {}) {
  const nowIso = new Date().toISOString();
  const mobilePkg =
    mod.mobile_package && typeof mod.mobile_package === "object" && mod.mobile_package.download_url
      ? mod.mobile_package
      : null;
  const row = {
    id: String(mod.id || "").trim(),
    title: String(mod.title || ""),
    version: String(mod.version || ""),
    author: String(mod.author || "匿名作者"),
    category: String(mod.category || "gameplay"),
    description: String(mod.description || ""),
    changelog: String(mod.changelog || ""),
    filename: String(mod.filename || ""),
    size: Math.max(0, Math.floor(Number(mod.size || 0) || 0)),
    sha256: String(mod.sha256 || "").toLowerCase(),
    mode: String(mod.mode || "direct"),
    download_url: String(mod.download_url || ""),
    release_url: String(mod.release_url || ""),
    release_tag: String(mod.release_tag || ""),
    media_release_tag: String(mod.media_release_tag || ""),
    cover_url: String(mod.cover_url || ""),
    cover_fit: String(mod.cover_fit || "cover") === "contain" ? "contain" : "cover",
    manual_url: String(mod.manual_url || ""),
    manual_type: String(mod.manual_type || ""),
    manual_filename: String(mod.manual_filename || ""),
    manual_size: Math.max(0, Math.floor(Number(mod.manual_size || 0) || 0)),
    mobile_package: mobilePkg,
    dual_platform: Boolean(mobilePkg),
    godot_version: String(mod.godot_version || ""),
    autoloads: Array.isArray(mod.autoloads) ? mod.autoloads : [],
    dependencies: Array.isArray(mod.dependencies) ? mod.dependencies : [],
    security_level: String(mod.security_level || "warn"),
    security_badge: String(mod.security_badge || "🟡 待复核"),
    zero_network: Boolean(mod.zero_network),
    capabilities: Array.isArray(mod.capabilities) ? mod.capabilities : [],
    audit_summary: String(mod.audit_summary || ""),
    update_key_hash: String(mod.update_key_hash || ""),
    key_scheme: String(mod.key_scheme || "legacy"),
    author_id: String(mod.author_id || ""),
    reviewer_note: String(mod.reviewer_note || ""),
    created_at: mod.created_at || nowIso,
    updated_at: mod.updated_at || nowIso,
  };
  if (includeCounters) {
    if (mod.downloads !== undefined) row.downloads = Math.max(0, Math.floor(Number(mod.downloads || 0) || 0));
    if (mod.likes_legacy_offset !== undefined) {
      row.likes_legacy_offset = Math.max(0, Math.floor(Number(mod.likes_legacy_offset || 0) || 0));
    }
    if (mod.likes_count !== undefined || mod.likes !== undefined) {
      row.likes_count = Math.max(0, Math.floor(Number(mod.likes_count ?? mod.likes ?? 0) || 0));
    }
    if (mod.comments_enabled !== undefined) row.comments_enabled = Boolean(mod.comments_enabled);
  }
  return row;
}

export function invalidateModsCache() {
  _modsCache = null;
  _modsInflight = null;
}

export function invalidateSettingCache(key = "") {
  if (!key) {
    _settingsCache.clear();
    return;
  }
  for (const k of _settingsCache.keys()) {
    if (k.endsWith(`::${key}`)) _settingsCache.delete(k);
  }
}

export function clearDbCachesForTest() {
  _modsCache = null;
  _modsInflight = null;
  _settingsCache.clear();
}

export async function listAllMods(context, { forceRefresh = false } = {}) {
  const cfg = requireDbConfig(context);
  const now = Date.now();
  if (!forceRefresh && _modsCache && _modsCache.key === cfg.url && now - _modsCache.ts < MODS_LIST_TTL_MS) {
    return { mods: _modsCache.mods, updatedAt: _modsCache.updatedAt };
  }
  const inflightKey = `${cfg.url}::${forceRefresh ? "1" : "0"}`;
  if (_modsInflight && _modsInflight.key === inflightKey) {
    return await _modsInflight.promise;
  }

  const job = (async () => {
    const rows = await dbSelect(context, "mods", {
      select: "*",
      order: "updated_at.desc",
    });
    const mods = (Array.isArray(rows) ? rows : []).map(rowToModObject).filter(Boolean);
    const updatedAt = mods.reduce((maxIso, m) => {
      if (!m.updated_at) return maxIso;
      return !maxIso || m.updated_at > maxIso ? m.updated_at : maxIso;
    }, "");
    const res = { mods, updatedAt };
    _modsCache = { key: cfg.url, ts: Date.now(), mods, updatedAt };
    return res;
  })();

  _modsInflight = { key: inflightKey, promise: job };
  try {
    return await job;
  } finally {
    if (_modsInflight && _modsInflight.key === inflightKey) {
      _modsInflight = null;
    }
  }
}

export async function getModById(context, modId) {
  const cleanId = String(modId || "").trim();
  if (!cleanId) return null;
  const rows = await dbSelect(context, "mods", {
    select: "*",
    id: `eq.${cleanId}`,
    limit: "1",
  });
  return Array.isArray(rows) && rows.length > 0 ? rowToModObject(rows[0]) : null;
}

export async function getModsByIds(context, modIds = []) {
  const unique = Array.from(
    new Set((Array.isArray(modIds) ? modIds : []).map((x) => String(x || "").trim()).filter(Boolean))
  );
  if (!unique.length) return [];
  const inExpr = `in.(${unique.map((id) => `"${id.replace(/"/g, '\\"')}"`).join(",")})`;
  const rows = await dbSelect(context, "mods", {
    select: "*",
    id: inExpr,
  });
  return (Array.isArray(rows) ? rows : []).map(rowToModObject).filter(Boolean);
}

export async function getModsByUpdateKeyHash(context, keyHash) {
  const clean = String(keyHash || "").trim();
  if (!clean) return [];
  const rows = await dbSelect(context, "mods", {
    select: "*",
    update_key_hash: `eq.${clean}`,
    order: "updated_at.desc",
  });
  return (Array.isArray(rows) ? rows : []).map(rowToModObject).filter(Boolean);
}

export async function upsertModRecord(context, modObj, { includeCounters = false } = {}) {
  const row = modObjectToDbRow(modObj, { includeCounters });
  const saved = await dbInsert(context, "mods", [row], {
    upsert: true,
    onConflict: "id",
    returning: true,
  });
  invalidateModsCache();
  return Array.isArray(saved) && saved.length > 0 ? rowToModObject(saved[0]) : rowToModObject(row);
}

export async function patchModRecord(context, modId, patch) {
  const cleanId = String(modId || "").trim();
  if (!cleanId) return null;
  const rows = await dbUpdate(context, "mods", { id: `eq.${cleanId}` }, patch, { returning: true });
  invalidateModsCache();
  return Array.isArray(rows) && rows.length > 0 ? rowToModObject(rows[0]) : null;
}

export async function deleteModRecord(context, modId) {
  const cleanId = String(modId || "").trim();
  if (!cleanId) return null;
  const rows = await dbDelete(context, "mods", { id: `eq.${cleanId}` }, { returning: true });
  invalidateModsCache();
  return Array.isArray(rows) && rows.length > 0 ? rowToModObject(rows[0]) : null;
}

// =============================================================================
// Submissions (审核队列与草稿元数据)
// =============================================================================

export function rowToSubmissionObject(row) {
  if (!row || typeof row !== "object") return null;
  const basePayload = row.payload && typeof row.payload === "object" ? row.payload : {};
  return {
    ...basePayload,
    submission_id: String(row.submission_id || basePayload.submission_id || ""),
    mod_id: String(row.mod_id || basePayload.mod_id || ""),
    release_id: Number(row.release_id || basePayload.release_id || 0) || 0,
    tag_name: String(row.tag_name || basePayload.tag_name || ""),
    status: String(row.status || basePayload.status || "uploading"),
    mode: String(row.mode || basePayload.mode || "direct"),
    title: String(row.title || basePayload.title || ""),
    version: String(row.version || basePayload.version || ""),
    author: String(row.author || basePayload.author || "匿名作者"),
    category: String(row.category || basePayload.category || "gameplay"),
    created_at: String(row.created_at || basePayload.created_at || ""),
    updated_at: String(row.updated_at || basePayload.updated_at || ""),
  };
}

export async function upsertSubmissionRecord(context, subObj) {
  const nowIso = new Date().toISOString();
  const row = {
    submission_id: String(subObj.submission_id || "").trim(),
    mod_id: String(subObj.mod_id || "").trim(),
    release_id: Number(subObj.release_id || 0) || 0,
    tag_name: String(subObj.tag_name || "").trim(),
    status: String(subObj.status || "uploading").trim(),
    mode: String(subObj.mode || "direct").trim(),
    title: String(subObj.title || "").trim(),
    version: String(subObj.version || "").trim(),
    author: String(subObj.author || "匿名作者").trim(),
    category: String(subObj.category || "gameplay").trim(),
    payload: subObj,
    created_at: subObj.created_at || nowIso,
    updated_at: nowIso,
  };
  const saved = await dbInsert(context, "mod_submissions", [row], {
    upsert: true,
    onConflict: "submission_id",
    returning: true,
  });
  return Array.isArray(saved) && saved.length > 0 ? rowToSubmissionObject(saved[0]) : rowToSubmissionObject(row);
}

export async function getSubmissionById(context, submissionId) {
  const clean = String(submissionId || "").trim();
  if (!clean) return null;
  const rows = await dbSelect(context, "mod_submissions", {
    select: "*",
    submission_id: `eq.${clean}`,
    limit: "1",
  });
  return Array.isArray(rows) && rows.length > 0 ? rowToSubmissionObject(rows[0]) : null;
}

export async function getSubmissionByReleaseId(context, releaseId) {
  const num = Number(releaseId || 0);
  if (!Number.isFinite(num) || num <= 0) return null;
  const rows = await dbSelect(context, "mod_submissions", {
    select: "*",
    release_id: `eq.${Math.floor(num)}`,
    order: "created_at.desc",
    limit: "1",
  });
  return Array.isArray(rows) && rows.length > 0 ? rowToSubmissionObject(rows[0]) : null;
}

export async function listPendingSubmissions(context, { limit = 100 } = {}) {
  const rows = await dbSelect(context, "mod_submissions", {
    select: "*",
    status: "eq.pending_review",
    order: "created_at.desc",
    limit: String(Math.max(1, Math.min(500, Number(limit) || 100))),
  });
  return (Array.isArray(rows) ? rows : []).map(rowToSubmissionObject).filter(Boolean);
}

export async function updateSubmissionStatus(context, { submissionId = "", releaseId = 0, status = "" }) {
  const nowIso = new Date().toISOString();
  if (submissionId) {
    await dbUpdate(
      context,
      "mod_submissions",
      { submission_id: `eq.${String(submissionId).trim()}` },
      { status, updated_at: nowIso },
      { returning: false }
    );
    return;
  }
  const num = Number(releaseId || 0);
  if (Number.isFinite(num) && num > 0) {
    await dbUpdate(
      context,
      "mod_submissions",
      { release_id: `eq.${Math.floor(num)}` },
      { status, updated_at: nowIso },
      { returning: false }
    );
  }
}

export async function deleteSubmissionByReleaseOrId(context, { submissionId = "", releaseId = 0 }) {
  if (submissionId) {
    await dbDelete(context, "mod_submissions", { submission_id: `eq.${String(submissionId).trim()}` });
    return;
  }
  const num = Number(releaseId || 0);
  if (Number.isFinite(num) && num > 0) {
    await dbDelete(context, "mod_submissions", { release_id: `eq.${Math.floor(num)}` });
  }
}

// =============================================================================
// App Settings (moderation_rules / service_state)
// =============================================================================

export async function getAppSetting(context, settingKey, { forceRefresh = false, ttlMs = 20000 } = {}) {
  const cfg = requireDbConfig(context);
  const cacheKey = `${cfg.url}::${settingKey}`;
  const now = Date.now();
  const cached = _settingsCache.get(cacheKey);
  if (!forceRefresh && cached && now - cached.ts < ttlMs) {
    return cached.value;
  }
  const rows = await dbSelect(context, "app_settings", {
    select: "key,value,updated_at",
    key: `eq.${settingKey}`,
    limit: "1",
  });
  const value = Array.isArray(rows) && rows.length > 0 ? rows[0].value : null;
  _settingsCache.set(cacheKey, { ts: Date.now(), value });
  return value;
}

export async function setAppSetting(context, settingKey, value) {
  const cfg = requireDbConfig(context);
  const nowIso = new Date().toISOString();
  await dbInsert(
    context,
    "app_settings",
    [{ key: settingKey, value, updated_at: nowIso }],
    { upsert: true, onConflict: "key", returning: false }
  );
  _settingsCache.set(`${cfg.url}::${settingKey}`, { ts: Date.now(), value });
  return value;
}

// =============================================================================
// Framework Releases
// =============================================================================

export function rowToFrameworkManifest(row) {
  if (!row || typeof row !== "object" || !row.version) return null;
  return {
    schema_version: 1,
    version: String(row.version || ""),
    changelog: String(row.changelog || ""),
    patch_filename: String(row.patch_filename || ""),
    patch_url: String(row.patch_url || ""),
    patch_asset_id: Number(row.patch_asset_id || 0) || 0,
    patch_sha256: String(row.patch_sha256 || ""),
    patch_size: Math.max(0, Number(row.patch_size || 0) || 0),
    require_full_package: Boolean(row.require_full_package),
    published_at: row.published_at ? String(row.published_at) : "",
  };
}

export async function getLatestFrameworkRelease(context) {
  const rows = await dbSelect(context, "framework_releases", {
    select: "*",
    is_latest: "eq.true",
    order: "published_at.desc",
    limit: "1",
  });
  if (Array.isArray(rows) && rows.length > 0) {
    return rowToFrameworkManifest(rows[0]);
  }
  const fallbackRows = await dbSelect(context, "framework_releases", {
    select: "*",
    order: "published_at.desc",
    limit: "1",
  });
  return Array.isArray(fallbackRows) && fallbackRows.length > 0
    ? rowToFrameworkManifest(fallbackRows[0])
    : null;
}

export async function publishFrameworkReleaseRecord(context, manifest) {
  return await dbRpc(context, "publish_framework_release", {
    p_version: String(manifest.version || ""),
    p_changelog: String(manifest.changelog || ""),
    p_patch_filename: String(manifest.patch_filename || ""),
    p_patch_url: String(manifest.patch_url || ""),
    p_patch_asset_id: Number(manifest.patch_asset_id || 0) || 0,
    p_patch_sha256: String(manifest.patch_sha256 || ""),
    p_patch_size: Math.max(0, Number(manifest.patch_size || 0) || 0),
    p_require_full_package: Boolean(manifest.require_full_package),
    p_published_at: manifest.published_at || new Date().toISOString(),
  });
}
