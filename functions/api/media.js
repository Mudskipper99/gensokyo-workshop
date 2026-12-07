import { corsHeaders, getEnv, getReadToken, jsonResponse, optionsResponse } from "../../_lib/auth.js";
import { clearGithubIndexCacheForTest, getPublicIndexJson } from "../../_lib/github.js";
import { guessMediaMime } from "../../_lib/media.js";

const DEFAULT_MIRRORS = ["https://gh-proxy.com/", "https://ghfast.top/", "https://mirror.ghproxy.com/"];

function getMediaEdgeCache() {
  try {
    if (typeof caches !== "undefined" && caches && caches.default) {
      return caches.default;
    }
  } catch {
    // ignore unsupported runtimes
  }
  return null;
}

function buildMediaEdgeCacheReq(reqUrl) {
  const u = new URL(reqUrl.toString());
  u.searchParams.delete("_t");
  return new Request(u.toString(), { method: "GET" });
}

export function resetMediaIndexCache() {
  clearGithubIndexCacheForTest();
}

export function onRequestOptions() {
  return optionsResponse();
}

export async function onRequestGet(context) {
  try {
    const reqUrl = new URL(context.request.url);
    const modId = String(reqUrl.searchParams.get("id") || "").trim();
    const kind = String(reqUrl.searchParams.get("kind") || "cover").trim().toLowerCase();
    const wantDownload = reqUrl.searchParams.get("download") === "1";
    const wantProxy = reqUrl.searchParams.get("proxy") === "1";
    const preferDirect = reqUrl.searchParams.get("direct") === "1";
    const nocache = reqUrl.searchParams.get("nocache") === "1";

    if (!modId) {
      return jsonResponse({ ok: false, error: "缺少 id 参数" }, 400);
    }
    if (kind !== "cover" && kind !== "manual") {
      return jsonResponse({ ok: false, error: "kind 参数必须为 cover 或 manual" }, 400);
    }

    const useRedirect = !wantProxy && (kind === "cover" || wantDownload);
    const edgeCache = !nocache ? getMediaEdgeCache() : null;
    const edgeCacheReq = edgeCache && useRedirect ? buildMediaEdgeCacheReq(reqUrl) : null;
    if (edgeCache && edgeCacheReq) {
      try {
        const hit = await edgeCache.match(edgeCacheReq);
        if (hit) return hit;
      } catch {
        // ignore cache lookup failure
      }
    }

    const repo = getEnv(context, "GITHUB_REPO", "Mudskipper99/gensokyo-workshop");
    const token = getReadToken(context);
    const idxRes = await getPublicIndexJson(repo, token, { forceRefresh: nocache });
    let mods = Array.isArray(idxRes && idxRes.index && idxRes.index.mods) ? idxRes.index.mods : [];
    let mod = mods.find((m) => m.id === modId);
    if (!mod && !nocache) {
      const freshRes = await getPublicIndexJson(repo, token, { forceRefresh: true });
      mods = Array.isArray(freshRes && freshRes.index && freshRes.index.mods) ? freshRes.index.mods : [];
      mod = mods.find((m) => m.id === modId);
    }
    if (!mod) {
      return jsonResponse({ ok: false, error: `未找到 MOD: ${modId}` }, 404);
    }

    const targetUrl = String(kind === "cover" ? (mod.cover_url || "") : (mod.manual_url || "")).trim();
    if (!targetUrl) {
      return jsonResponse({ ok: false, error: `该 MOD 暂未上传${kind === "cover" ? "封面图" : "说明书"}` }, 404);
    }

    if (useRedirect) {
      const redirectTarget =
        targetUrl.startsWith("https://github.com/") && !preferDirect
          ? `${DEFAULT_MIRRORS[0]}${targetUrl}`
          : targetUrl;
      const resp = new Response(null, {
        status: 302,
        headers: corsHeaders({
          Location: redirectTarget,
          "Cache-Control": nocache ? "no-store" : "public, max-age=86400, s-maxage=86400",
        }),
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
    }

    const targets = targetUrl.startsWith("https://github.com/")
      ? (preferDirect
        ? [targetUrl, ...DEFAULT_MIRRORS.map((p) => `${p}${targetUrl}`)]
        : [...DEFAULT_MIRRORS.map((p) => `${p}${targetUrl}`), targetUrl])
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
        const respHeaders = {
          "Content-Type": mime,
          "Content-Disposition": `${dispType}; filename="media"; filename*=UTF-8''${encName}`,
          "X-Content-Type-Options": "nosniff",
          "Cache-Control": nocache ? "no-store" : "public, max-age=86400, s-maxage=86400",
        };
        if (upResp.body) {
          const upLen = upResp.headers && typeof upResp.headers.get === "function" ? upResp.headers.get("content-length") : "";
          if (upLen) {
            respHeaders["Content-Length"] = String(upLen);
          }
          return new Response(upResp.body, {
            status: 200,
            headers: corsHeaders(respHeaders),
          });
        }
        const ab = await upResp.arrayBuffer();
        if (!ab || ab.byteLength === 0) continue;
        respHeaders["Content-Length"] = String(ab.byteLength);
        return new Response(ab, {
          status: 200,
          headers: corsHeaders(respHeaders),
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
