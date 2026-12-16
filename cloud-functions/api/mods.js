import { corsHeaders, getEnv, jsonResponse, optionsResponse } from "../../_lib/auth.js";
import { listAllMods, stripPrivateModFields } from "../../_lib/db.js";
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

    const [svcState, modsRes] = await Promise.all([
      getServiceState(context, { forceRefresh: nocache }),
      listAllMods(context, { forceRefresh: nocache }),
    ]);

    const rawMods = Array.isArray(modsRes && modsRes.mods) ? modsRes.mods : [];
    const updatedAt = (modsRes && modsRes.updatedAt) || "";

    const q = (reqUrl.searchParams.get("q") || "").trim().toLowerCase();
    const category = (reqUrl.searchParams.get("category") || "").trim().toLowerCase();
    const safety = (reqUrl.searchParams.get("safety") || "").trim().toLowerCase();
    const dualOnly = reqUrl.searchParams.get("dual_only") === "1";
    const sortBy = (reqUrl.searchParams.get("sort") || "").trim().toLowerCase();

    let mods = rawMods.map((m) => applyPlatformViewToMod(stripPrivateModFields(m), platform));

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
      mods.sort(
        (a, b) => (b.downloads - a.downloads) || (b.likes - a.likes) || (parseModTimeMs(b) - parseModTimeMs(a))
      );
    } else if (sortBy === "likes") {
      mods.sort(
        (a, b) => (b.likes - a.likes) || (b.downloads - a.downloads) || (parseModTimeMs(b) - parseModTimeMs(a))
      );
    } else if (sortBy === "newest") {
      mods.sort((a, b) => parseModTimeMs(b) - parseModTimeMs(a));
    }

    const total = mods.length;

    // 可选分页参数（不传时 100% 保持老客户端全量返回兼容）
    const limitRaw = reqUrl.searchParams.get("limit");
    const pageRaw = reqUrl.searchParams.get("page");
    let pageMeta = null;
    if (limitRaw !== null || pageRaw !== null) {
      const limit = Math.max(1, Math.min(200, parseInt(limitRaw || "50", 10) || 50));
      const page = Math.max(1, parseInt(pageRaw || "1", 10) || 1);
      const start = (page - 1) * limit;
      mods = mods.slice(start, start + limit);
      pageMeta = { page, limit, has_more: start + mods.length < total };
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
    const payload = {
      ok: true,
      repo,
      client_platform: platform,
      updated_at: updatedAt,
      service_paused: Boolean(svcState && svcState.paused),
      pause_reason: (svcState && svcState.paused && svcState.reason) || "",
      gateway_limits: {
        max_direct_mb: 25,
        chunk_bytes: 750000,
        external_allowed: true,
        max_cover_mb: 2,
        max_manual_mb: 3.5,
      },
      total,
      ...(pageMeta || {}),
      mods,
    };
    const resp = new Response(JSON.stringify(payload), {
      status: 200,
      headers: corsHeaders(respHeaders),
    });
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
