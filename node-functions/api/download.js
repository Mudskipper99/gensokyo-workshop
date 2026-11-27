import { corsHeaders, getEnv, jsonResponse, optionsResponse } from "../../_lib/auth.js";
import { getIndexJson } from "../../_lib/github.js";

const PROXY_STREAM_LIMIT = 5 * 1024 * 1024;
const DEFAULT_MIRRORS = ["https://ghfast.top/", "https://gh-proxy.com/", "https://mirror.ghproxy.com/"];

export function onRequestOptions() {
  return optionsResponse();
}

export async function onRequestGet(context) {
  const reqUrl = new URL(context.request.url);
  const modId = String(reqUrl.searchParams.get("id") || "").trim();
  const wantMeta = reqUrl.searchParams.get("meta") === "1";
  if (!modId) {
    return jsonResponse({ ok: false, error: "缺少 id 参数" }, 400);
  }

  const repo = getEnv(context, "GITHUB_REPO", "Mudskipper99/gensokyo-workshop");
  const token = getEnv(context, "GITHUB_TOKEN", "");
  let indexData = null;

  try {
    const rawResp = await fetch(`https://raw.githubusercontent.com/${repo}/main/index.json?_t=${Date.now()}`, {
      headers: { "User-Agent": "gensokyo-workshop-dl/1.0" },
    });
    if (rawResp.ok) indexData = await rawResp.json();
  } catch {
    indexData = null;
  }

  if (!indexData && token) {
    const res = await getIndexJson(repo, token);
    indexData = res.index;
  }

  const mods = (indexData && indexData.mods) || [];
  const mod = mods.find((m) => m.id === modId);
  if (!mod) {
    return jsonResponse({ ok: false, error: `未找到 MOD: ${modId}` }, 404);
  }

  const directUrl = String(mod.download_url || "").trim();
  const mirrors = directUrl.startsWith("https://github.com/")
    ? [...DEFAULT_MIRRORS.map((p) => `${p}${directUrl}`), directUrl]
    : [directUrl];

  if (wantMeta) {
    return jsonResponse({
      ok: true,
      mod_id: mod.id,
      title: mod.title,
      version: mod.version,
      filename: mod.filename,
      size: mod.size,
      sha256: mod.sha256,
      download_url: directUrl,
      mirrors,
    });
  }

  const size = Number(mod.size || 0);
  if (size > 0 && size <= PROXY_STREAM_LIMIT && directUrl.startsWith("https://github.com/")) {
    const targets = [directUrl, ...DEFAULT_MIRRORS.map((p) => `${p}${directUrl}`)];
    for (const u of targets) {
      try {
        const upResp = await fetch(u, { headers: { "User-Agent": "gensokyo-workshop-dl/1.0" } });
        if (upResp.ok) {
          const ab = await upResp.arrayBuffer();
          const dispName = encodeURIComponent(mod.filename || "mod.pck");
          return new Response(ab, {
            status: 200,
            headers: corsHeaders({
              "Content-Type": "application/octet-stream",
              "Content-Disposition": `attachment; filename="mod.pck"; filename*=UTF-8''${dispName}`,
              "X-Mod-Sha256": mod.sha256 || "",
              "Cache-Control": "public, max-age=3600",
            }),
          });
        }
      } catch {
        continue;
      }
    }
  }

  return new Response(null, {
    status: 302,
    headers: corsHeaders({
      Location: directUrl,
      "Cache-Control": "no-store",
    }),
  });
}
