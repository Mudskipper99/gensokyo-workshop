import { corsHeaders, getEnv, jsonResponse, optionsResponse } from "../../_lib/auth.js";
import { getIndexJson } from "../../_lib/github.js";
import { getReleaseDownloadCounts, getStatsJson, mergeStatsIntoMods } from "../../_lib/stats.js";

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

    const [data, releaseDownloads, statsRes] = await Promise.all([
      loadIndex(),
      getReleaseDownloadCounts(repo, token, { forceRefresh: nocache }),
      getStatsJson(repo, token, { forceRefresh: nocache }),
    ]);

    const q = (reqUrl.searchParams.get("q") || "").trim().toLowerCase();
    const category = (reqUrl.searchParams.get("category") || "").trim().toLowerCase();
    const safety = (reqUrl.searchParams.get("safety") || "").trim().toLowerCase();
    const sortBy = (reqUrl.searchParams.get("sort") || "").trim().toLowerCase();

    let mods = mergeStatsIntoMods(
      data.mods.map((m) => {
        const copy = { ...m };
        delete copy.update_key_hash;
        return copy;
      }),
      releaseDownloads,
      statsRes && statsRes.stats
    );

    if (q) {
      mods = mods.filter((m) => {
        const hay = [m.title, m.author, m.description, m.filename, ...(m.autoloads || [])]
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
        updated_at: data.updated_at || "",
        gateway_limits: {
          max_direct_mb: 25,
          chunk_bytes: 3500000,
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
          "Cache-Control": nocache ? "no-store" : "public, max-age=20, s-maxage=45",
        }),
      }
    );
  } catch (err) {
    const status = err && err.status >= 400 && err.status < 600 ? err.status : 500;
    return jsonResponse({ ok: false, error: (err && err.message) || String(err) }, status);
  }
}
