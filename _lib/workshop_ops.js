import {
  deleteGitTag,
  deleteRelease,
  deleteReleaseAsset,
  downloadReleaseAsset,
  putIndexJson,
  updateRelease,
  uploadReleaseAsset,
} from "./github.js";

function sanitizeTagPart(str) {
  return String(str || "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32) || "v1";
}

export async function readSubmissionFromRelease(repo, token, release) {
  const assets = Array.isArray(release.assets) ? release.assets : [];
  const subAsset = assets.find((a) => a.name === "submission.json");
  if (!subAsset) return null;
  const raw = await downloadReleaseAsset(repo, token, subAsset.id);
  const obj = JSON.parse(raw.toString("utf8"));
  obj._release_id = release.id;
  obj._submission_asset_id = subAsset.id;
  return obj;
}

export async function saveSubmissionToRelease(repo, token, release, submissionObj) {
  const assets = Array.isArray(release.assets) ? release.assets : [];
  for (const a of assets) {
    if (a.name === "submission.json") {
      await deleteReleaseAsset(repo, token, a.id);
    }
  }
  const uploaded = await uploadReleaseAsset(
    repo,
    token,
    release.upload_url,
    "submission.json",
    JSON.stringify(submissionObj, null, 2),
    "application/json"
  );
  return uploaded;
}

export function findPckAsset(assets, submissionObj = {}) {
  const list = Array.isArray(assets) ? assets : [];
  const candidates = [submissionObj.asset_name, submissionObj.filename]
    .map((x) => String(x || "").trim())
    .filter(Boolean);
  for (const name of candidates) {
    const exact = list.find((a) => a.name === name);
    if (exact) return exact;
  }
  return (
    list.find(
      (a) =>
        a.name &&
        a.name.toLowerCase().endsWith(".pck") &&
        !a.name.startsWith("__part_")
    ) || null
  );
}

export function makeSafeReleaseAssetName(modId, origFilename) {
  const base = String(origFilename || "").trim();
  if (/^[A-Za-z0-9._-]+$/.test(base) && base.toLowerCase().endsWith(".pck")) {
    return base;
  }
  const safeId = sanitizeTagPart(modId || "mod");
  return `${safeId}.pck`;
}

export async function publishSubmissionRelease(repo, token, release, submissionObj, reviewerNote = "") {
  const modId = submissionObj.mod_id;
  const nowIso = new Date().toISOString();
  let downloadUrl = "";
  let releaseTag = "";
  let releaseUrl = "";

  if (submissionObj.mode === "external") {
    downloadUrl = String(submissionObj.external_url || "").trim();
    if (!downloadUrl.startsWith("https://")) {
      throw new Error("外链投稿下载地址必须为 https://");
    }
    if (release && release.id) {
      await deleteRelease(repo, token, release.id);
      if (release.tag_name) {
        await deleteGitTag(repo, token, release.tag_name).catch(() => {});
      }
    }
  } else {
    const assets = Array.isArray(release.assets) ? release.assets : [];
    const pckAsset = findPckAsset(assets, submissionObj);
    if (!pckAsset) {
      throw new Error(`Draft Release 中未找到目标 .pck 资产 (期望: ${submissionObj.filename || "mod.pck"})`);
    }
    const garbageAssets = assets.filter(
      (a) => a.name === "submission.json" || (a.name && a.name.startsWith("__part_"))
    );
    await Promise.all(
      garbageAssets.map((a) => deleteReleaseAsset(repo, token, a.id).catch(() => false))
    );
    const shortTs = Date.now().toString(36).slice(-5);
    releaseTag = `mod-${sanitizeTagPart(modId)}-${sanitizeTagPart(submissionObj.version)}-${shortTs}`;
    const bodyText = [
      `## ${submissionObj.title} (${submissionObj.version})`,
      `- 作者：${submissionObj.author}`,
      `- 分类：${submissionObj.category}`,
      `- 安全评级：${(submissionObj.server_audit && submissionObj.server_audit.badge) || "已审核"}`,
      `- SHA-256：\`${submissionObj.sha256}\``,
      "",
      submissionObj.description || "",
      submissionObj.changelog ? `\n### 更新说明\n${submissionObj.changelog}` : "",
    ].join("\n");

    const publishedRel = await updateRelease(repo, token, release.id, {
      tag_name: releaseTag,
      name: `${submissionObj.title} ${submissionObj.version}`,
      body: bodyText,
      draft: false,
      prerelease: false,
    });
    const pubAssets = Array.isArray(publishedRel.assets) ? publishedRel.assets : [];
    const pubPck = findPckAsset(pubAssets, submissionObj) || pckAsset;
    downloadUrl = pubPck.browser_download_url;
    releaseUrl = publishedRel.html_url || "";
  }

  const audit = submissionObj.server_audit || {};
  const newEntry = {
    id: modId,
    title: submissionObj.title,
    version: submissionObj.version,
    author: submissionObj.author,
    category: submissionObj.category || "gameplay",
    description: submissionObj.description || "",
    changelog: submissionObj.changelog || "",
    filename: submissionObj.filename,
    size: Number(submissionObj.size || 0),
    sha256: String(submissionObj.sha256 || "").toLowerCase(),
    mode: submissionObj.mode || "direct",
    download_url: downloadUrl,
    release_url: releaseUrl,
    release_tag: releaseTag,
    godot_version: audit.godot_version || "",
    autoloads: Array.isArray(audit.autoloads) ? audit.autoloads : [],
    security_level: audit.level || "warn",
    security_badge: audit.badge || "🟡 待复核",
    zero_network: Boolean(audit.zero_network),
    capabilities: Array.isArray(audit.capabilities) ? audit.capabilities : [],
    audit_summary: audit.summary || "",
    update_key_hash: submissionObj.update_key_hash || "",
    key_scheme: submissionObj.key_scheme || "legacy",
    author_id: submissionObj.author_id || "",
    reviewer_note: reviewerNote || "",
    created_at: submissionObj.created_at || nowIso,
    updated_at: nowIso,
  };

  await putIndexJson(
    repo,
    token,
    (idx) => {
      const list = Array.isArray(idx.mods) ? idx.mods : [];
      const existingIdx = list.findIndex((m) => m.id === modId);
      if (existingIdx >= 0) {
        const old = list[existingIdx];
        newEntry.created_at = old.created_at || nowIso;
        if (!newEntry.update_key_hash && old.update_key_hash) {
          newEntry.update_key_hash = old.update_key_hash;
        }
        if ((!submissionObj.key_scheme || submissionObj.key_scheme === "legacy") && old.key_scheme) {
          newEntry.key_scheme = old.key_scheme;
        }
        if (!newEntry.author_id && old.author_id) {
          newEntry.author_id = old.author_id;
        }
        if (!newEntry.description && old.description) {
          newEntry.description = String(old.description).trim().slice(0, 4000);
        }
        list.splice(existingIdx, 1);
      }
      list.unshift(newEntry);
      idx.mods = list;
      return idx;
    },
    `Publish MOD ${submissionObj.title} ${submissionObj.version} (${modId})`
  );

  return newEntry;
}
