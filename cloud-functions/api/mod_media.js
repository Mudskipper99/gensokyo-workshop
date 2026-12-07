import {
  getEnv,
  jsonResponse,
  optionsResponse,
  verifyModCredential,
} from "../../_lib/auth.js";
import {
  createPublishedRelease,
  deleteReleaseAsset,
  getIndexJson,
  getReleaseByTag,
  putIndexJson,
  uploadReleaseAsset,
} from "../../_lib/github.js";
import {
  extractReleaseTagFromMod,
  isCoverAssetName,
  isManualAssetName,
  normalizeCoverFit,
  safeDecodeHeader,
  validateCoverBuffer,
  validateManualBuffer,
} from "../../_lib/media.js";
import { guardNotPaused } from "../../_lib/service_state.js";

function sanitizeTagPart(str) {
  return String(str || "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32) || "mod";
}

export function onRequestOptions() {
  return optionsResponse();
}

export async function onRequestPost(context) {
  try {
    const pausedResp = await guardNotPaused(context);
    if (pausedResp) return pausedResp;
    const token = getEnv(context, "GITHUB_TOKEN", "");
    const repo = getEnv(context, "GITHUB_REPO", "Mudskipper99/gensokyo-workshop");
    if (!token) {
      return jsonResponse({ ok: false, error: "服务端未配置 GITHUB_TOKEN 环境变量" }, 500);
    }

    const contentType = String(context.request.headers.get("content-type") || "").toLowerCase();

    // JSON 模式：clear / set_fit
    if (contentType.includes("application/json")) {
      let body;
      try {
        body = await context.request.json();
      } catch {
        return jsonResponse({ ok: false, error: "请求体不是合法 JSON" }, 400);
      }

      const modId = String(body.mod_id || "").trim();
      const updateKey = String(body.update_key || "").trim();
      const authorId = String(body.author_id || "").trim();
      const masterKey = String(body.master_key || "").trim();
      const action = String(body.action || "").trim().toLowerCase();
      const kind = String(body.kind || "").trim().toLowerCase();

      if (!modId) {
        return jsonResponse({ ok: false, error: "缺少目标 MOD ID" }, 400);
      }
      if (!updateKey && !(authorId && masterKey)) {
        return jsonResponse({ ok: false, error: "请提供创作者更新码，或作者代号 + 通用更新码" }, 400);
      }
      if (action !== "clear" && action !== "set_fit") {
        return jsonResponse({ ok: false, error: "action 仅支持 clear 或 set_fit" }, 400);
      }
      if (action === "clear" && kind !== "cover" && kind !== "manual") {
        return jsonResponse({ ok: false, error: "clear 操作的 kind 必须为 cover 或 manual" }, 400);
      }

      const { index } = await getIndexJson(repo, token);
      const existing = (index.mods || []).find((m) => m.id === modId);
      if (!existing) {
        return jsonResponse({ ok: false, error: `未找到已上架的 MOD ID: ${modId}` }, 404);
      }
      if (!verifyModCredential(existing, { updateKey, authorId, masterKey })) {
        return jsonResponse({ ok: false, error: "创作者更新码（或通用更新码）校验失败，无权修改他人 MOD" }, 403);
      }

      if (action === "clear") {
        const relTag = extractReleaseTagFromMod(existing);
        if (relTag) {
          try {
            const rel = await getReleaseByTag(repo, token, relTag);
            const oldAssets = (Array.isArray(rel.assets) ? rel.assets : []).filter((a) =>
              kind === "cover" ? isCoverAssetName(a.name) : isManualAssetName(a.name)
            );
            await Promise.all(oldAssets.map((a) => deleteReleaseAsset(repo, token, a.id).catch(() => false)));
          } catch {
            // Release cleanup is best-effort
          }
        }
      }

      let updatedMod = null;
      const nextFit = normalizeCoverFit(body.cover_fit);
      await putIndexJson(
        repo,
        token,
        (idx) => {
          const list = Array.isArray(idx.mods) ? idx.mods : [];
          const target = list.find((m) => m.id === modId);
          if (!target) {
            const err = new Error(`未找到已上架的 MOD ID: ${modId}`);
            err.status = 404;
            throw err;
          }
          if (action === "clear") {
            if (kind === "cover") {
              target.cover_url = "";
            } else {
              target.manual_url = "";
              target.manual_type = "";
              target.manual_filename = "";
              target.manual_size = 0;
            }
          } else {
            target.cover_fit = nextFit;
          }
          target.updated_at = new Date().toISOString();
          updatedMod = { ...target };
          return idx;
        },
        action === "clear" ? `Clear MOD ${kind} (${modId})` : `Set MOD cover_fit (${modId})`
      );

      if (updatedMod) delete updatedMod.update_key_hash;
      return jsonResponse({
        ok: true,
        mod: updatedMod,
        message: action === "clear" ? `已清除 MOD ${kind === "cover" ? "封面图" : "说明书"}` : "封面适应模式已更新",
      });
    }

    // 二进制上传模式：直接覆盖更新封面图或说明书附件
    const reqUrl = new URL(context.request.url);
    const modId = String(
      reqUrl.searchParams.get("mod_id") || safeDecodeHeader(context.request.headers.get("X-Mod-Id"))
    ).trim();
    const kind = String(
      reqUrl.searchParams.get("kind") || safeDecodeHeader(context.request.headers.get("X-Media-Kind"))
    ).trim().toLowerCase();
    const rawFilename =
      reqUrl.searchParams.get("filename") || safeDecodeHeader(context.request.headers.get("X-Filename"));
    const fit = normalizeCoverFit(
      reqUrl.searchParams.get("fit") || safeDecodeHeader(context.request.headers.get("X-Cover-Fit"))
    );

    const updateKey = safeDecodeHeader(context.request.headers.get("X-Update-Key"));
    const authorId = safeDecodeHeader(context.request.headers.get("X-Author-Id"));
    const masterKey = safeDecodeHeader(context.request.headers.get("X-Master-Key"));

    if (!modId) {
      return jsonResponse({ ok: false, error: "缺少目标 MOD ID" }, 400);
    }
    if (kind !== "cover" && kind !== "manual") {
      return jsonResponse({ ok: false, error: "kind 参数必须为 cover 或 manual" }, 400);
    }
    if (!updateKey && !(authorId && masterKey)) {
      return jsonResponse({ ok: false, error: "请提供创作者更新码，或作者代号 + 通用更新码" }, 400);
    }

    let rawBuf;
    try {
      const ab = await context.request.arrayBuffer();
      rawBuf = new Uint8Array(ab);
    } catch (err) {
      return jsonResponse({ ok: false, error: `读取媒体数据失败: ${err.message}` }, 400);
    }

    const check = kind === "cover"
      ? validateCoverBuffer(rawBuf, rawFilename || "cover.webp")
      : validateManualBuffer(rawBuf, rawFilename || "manual.pdf");
    if (!check.ok) {
      return jsonResponse({ ok: false, error: check.error }, 400);
    }

    const { index } = await getIndexJson(repo, token);
    const existing = (index.mods || []).find((m) => m.id === modId);
    if (!existing) {
      return jsonResponse({ ok: false, error: `未找到已上架的 MOD ID: ${modId}` }, 404);
    }
    if (!verifyModCredential(existing, { updateKey, authorId, masterKey })) {
      return jsonResponse({ ok: false, error: "创作者更新码（或通用更新码）校验失败，无权修改他人 MOD" }, 403);
    }

    let targetRelease = null;
    let resolvedMediaTag = extractReleaseTagFromMod(existing);
    if (resolvedMediaTag) {
      try {
        targetRelease = await getReleaseByTag(repo, token, resolvedMediaTag);
      } catch {
        targetRelease = null;
      }
    }
    if (!targetRelease) {
      const shortTs = Date.now().toString(36).slice(-4);
      resolvedMediaTag = `media-${sanitizeTagPart(modId)}-${shortTs}`;
      targetRelease = await createPublishedRelease(repo, token, {
        tagName: resolvedMediaTag,
        name: `[媒体附件] ${existing.title || modId}`,
        body: `MOD ${modId} 封面与说明书托管附件`,
      });
    }

    const existingAssets = Array.isArray(targetRelease.assets) ? targetRelease.assets : [];
    const oldAssets = existingAssets.filter((a) =>
      kind === "cover" ? isCoverAssetName(a.name) : isManualAssetName(a.name)
    );
    await Promise.all(
      oldAssets.map((a) => deleteReleaseAsset(repo, token, a.id).catch(() => false))
    );

    const uploaded = await uploadReleaseAsset(
      repo,
      token,
      targetRelease.upload_url,
      check.assetName,
      check.bytes,
      check.mime,
      45000
    );

    const assetUrl = String(uploaded.browser_download_url || "").trim();
    if (!assetUrl) {
      return jsonResponse({ ok: false, error: "上传 GitHub 附件后未返回下载直链" }, 500);
    }

    let updatedMod = null;
    await putIndexJson(
      repo,
      token,
      (idx) => {
        const list = Array.isArray(idx.mods) ? idx.mods : [];
        const target = list.find((m) => m.id === modId);
        if (!target) {
          const err = new Error(`未找到已上架的 MOD ID: ${modId}`);
          err.status = 404;
          throw err;
        }
        if (resolvedMediaTag) {
          target.media_release_tag = resolvedMediaTag;
        }
        if (kind === "cover") {
          target.cover_url = assetUrl;
          target.cover_fit = fit;
        } else {
          target.manual_url = assetUrl;
          target.manual_type = check.manualType;
          target.manual_filename = check.cleanName;
          target.manual_size = check.size;
        }
        target.updated_at = new Date().toISOString();
        updatedMod = { ...target };
        return idx;
      },
      `Update MOD ${kind} (${modId})`
    );

    if (updatedMod) delete updatedMod.update_key_hash;
    return jsonResponse({
      ok: true,
      kind,
      mod: updatedMod,
      message: kind === "cover" ? "封面图已上传并立即生效！" : "说明书已上传并立即生效！",
    });
  } catch (err) {
    const status = err && err.status >= 400 && err.status < 600 ? err.status : 500;
    return jsonResponse({ ok: false, error: (err && err.message) || String(err) }, status);
  }
}
