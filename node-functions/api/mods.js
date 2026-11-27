import { corsHeaders, getEnv, jsonResponse, optionsResponse } from "../_lib/auth.js";
import { getIndexJson } from "../_lib/github.js";

export function onRequestOptions() {
  return optionsResponse();
}

export async function onRequestGet(context) {
  try {
    const reqUrl = new URL(context.request.url);
    const repo = getEnv(context, "GITHUB_REPO", "Mudskipper99/gensokyo-workshop");
    const token = getEnv(context, "GITHUB_TOKEN", "");
    const nocache = reqUrl.searchParams.get("nocache") === "1";

    let data = null;
    if (nocache && token) {
      try {
        const res = await getIndexJson(repo, token);
        data = res.index;
      } catch {
        data = null;
      }
    }

    if (!data) {
      try {
        const rawUrl = `https://raw.githubusercontent.com/${repo}/main/index.json?_t=${Date.now()}`;
        const resp = await fetch(rawUrl, {
          headers: {
            "User-Agent": "gensokyo-workshop-node/1.0",
            "Cache-Control": "no-cache",
          },
        });
        if (resp.ok) {
          data = await resp.json();
        }
      } catch {
        data = null;
      }
    }

    if (!data && token) {
      const res = await getIndexJson(repo, token);
      data = res.index;
    }

    if (!data || !Array.isArray(data.mods)) {
      data = { schema_version: 1, updated_at: "", repo, mods: [] };
    }

    const q = (reqUrl.searchParams.get("q") || "").trim().toLowerCase();
    const category = (reqUrl.searchParams.get("category") || "").trim().toLowerCase();
    const safety = (reqUrl.searchParams.get("safety") || "").trim().toLowerCase();

    let mods = data.mods.map((m) => {
      const copy = { ...m };
      delete copy.update_key_hash;
      return copy;
    });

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

    return new Response(
      JSON.stringify({
        ok: true,
        repo,
        updated_at: data.updated_at || "",
        gateway_limits: {
          max_direct_mb: 25,
          chunk_bytes: 3500000,
          external_allowed: true,
        },
        total: mods.length,
        mods,
      }),
      {
        status: 200,
        headers: corsHeaders({
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": nocache ? "no-store" : "public, max-age=15",
        }),
      }
    );
  } catch (err) {
    const status = err && err.status >= 400 && err.status < 600 ? err.status : 500;
    return jsonResponse({ ok: false, error: (err && err.message) || String(err) }, status);
  }
}
