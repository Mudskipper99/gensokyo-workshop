import { corsHeaders, getEnv, jsonResponse, optionsResponse } from "../../../_lib/auth.js";
import { downloadReleaseAsset } from "../../../_lib/github.js";
import { readFrameworkManifest } from "./update.js";

const DEFAULT_MIRRORS = ["https://ghfast.top/", "https://gh-proxy.com/", "https://mirror.ghproxy.com/"];

export function onRequestOptions() {
  return optionsResponse();
}

export async function onRequestGet(context) {
  try {
    const repo = getEnv(context, "GITHUB_REPO", "Mudskipper99/gensokyo-workshop");
    const token = getEnv(context, "GITHUB_TOKEN", "");
    const { manifest } = await readFrameworkManifest(repo, token);
    if (!manifest || (!manifest.patch_url && !manifest.patch_asset_id)) {
      return jsonResponse({ ok: false, error: "当前暂无可下载的框架热更新补丁包" }, 404);
    }

    const filename = manifest.patch_filename || `gensokyo_hotfix_${manifest.version || "latest"}.zip`;
    const disp = encodeURIComponent(filename);

    if (token && manifest.patch_asset_id) {
      try {
        const buf = await downloadReleaseAsset(repo, token, manifest.patch_asset_id);
        return new Response(buf, {
          status: 200,
          headers: corsHeaders({
            "Content-Type": "application/zip",
            "Content-Disposition": `attachment; filename="hotfix.zip"; filename*=UTF-8''${disp}`,
            "X-Patch-Sha256": manifest.patch_sha256 || "",
            "Cache-Control": "public, max-age=3600",
          }),
        });
      } catch {
        // fall through to URL mirrors
      }
    }

    const directUrl = String(manifest.patch_url || "").trim();
    const candidates = directUrl.startsWith("https://github.com/")
      ? [directUrl, ...DEFAULT_MIRRORS.map((p) => `${p}${directUrl}`)]
      : [directUrl];

    for (const u of candidates) {
      if (!u) continue;
      try {
        const resp = await fetch(u, { headers: { "User-Agent": "gensokyo-framework-patch/1.0" } });
        if (resp.ok) {
          const ab = await resp.arrayBuffer();
          return new Response(ab, {
            status: 200,
            headers: corsHeaders({
              "Content-Type": "application/zip",
              "Content-Disposition": `attachment; filename="hotfix.zip"; filename*=UTF-8''${disp}`,
              "X-Patch-Sha256": manifest.patch_sha256 || "",
              "Cache-Control": "public, max-age=3600",
            }),
          });
        }
      } catch {
        continue;
      }
    }

    return jsonResponse({ ok: false, error: "拉取补丁文件失败" }, 502);
  } catch (err) {
    return jsonResponse({ ok: false, error: (err && err.message) || String(err) }, 500);
  }
}
