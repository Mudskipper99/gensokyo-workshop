import { corsHeaders, jsonResponse, optionsResponse } from "../../_lib/auth.js";
import { getModById } from "../../_lib/db.js";
import { incrementModDownloads } from "../../_lib/stats.js";
import { resolveDownloadTargets } from "../../_lib/storage.js";
import { detectClientPlatform, hasValidMobilePackage } from "../../_lib/workshop_ops.js";

export function onRequestOptions() {
  return optionsResponse();
}

export async function onRequestGet(context) {
  try {
    const reqUrl = new URL(context.request.url);
    const modId = String(reqUrl.searchParams.get("id") || "").trim();
    const wantMeta = reqUrl.searchParams.get("meta") === "1";
    const nocache = reqUrl.searchParams.get("nocache") === "1";
    if (!modId) {
      return jsonResponse({ ok: false, error: "缺少 id 参数" }, 400);
    }

    const mod = await getModById(context, modId);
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

    const preferDirect = reqUrl.searchParams.get("direct") === "1";
    const { primary: redirectTarget, mirrors } = resolveDownloadTargets(directUrl, { preferDirect });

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

    // 实际触发下载时原子递增下载量（不阻塞失败，彻底告别 600 Release 统计截断）
    const incJob = incrementModDownloads(context, mod.id, 1).catch(() => 0);
    if (typeof context.waitUntil === "function") {
      try {
        context.waitUntil(incJob);
      } catch {
        // ignore waitUntil failure
      }
    } else {
      await incJob;
    }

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
  } catch (err) {
    const status = err && err.status >= 400 && err.status < 600 ? err.status : 500;
    return jsonResponse({ ok: false, error: (err && err.message) || String(err) }, status);
  }
}
