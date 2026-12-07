import { corsHeaders, getEnv, getReadToken, jsonResponse, optionsResponse } from "../../../_lib/auth.js";
import { downloadReleaseAsset } from "../../../_lib/github.js";
import { readFrameworkManifest } from "./update.js";

const DEFAULT_MIRRORS = ["https://gh-proxy.com/", "https://ghfast.top/", "https://mirror.ghproxy.com/"];
const UNTAGGED_RELEASE_RE = /\/releases\/download\/untagged-[^/]+\//i;

export function onRequestOptions() {
  return optionsResponse();
}

export async function onRequestGet(context) {
  try {
    const reqUrl = new URL(context.request.url);
    const repo = getEnv(context, "GITHUB_REPO", "Mudskipper99/gensokyo-workshop");
    const token = getReadToken(context);
    const nocache = reqUrl.searchParams.get("nocache") === "1";
    const { manifest } = await readFrameworkManifest(repo, token, { forceRefresh: nocache });
    if (!manifest || (!manifest.patch_url && !manifest.patch_asset_id)) {
      return jsonResponse({ ok: false, error: "当前暂无可下载的框架热更新补丁包" }, 404);
    }

    const directUrl = String(manifest.patch_url || "").trim();
    const isUntaggedBrokenUrl = Boolean(directUrl && UNTAGGED_RELEASE_RE.test(directUrl));
    if (directUrl && !isUntaggedBrokenUrl) {
      const preferDirect = reqUrl.searchParams.get("direct") === "1";
      const redirectTarget =
        directUrl.startsWith("https://github.com/") && !preferDirect
          ? `${DEFAULT_MIRRORS[0]}${directUrl}`
          : directUrl;
      return new Response(null, {
        status: 302,
        headers: corsHeaders({
          Location: redirectTarget,
          "Cache-Control": "public, max-age=300, s-maxage=600",
        }),
      });
    }

    const filename = manifest.patch_filename || `gensokyo_hotfix_${manifest.version || "latest"}.zip`;
    const disp = encodeURIComponent(filename);

    if (token && manifest.patch_asset_id) {
      const buf = await downloadReleaseAsset(repo, token, manifest.patch_asset_id);
      return new Response(buf, {
        status: 200,
        headers: corsHeaders({
          "Content-Type": "application/zip",
          "Content-Disposition": `attachment; filename="hotfix.zip"; filename*=UTF-8''${disp}`,
          "X-Patch-Sha256": manifest.patch_sha256 || "",
          "Cache-Control": isUntaggedBrokenUrl ? "public, max-age=60" : "public, max-age=3600",
        }),
      });
    }

    return jsonResponse({ ok: false, error: "拉取补丁文件失败" }, 502);
  } catch (err) {
    return jsonResponse({ ok: false, error: (err && err.message) || String(err) }, 500);
  }
}
