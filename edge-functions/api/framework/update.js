import { corsHeaders, getEnv, getReadToken, jsonResponse, optionsResponse } from "../../../_lib/auth.js";
import { base64ToUtf8 } from "../../../_lib/bytes.js";

const API_BASE = "https://api.github.com";
const MANIFEST_CACHE_TTL_MS = 180 * 1000;
const _manifestCache = new Map(); // repo -> { ts, manifest }
const _manifestInflight = new Map(); // `${repo}::${forceRefresh}` -> Promise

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
  _manifestInflight.clear();
}

export function onRequestOptions() {
  return optionsResponse();
}

async function fetchManifestFromApi(repo, token) {
  const resp = await fetch(`${API_BASE}/repos/${repo}/contents/framework_update.json?ref=main&_t=${Date.now()}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "gensokyo-framework-updater/1.0",
    },
  });
  if (resp.ok) {
    const meta = await resp.json();
    const decoded = base64ToUtf8(String(meta.content || ""));
    return { ok: true, manifest: JSON.parse(decoded), sha: meta.sha || null, status: 200 };
  }
  if (resp.status === 404) {
    return { ok: true, manifest: null, sha: null, status: 404 };
  }
  return { ok: false, manifest: null, sha: null, status: resp.status };
}

export async function readFrameworkManifest(repo, token, { requireSha = false, forceRefresh = false } = {}) {
  if (requireSha) {
    if (token) {
      try {
        const res = await fetchManifestFromApi(repo, token);
        if (res.ok) {
          if (res.manifest) {
            _manifestCache.set(repo, { ts: Date.now(), manifest: JSON.parse(JSON.stringify(res.manifest)) });
          }
          return { manifest: res.manifest, sha: res.sha };
        }
      } catch {
        // fall through to raw
      }
    }
    try {
      const rawResp = await fetch(`https://raw.githubusercontent.com/${repo}/main/framework_update.json?_t=${Date.now()}`, {
        headers: { "User-Agent": "gensokyo-framework-updater/1.0", "Cache-Control": "no-cache" },
      });
      if (rawResp.ok) {
        return { manifest: await rawResp.json(), sha: null };
      }
    } catch {
      // ignore
    }
    return { manifest: null, sha: null };
  }

  const now = Date.now();
  const cached = _manifestCache.get(repo);
  if (!forceRefresh && cached && now - cached.ts < MANIFEST_CACHE_TTL_MS && cached.manifest) {
    return { manifest: cached.manifest, sha: null };
  }

  const inflightKey = `${repo}::${forceRefresh ? "1" : "0"}`;
  if (_manifestInflight.has(inflightKey)) {
    const shared = await _manifestInflight.get(inflightKey);
    return { manifest: shared.manifest || null, sha: shared.sha || null };
  }

  const job = (async () => {
    const fetchRaw = async (bustCache) => {
      const rawUrl = bustCache
        ? `https://raw.githubusercontent.com/${repo}/main/framework_update.json?_t=${Date.now()}`
        : `https://raw.githubusercontent.com/${repo}/main/framework_update.json`;
      const rawResp = await fetch(rawUrl, {
        headers: {
          "User-Agent": "gensokyo-framework-updater/1.0",
          ...(bustCache ? { "Cache-Control": "no-cache" } : {}),
        },
      });
      if (rawResp.ok) {
        return { ok: true, manifest: await rawResp.json(), status: 200 };
      }
      return { ok: false, manifest: null, status: rawResp.status };
    };

    let manifest = null;
    if (!forceRefresh) {
      try {
        const rawRes = await fetchRaw(false);
        if (rawRes.ok) manifest = rawRes.manifest;
      } catch {
        manifest = null;
      }
      if (!manifest && token) {
        try {
          const apiRes = await fetchManifestFromApi(repo, token);
          if (apiRes.ok) manifest = apiRes.manifest;
        } catch {
          manifest = null;
        }
      }
    } else {
      if (token) {
        try {
          const apiRes = await fetchManifestFromApi(repo, token);
          if (apiRes.ok) manifest = apiRes.manifest;
        } catch {
          manifest = null;
        }
      }
      if (!manifest) {
        try {
          const rawRes = await fetchRaw(true);
          if (rawRes.ok) manifest = rawRes.manifest;
        } catch {
          manifest = null;
        }
      }
    }

    if (manifest) {
      _manifestCache.set(repo, { ts: Date.now(), manifest });
      return { manifest, sha: null };
    }
    if (cached && cached.manifest) {
      return { manifest: cached.manifest, sha: null };
    }
    return { manifest: null, sha: null };
  })();

  _manifestInflight.set(inflightKey, job);
  try {
    const res = await job;
    return { manifest: res.manifest || null, sha: null };
  } finally {
    _manifestInflight.delete(inflightKey);
  }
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

    const { manifest } = await readFrameworkManifest(repo, token, { forceRefresh: nocache });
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
