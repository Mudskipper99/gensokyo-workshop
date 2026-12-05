import { corsHeaders, getEnv, jsonResponse, optionsResponse } from "../../../_lib/auth.js";
import { base64ToUtf8 } from "../../../_lib/bytes.js";

const API_BASE = "https://api.github.com";

export function onRequestOptions() {
  return optionsResponse();
}

export async function readFrameworkManifest(repo, token) {
  if (token) {
    try {
      const resp = await fetch(`${API_BASE}/repos/${repo}/contents/framework_update.json?ref=main&_t=${Date.now()}`, {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "gensokyo-framework-updater/1.0",
        },
      });
      if (resp.ok) {
        const meta = await resp.json();
        const decoded = base64ToUtf8(String(meta.content || ""));
        return { manifest: JSON.parse(decoded), sha: meta.sha };
      }
      if (resp.status === 404) {
        return { manifest: null, sha: null };
      }
    } catch {
      // fall through to raw
    }
  }

  try {
    const rawResp = await fetch(`https://raw.githubusercontent.com/${repo}/main/framework_update.json?_t=${Date.now()}`, {
      headers: { "User-Agent": "gensokyo-framework-updater/1.0", "Cache-Control": "no-cache" },
    });
    if (rawResp.ok) {
      return { manifest: await rawResp.json(), sha: null };
    }
  } catch {
    // ignore
  }
  return { manifest: null, sha: null };
}

export async function onRequestGet(context) {
  try {
    const repo = getEnv(context, "GITHUB_REPO", "Mudskipper99/gensokyo-workshop");
    const token = getEnv(context, "GITHUB_TOKEN", "");
    const { manifest } = await readFrameworkManifest(repo, token);
    if (!manifest || !manifest.version) {
      return jsonResponse({
        ok: true,
        has_release: false,
        version: "",
        changelog: "",
        patch_url: "",
        patch_sha256: "",
        patch_size: 0,
        require_full_package: false,
      });
    }
    return new Response(
      JSON.stringify({
        ok: true,
        has_release: Boolean(manifest.patch_url || manifest.patch_asset_id),
        repo,
        ...manifest,
      }),
      {
        status: 200,
        headers: corsHeaders({
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        }),
      }
    );
  } catch (err) {
    return jsonResponse({ ok: false, error: (err && err.message) || String(err) }, 500);
  }
}
