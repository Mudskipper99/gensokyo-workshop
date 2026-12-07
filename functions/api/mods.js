import { corsHeaders, getEnv, getReadToken, jsonResponse, optionsResponse } from "../../_lib/auth.js";
import { getCommentsMeta } from "../../_lib/comments.js";
import { getPublicIndexJson } from "../../_lib/github.js";
import { createEmptyStats, getDownloadsSnapshotOrSync, getStatsJson, mergeStatsIntoMods } from "../../_lib/stats.js";
import { getServiceState } from "../../_lib/service_state.js";
import { applyPlatformViewToMod, detectClientPlatform } from "../../_lib/workshop_ops.js";

export function onRequestOptions() {
  return optionsResponse();
}

function parseModTimeMs(m) {
  const raw = String((m && (m.updated_at || m.created_at)) || "").trim();
  const ts = raw ? Date.parse(raw) : 0;
  return Number.isFinite(ts) ? ts : 0;
}

function getEdgeCacheStore() {
  try {
    if (typeof caches !== "undefined" && caches && caches.default) {
      return caches.default;
    }
  } catch {
    // ignore unsupported runtimes
  }
  return null;
}

function buildModsEdgeCacheRequest(reqUrl, platform) {
  const u = new URL(reqUrl.toString());
  u.searchParams.delete("_t");
  u.searchParams.set("_pf", platform);
  return new Request(u.toString(), { method: "GET" });
}

export async function onRequestGet(context) {
  try {
    const reqUrl = new URL(context.request.url);
    const repo = getEnv(context, "GITHUB_REPO", "Mudskipper99/gensokyo-workshop");
    const readToken = getReadToken(context);
    const writeToken = getEnv(context, "GITHUB_TOKEN", "");
    const nocache = reqUrl.searchParams.get("nocache") === "1";
    const platform = detectClientPlatform(context.request, reqUrl);

    const edgeCache = !nocache ? getEdgeCacheStore() : null;
    const edgeCacheReq = edgeCache ? buildModsEdgeCacheRequest(reqUrl, platform) : null;
    if (edgeCache && edgeCacheReq) {
      try {
        const hit = await edgeCache.match(edgeCacheReq);
        if (hit) return hit;
      } catch {
        // ignore cache lookup failure
      }
    }

    const [svcState, indexRes, statsRes, commentsMeta] = await Promise.all([
      getServiceState(context, { forceRefresh: nocache }),
      getPublicIndexJson(repo, readToken, { forceRefresh: nocache }),
      getStatsJson(repo, readToken, { forceRefresh: nocache }).catch(() => ({ stats: createEmptyStats() })),
      getCommentsMeta(repo, readToken, { forceRefresh: nocache }).catch(() => ({ mods: {} })),
    ]);
    const data = (indexRes && indexRes.index) || { schema_version: 1, updated_at: "", repo, mods: [] };
    const knownIds = data.mods.map((m) => m && m.id).filter(Boolean);

    const dlSnapToken = svcState && svcState.paused ? "" : writeToken;
    const dlWaitUntil =
      typeof context.waitUntil === "function" ? (p) => context.waitUntil(p) : null;
    const dlSnapRes = await getDownloadsSnapshotOrSync(repo, dlSnapToken, knownIds, {
      forceRefresh: nocache,
      waitUntil: dlWaitUntil,
    }).catch(() => ({ counts: {} }));
    const finalReleaseDl = (dlSnapRes && dlSnapRes.counts) || {};

    const q = (reqUrl.searchParams.get("q") || "").trim().toLowerCase();
    const category = (reqUrl.searchParams.get("category") || "").trim().toLowerCase();
    const safety = (reqUrl.searchParams.get("safety") || "").trim().toLowerCase();
    const dualOnly = reqUrl.searchParams.get("dual_only") === "1";
    const sortBy = (reqUrl.searchParams.get("sort") || "").trim().toLowerCase();

    const cmtMap = (commentsMeta && commentsMeta.mods) || {};

    let mods = mergeStatsIntoMods(
      data.mods.map((m) => {
        const copy = { ...m };
        delete copy.update_key_hash;
        const cmeta = cmtMap[copy.id] || null;
        copy.comment_count = cmeta ? Math.max(0, Number(cmeta.count || 0) || 0) : 0;
        copy.comments_enabled = cmeta ? Boolean(cmeta.enabled) : true;
        return applyPlatformViewToMod(copy, platform);
      }),
      finalReleaseDl,
      statsRes && statsRes.stats
    );

    if (q) {
      mods = mods.filter((m) => {
        const mobileFn = m.mobile_package && m.mobile_package.filename ? m.mobile_package.filename : "";
        const pcFn = m.pc_package && m.pc_package.filename ? m.pc_package.filename : "";
        const hay = [m.title, m.author, m.description, m.filename, pcFn, mobileFn, ...(m.autoloads || [])]
          .join(" ")
          .toLowerCase();
        return hay.includes(q);
      });
    }
    if (category && category !== "all") {
      mods = mods.filter((m) => String(m.category || "").toLowerCase() === category);
    }
    if (safety === "safe" || safety === "zero_network") {
      mods = mods.filter((m) => m.security_level === "safe" || m.zero_network === true);
    }
    if (dualOnly) {
      mods = mods.filter((m) => Boolean(m.dual_platform));
    }

    if (sortBy === "downloads") {
      mods.sort((a, b) => (b.downloads - a.downloads) || (b.likes - a.likes) || (parseModTimeMs(b) - parseModTimeMs(a)));
    } else if (sortBy === "likes") {
      mods.sort((a, b) => (b.likes - a.likes) || (b.downloads - a.downloads) || (parseModTimeMs(b) - parseModTimeMs(a)));
    } else if (sortBy === "newest") {
      mods.sort((a, b) => parseModTimeMs(b) - parseModTimeMs(a));
    }

    const hasExplicitPlatform = Boolean(
      String(reqUrl.searchParams.get("platform") || reqUrl.searchParams.get("variant") || "").trim()
    );
    const respHeaders = {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": nocache ? "no-store" : "public, max-age=60, s-maxage=180, stale-while-revalidate=300",
    };
    if (!hasExplicitPlatform) {
      respHeaders.Vary = "User-Agent";
    }
    const resp = new Response(
      JSON.stringify({
        ok: true,
        repo,
        client_platform: platform,
        updated_at: data.updated_at || "",
        service_paused: Boolean(svcState && svcState.paused),
        pause_reason: (svcState && svcState.paused && svcState.reason) || "",
        gateway_limits: {
          max_direct_mb: 25,
          chunk_bytes: 750000,
          external_allowed: true,
          max_cover_mb: 2,
          max_manual_mb: 3.5,
        },
        total: mods.length,
        mods,
      }),
      {
        status: 200,
        headers: corsHeaders(respHeaders),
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
    const status = err && err.status >= 400 && err.status < 600 ? err.status : 500;
    return jsonResponse({ ok: false, error: (err && err.message) || String(err) }, status);
  }
}
