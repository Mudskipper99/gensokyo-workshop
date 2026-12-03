import { corsHeaders, getEnv, jsonResponse, optionsResponse } from "../../_lib/auth.js";
import { getIndexJson } from "../../_lib/github.js";

const DEFAULT_MIRRORS = ["https://gh-proxy.com/", "https://ghfast.top/", "https://mirror.ghproxy.com/"];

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
  if (!directUrl) {
    return jsonResponse({ ok: false, error: `MOD 缺少下载地址: ${modId}` }, 404);
  }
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

  const preferDirect = reqUrl.searchParams.get("direct") === "1";
  const redirectTarget =
    directUrl.startsWith("https://github.com/") && !preferDirect
      ? `${DEFAULT_MIRRORS[0]}${directUrl}`
      : directUrl;

  return new Response(null, {
    status: 302,
    headers: corsHeaders({
      Location: redirectTarget,
      "Cache-Control": "public, max-age=300",
    }),
  });
}
