import { corsHeaders, getEnv, jsonResponse, optionsResponse } from "../../_lib/auth.js";
import { getIndexJson } from "../../_lib/github.js";
import { guessMediaMime } from "../../_lib/media.js";

const DEFAULT_MIRRORS = ["https://ghfast.top/", "https://gh-proxy.com/", "https://mirror.ghproxy.com/"];
const INDEX_CACHE_TTL_MS = 30 * 1000;
const _indexCache = new Map(); // repo -> { ts, index }

export function resetMediaIndexCache() {
  _indexCache.clear();
}

export function onRequestOptions() {
  return optionsResponse();
}

async function loadIndexCached(repo, token, nocache = false) {
  const now = Date.now();
  const cached = _indexCache.get(repo);
  if (!nocache && cached && now - cached.ts < INDEX_CACHE_TTL_MS) {
    return cached.index;
  }

  let indexData = null;
  if (token) {
    try {
      const res = await getIndexJson(repo, token);
      indexData = res.index;
    } catch {
      indexData = null;
    }
  }
  if (!indexData) {
    try {
      const rawResp = await fetch(`https://raw.githubusercontent.com/${repo}/main/index.json?_t=${now}`, {
        headers: { "User-Agent": "gensokyo-workshop-media/1.0", "Cache-Control": "no-cache" },
      });
      if (rawResp.ok) indexData = await rawResp.json();
    } catch {
      indexData = null;
    }
  }
  if (indexData && Array.isArray(indexData.mods)) {
    _indexCache.set(repo, { ts: now, index: indexData });
    return indexData;
  }
  return (cached && cached.index) || { mods: [] };
}

export async function onRequestGet(context) {
  try {
    const reqUrl = new URL(context.request.url);
    const modId = String(reqUrl.searchParams.get("id") || "").trim();
    const kind = String(reqUrl.searchParams.get("kind") || "cover").trim().toLowerCase();
    const wantDownload = reqUrl.searchParams.get("download") === "1";
    const nocache = reqUrl.searchParams.get("nocache") === "1";

    if (!modId) {
      return jsonResponse({ ok: false, error: "缺少 id 参数" }, 400);
    }
    if (kind !== "cover" && kind !== "manual") {
      return jsonResponse({ ok: false, error: "kind 参数必须为 cover 或 manual" }, 400);
    }

    const repo = getEnv(context, "GITHUB_REPO", "Mudskipper99/gensokyo-workshop");
    const token = getEnv(context, "GITHUB_TOKEN", "");
    const indexData = await loadIndexCached(repo, token, nocache);
    const mods = Array.isArray(indexData.mods) ? indexData.mods : [];
    const mod = mods.find((m) => m.id === modId);
    if (!mod) {
      return jsonResponse({ ok: false, error: `未找到 MOD: ${modId}` }, 404);
    }

    const targetUrl = String(kind === "cover" ? (mod.cover_url || "") : (mod.manual_url || "")).trim();
    if (!targetUrl) {
      return jsonResponse({ ok: false, error: `该 MOD 暂未上传${kind === "cover" ? "封面图" : "说明书"}` }, 404);
    }

    const targets = targetUrl.startsWith("https://github.com/")
      ? [targetUrl, ...DEFAULT_MIRRORS.map((p) => `${p}${targetUrl}`)]
      : [targetUrl];

    const mime = guessMediaMime(targetUrl, kind, mod.manual_type || "");
    const fallbackName = kind === "cover"
      ? `cover.${mime === "image/png" ? "png" : mime === "image/jpeg" ? "jpg" : "webp"}`
      : `manual.${mime === "application/pdf" ? "pdf" : "txt"}`;
    const dispFilename = String((kind === "manual" ? mod.manual_filename : "") || fallbackName)
      .replace(/[\\/:*?"<>|\r\n]+/g, "_")
      .trim() || fallbackName;
    const encName = encodeURIComponent(dispFilename);
    const dispType = wantDownload ? "attachment" : "inline";

    for (const u of targets) {
      try {
        const upResp = await fetch(u, { headers: { "User-Agent": "gensokyo-workshop-media/1.0" } });
        if (!upResp.ok) continue;
        const ab = await upResp.arrayBuffer();
        if (!ab || ab.byteLength === 0) continue;
        return new Response(ab, {
          status: 200,
          headers: corsHeaders({
            "Content-Type": mime,
            "Content-Length": String(ab.byteLength),
            "Content-Disposition": `${dispType}; filename="media"; filename*=UTF-8''${encName}`,
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": nocache ? "no-store" : "public, max-age=86400, s-maxage=86400",
          }),
        });
      } catch {
        continue;
      }
    }

    return jsonResponse({ ok: false, error: "拉取云端媒体附件失败，请稍后重试" }, 502);
  } catch (err) {
    const status = err && err.status >= 400 && err.status < 600 ? err.status : 500;
    return jsonResponse({ ok: false, error: (err && err.message) || String(err) }, status);
  }
}
