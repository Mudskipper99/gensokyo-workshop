import { corsHeaders, getEnv, getReadToken, jsonResponse, optionsResponse } from "../../../_lib/auth.js";
import { base64ToUtf8 } from "../../../_lib/bytes.js";
import { getLatestFrameworkRelease, isSupabaseConfigured } from "../../../_lib/db.js";

const API_BASE = "https://api.github.com";
const MANIFEST_CACHE_TTL_MS = 60 * 1000;
const _manifestCache = new Map(); // cacheKey -> { ts, manifest }

function getUpdateEdgeCache() {
  try {
    if (typeof caches !== "undefined" && caches && caches.default) {
      return caches.default;
    }
  } catch {
    // ignore unsupported runtimes
  }
  return null;
}

function buildUpdateEdgeCacheReq(reqUrl) {
  const u = new URL(reqUrl.toString());
  u.searchParams.delete("_t");
  return new Request(u.toString(), { method: "GET" });
}

export function clearFrameworkManifestCacheForTest() {
  _manifestCache.clear();
}

export function onRequestOptions() {
  return optionsResponse();
}

export async function fetchLegacyFrameworkManifestSha(repo, token) {
  if (!token) return null;
  try {
    const resp = await fetch(`${API_BASE}/repos/${repo}/contents/framework_update.json?ref=main&_t=${Date.now()}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "gensokyo-framework-updater/2.0",
      },
    });
    if (resp.ok) {
      const meta = await resp.json();
      return meta && meta.sha ? meta.sha : null;
    }
  } catch {
    // best-effort
  }
  return null;
}

async function fetchLegacyManifestFromGitHub(repo, token) {
  try {
    const rawResp = await fetch(`https://raw.githubusercontent.com/${repo}/main/framework_update.json`, {
      headers: { "User-Agent": "gensokyo-framework-updater/2.0" },
    });
    if (rawResp.ok) {
      return await rawResp.json();
    }
  } catch {
    // ignore
  }
  if (token) {
    try {
      const resp = await fetch(`${API_BASE}/repos/${repo}/contents/framework_update.json?ref=main&_t=${Date.now()}`, {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "gensokyo-framework-updater/2.0",
        },
      });
      if (resp.ok) {
        const meta = await resp.json();
        return JSON.parse(base64ToUtf8(String(meta.content || "")));
      }
    } catch {
      // ignore
    }
  }
  return null;
}

export async function readFrameworkManifest(context, repo, token = "", { forceRefresh = false } = {}) {
  const cacheKey = `${repo || "default"}`;
  const now = Date.now();
  const cached = _manifestCache.get(cacheKey);
  if (!forceRefresh && cached && now - cached.ts < MANIFEST_CACHE_TTL_MS && cached.manifest) {
    return { manifest: cached.manifest, sha: null };
  }

  let manifest = null;
  if (isSupabaseConfigured(context)) {
    try {
      manifest = await getLatestFrameworkRelease(context);
    } catch {
      manifest = null;
    }
  }

  // 若数据库尚未迁入历史热更新记录，兜底读取一次 GitHub main 分支静态清单
  if (!manifest && repo) {
    manifest = await fetchLegacyManifestFromGitHub(repo, token);
  }

  if (manifest) {
    _manifestCache.set(cacheKey, { ts: Date.now(), manifest });
    return { manifest, sha: null };
  }
  if (cached && cached.manifest) {
    return { manifest: cached.manifest, sha: null };
  }
  return { manifest: null, sha: null };
}

export async function onRequestGet(context) {
  try {
    const reqUrl = new URL(context.request.url);
    const repo = getEnv(context, "GITHUB_REPO", "Mudskipper99/gensokyo-workshop");
    const token = getReadToken(context);
    const nocache = reqUrl.searchParams.get("nocache") === "1";

    const edgeCache = !nocache ? getUpdateEdgeCache() : null;
    const edgeCacheReq = edgeCache ? buildUpdateEdgeCacheReq(reqUrl) : null;
    if (edgeCache && edgeCacheReq) {
      try {
        const hit = await edgeCache.match(edgeCacheReq);
        if (hit) return hit;
      } catch {
        // ignore cache lookup failure
      }
    }

    const { manifest } = await readFrameworkManifest(context, repo, token, { forceRefresh: nocache });
    if (!manifest || !manifest.version) {
      return jsonResponse({
        ok: true,
        has_release: false,
        version: "",
        changelog: "",
        patch_url: "",
        patch_sha256: "",
        patch_size: 0,
        require_full_package: false,
      });
    }
    const resp = new Response(
      JSON.stringify({
        ok: true,
        has_release: Boolean(manifest.patch_url || manifest.patch_asset_id),
        repo,
        ...manifest,
      }),
      {
        status: 200,
        headers: corsHeaders({
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": nocache ? "no-store" : "public, max-age=120, s-maxage=300, stale-while-revalidate=600",
        }),
      }
    );
    if (edgeCache && edgeCacheReq) {
      try {
        const putPromise = edgeCache.put(edgeCacheReq, resp.clone());
        if (typeof context.waitUntil === "function") {
          context.waitUntil(putPromise);
        } else {
          await putPromise;
        }
      } catch {
        // ignore cache store failure
      }
    }
    return resp;
  } catch (err) {
    return jsonResponse({ ok: false, error: (err && err.message) || String(err) }, 500);
  }
}
