import { corsHeaders, getEnv, getReadToken, jsonResponse, optionsResponse } from "../../_lib/auth.js";
import { getPublicIndexJson } from "../../_lib/github.js";
import { detectClientPlatform, hasValidMobilePackage } from "../../_lib/workshop_ops.js";

const DEFAULT_MIRRORS = ["https://gh-proxy.com/", "https://ghfast.top/", "https://mirror.ghproxy.com/"];

export function onRequestOptions() {
  return optionsResponse();
}

export async function onRequestGet(context) {
  const reqUrl = new URL(context.request.url);
  const modId = String(reqUrl.searchParams.get("id") || "").trim();
  const wantMeta = reqUrl.searchParams.get("meta") === "1";
  const nocache = reqUrl.searchParams.get("nocache") === "1";
  if (!modId) {
    return jsonResponse({ ok: false, error: "缺少 id 参数" }, 400);
  }

  const repo = getEnv(context, "GITHUB_REPO", "Mudskipper99/gensokyo-workshop");
  const token = getReadToken(context);
  const res = await getPublicIndexJson(repo, token, { forceRefresh: nocache });
  const indexData = res && res.index;

  const mods = (indexData && indexData.mods) || [];
  let mod = mods.find((m) => m.id === modId);
  if (!mod && !nocache) {
    const freshRes = await getPublicIndexJson(repo, token, { forceRefresh: true });
    mod = ((freshRes && freshRes.index && freshRes.index.mods) || []).find((m) => m.id === modId);
  }
  if (!mod) {
    return jsonResponse({ ok: false, error: `未找到 MOD: ${modId}` }, 404);
  }

  const requestedPlatform = detectClientPlatform(context.request, reqUrl);
  const hasMobile = hasValidMobilePackage(mod);
  const useMobile = requestedPlatform === "mobile" && hasMobile;
  const activeVariant = useMobile ? "mobile" : "pc";
  const targetPkg = useMobile ? mod.mobile_package : mod;

  const directUrl = String((targetPkg && targetPkg.download_url) || "").trim();
  if (!directUrl) {
    return jsonResponse({ ok: false, error: `MOD 缺少下载地址: ${modId}` }, 404);
  }
  const mirrors = directUrl.startsWith("https://github.com/")
    ? [...DEFAULT_MIRRORS.map((p) => `${p}${directUrl}`), directUrl]
    : [directUrl];

  const hasExplicitPlatform = Boolean(
    String(reqUrl.searchParams.get("platform") || reqUrl.searchParams.get("variant") || "").trim()
  );
  if (wantMeta) {
    const metaHeaders = {
      "Cache-Control": nocache ? "no-store" : "public, max-age=30, s-maxage=120",
    };
    if (!hasExplicitPlatform) metaHeaders.Vary = "User-Agent";
    return jsonResponse(
      {
        ok: true,
        mod_id: mod.id,
        title: mod.title,
        version: mod.version,
        variant: activeVariant,
        dual_platform: hasMobile,
        filename: targetPkg.filename || mod.filename,
        size: targetPkg.size || mod.size,
        sha256: targetPkg.sha256 || mod.sha256,
        download_url: directUrl,
        mirrors,
      },
      200,
      metaHeaders
    );
  }

  const preferDirect = reqUrl.searchParams.get("direct") === "1";
  const redirectTarget =
    directUrl.startsWith("https://github.com/") && !preferDirect
      ? `${DEFAULT_MIRRORS[0]}${directUrl}`
      : directUrl;

  const redirHeaders = {
    Location: redirectTarget,
    "X-Mod-Variant": activeVariant,
    "Cache-Control": nocache ? "no-store" : "public, max-age=300, s-maxage=600",
  };
  if (!hasExplicitPlatform) redirHeaders.Vary = "User-Agent";
  return new Response(null, {
    status: 302,
    headers: corsHeaders(redirHeaders),
  });
}
