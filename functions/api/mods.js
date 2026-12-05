import { corsHeaders, getEnv, jsonResponse, optionsResponse } from "../../_lib/auth.js";
import { getCommentsMeta } from "../../_lib/comments.js";
import { getIndexJson } from "../../_lib/github.js";
import { aggregateReleaseDownloads, fetchCachedReleases, getStatsJson, mergeStatsIntoMods } from "../../_lib/stats.js";
import { applyPlatformViewToMod, detectClientPlatform } from "../../_lib/workshop_ops.js";

export function onRequestOptions() {
  return optionsResponse();
}

function parseModTimeMs(m) {
  const raw = String((m && (m.updated_at || m.created_at)) || "").trim();
  const ts = raw ? Date.parse(raw) : 0;
  return Number.isFinite(ts) ? ts : 0;
}

export async function onRequestGet(context) {
  try {
    const reqUrl = new URL(context.request.url);
    const repo = getEnv(context, "GITHUB_REPO", "Mudskipper99/gensokyo-workshop");
    const token = getEnv(context, "GITHUB_TOKEN", "");
    const nocache = reqUrl.searchParams.get("nocache") === "1";
    const platform = detectClientPlatform(context.request, reqUrl);

    const loadIndex = async () => {
      let idx = null;
      if (token) {
        try {
          const res = await getIndexJson(repo, token);
          idx = res.index;
        } catch {
          idx = null;
        }
      }
      if (!idx) {
        try {
          const rawUrl = `https://raw.githubusercontent.com/${repo}/main/index.json?_t=${Date.now()}`;
          const resp = await fetch(rawUrl, {
            headers: {
              "User-Agent": "gensokyo-workshop-node/1.0",
              "Cache-Control": "no-cache",
            },
          });
          if (resp.ok) idx = await resp.json();
        } catch {
          idx = null;
        }
      }
      if (!idx || !Array.isArray(idx.mods)) {
        return { schema_version: 1, updated_at: "", repo, mods: [] };
      }
      return idx;
    };

    const [data, rawReleases, statsRes, commentsMeta] = await Promise.all([
      loadIndex(),
      fetchCachedReleases(repo, token, { forceRefresh: nocache }),
      getStatsJson(repo, token, { forceRefresh: nocache }),
      getCommentsMeta(repo, token, { forceRefresh: nocache }),
    ]);

    const knownIds = data.mods.map((m) => m && m.id).filter(Boolean);
    const finalReleaseDl = aggregateReleaseDownloads(rawReleases, knownIds);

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

    return new Response(
      JSON.stringify({
        ok: true,
        repo,
        client_platform: platform,
        updated_at: data.updated_at || "",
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
        headers: corsHeaders({
          "Content-Type": "application/json; charset=utf-8",
          Vary: "User-Agent",
          "Cache-Control": nocache ? "no-store" : "private, max-age=15",
        }),
      }
    );
  } catch (err) {
    const status = err && err.status >= 400 && err.status < 600 ? err.status : 500;
    return jsonResponse({ ok: false, error: (err && err.message) || String(err) }, status);
  }
}
