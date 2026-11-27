import { checkAdminSecret, getEnv, jsonResponse, optionsResponse, sha256Hex } from "../../../_lib/auth.js";
import { uploadReleaseAsset } from "../../../_lib/github.js";
import { readFrameworkManifest } from "../framework/update.js";

const API_BASE = "https://api.github.com";

export function onRequestOptions() {
  return optionsResponse();
}

export async function onRequestPost(context) {
  try {
    const auth = checkAdminSecret(context);
    if (!auth.ok) {
      return jsonResponse({ ok: false, error: auth.error }, auth.status);
    }

    const token = getEnv(context, "GITHUB_TOKEN", "");
    const repo = getEnv(context, "GITHUB_REPO", "Mudskipper99/gensokyo-workshop");
    if (!token) {
      return jsonResponse({ ok: false, error: "服务端未配置 GITHUB_TOKEN" }, 500);
    }

    const hdrs = context.request.headers;
    const version = decodeURIComponent(hdrs.get("X-Fw-Version") || "").trim();
    const changelog = decodeURIComponent(hdrs.get("X-Fw-Changelog") || "").trim().slice(0, 4000);
    const expectedSha = (hdrs.get("X-Fw-Sha256") || "").trim().toLowerCase();
    const requireFull = (hdrs.get("X-Fw-Require-Full") || "0") === "1";

    if (!version || version.length > 32) {
      return jsonResponse({ ok: false, error: "缺少有效版本号（例如 v1.63）" }, 400);
    }

    const zipBuf = Buffer.from(await context.request.arrayBuffer());
    if (zipBuf.byteLength < 100 || zipBuf.subarray(0, 2).toString("ascii") !== "PK") {
      return jsonResponse({ ok: false, error: "上传的文件不是有效的 .zip 热更新补丁包" }, 400);
    }
    if (zipBuf.byteLength > 4.5 * 1024 * 1024) {
      return jsonResponse({ ok: false, error: "补丁包体积超过 4.5 MB，请确认上传的是热更新补丁包而非完整整合包" }, 400);
    }

    const actualSha = sha256Hex(zipBuf);
    if (expectedSha && expectedSha !== actualSha) {
      return jsonResponse({ ok: false, error: "补丁包 SHA-256 与清单不一致，请检查是否选对了对应版本的补丁" }, 400);
    }

    const safeVer = version.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "latest";
    const shortTs = Date.now().toString(36).slice(-5);
    const tagName = `fw-${safeVer}-${shortTs}`;
    const assetName = `gensokyo_hotfix_${safeVer}.zip`;

    const relResp = await fetch(`${API_BASE}/repos/${repo}/releases`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "gensokyo-framework-releaser/1.0",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        tag_name: tagName,
        target_commitish: "main",
        name: `东方幻想绘卷框架 热更新 ${version}`,
        body: changelog || `热更新补丁 ${version}\nSHA-256: \`${actualSha}\``,
        draft: false,
        prerelease: false,
      }),
    });
    const relText = await relResp.text();
    const relObj = relText ? JSON.parse(relText) : null;
    if (!relResp.ok || !relObj) {
      throw new Error(`创建 GitHub Release 失败: HTTP ${relResp.status} ${(relObj && relObj.message) || relText}`);
    }

    const asset = await uploadReleaseAsset(
      repo,
      token,
      relObj.upload_url,
      assetName,
      zipBuf,
      "application/zip"
    );

    const nextManifest = {
      schema_version: 1,
      version,
      changelog,
      patch_filename: assetName,
      patch_url: asset.browser_download_url,
      patch_asset_id: asset.id,
      patch_sha256: actualSha,
      patch_size: zipBuf.byteLength,
      require_full_package: requireFull,
      published_at: new Date().toISOString(),
    };

    const { sha: existingSha } = await readFrameworkManifest(repo, token);
    const putBody = {
      message: `Release framework hotfix ${version}`,
      content: Buffer.from(JSON.stringify(nextManifest, null, 2) + "\n", "utf8").toString("base64"),
      branch: "main",
    };
    if (existingSha) putBody.sha = existingSha;

    const putResp = await fetch(`${API_BASE}/repos/${repo}/contents/framework_update.json`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "gensokyo-framework-releaser/1.0",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(putBody),
    });
    if (!putResp.ok) {
      const errTxt = await putResp.text();
      throw new Error(`写入 framework_update.json 失败: HTTP ${putResp.status} ${errTxt}`);
    }

    return jsonResponse({
      ok: true,
      manifest: nextManifest,
      message: `框架热更新 ${version} 已正式发布！所有旧版玩家启动即可收到更新推送。`,
    });
  } catch (err) {
    const status = err && err.status >= 400 && err.status < 600 ? err.status : 500;
    return jsonResponse({ ok: false, error: (err && err.message) || String(err) }, status);
  }
}
