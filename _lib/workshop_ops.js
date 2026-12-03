import { bytesToUtf8 } from "./bytes.js";
import {
  deleteGitTag,
  deleteRelease,
  deleteReleaseAsset,
  downloadReleaseAsset,
  putIndexJson,
  updateRelease,
  uploadReleaseAsset,
} from "./github.js";
import { isCoverAssetName, isManualAssetName, normalizeCoverFit } from "./media.js";

function sanitizeTagPart(str) {
  return String(str || "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32) || "v1";
}

export function normalizeDependencies(rawList, indexMods = [], selfModId = "") {
  if (!Array.isArray(rawList)) return [];
  const modsById = new Map();
  if (Array.isArray(indexMods)) {
    for (const m of indexMods) {
      if (m && m.id) modsById.set(String(m.id).trim(), m);
    }
  }
  const cleanSelf = String(selfModId || "").trim();
  const out = [];
  const wsSeen = new Map();
  const extSeen = new Map();

  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    const rawModId = String(item.mod_id || "").trim();
    const isExternal = Boolean(item.external) || !rawModId;
    const required = item.required === undefined ? true : Boolean(item.required);
    const note = String(item.note || "").trim().slice(0, 120);
    const rawAutoloads = Array.isArray(item.autoloads)
      ? item.autoloads.map((x) => String(x || "").trim()).filter(Boolean).slice(0, 8)
      : [];

    if (!isExternal) {
      if (cleanSelf && rawModId === cleanSelf) continue;
      const matched = modsById.get(rawModId);
      const title = String((matched && matched.title) || item.title || "").trim().slice(0, 60);
      if (title.length < 1) continue;
      const autoloads = (matched && Array.isArray(matched.autoloads) && matched.autoloads.length)
        ? matched.autoloads.map((x) => String(x || "").trim()).filter(Boolean).slice(0, 8)
        : rawAutoloads;
      if (wsSeen.has(rawModId)) {
        const prev = wsSeen.get(rawModId);
        prev.required = Boolean(prev.required || required);
        if (!prev.autoloads.length && autoloads.length) prev.autoloads = autoloads;
        if (!prev.note && note) prev.note = note;
        continue;
      }
      if (out.length >= 20) break;
      const obj = {
        mod_id: rawModId,
        title,
        autoloads,
        required,
        external: false,
        note,
      };
      wsSeen.set(rawModId, obj);
      out.push(obj);
    } else {
      const title = String(item.title || "").trim().slice(0, 60);
      if (title.length < 2) continue;
      const key = title.toLowerCase();
      if (extSeen.has(key)) {
        const prev = extSeen.get(key);
        prev.required = Boolean(prev.required || required);
        if (!prev.autoloads.length && rawAutoloads.length) prev.autoloads = rawAutoloads;
        if (!prev.note && note) prev.note = note;
        continue;
      }
      if (out.length >= 20) break;
      const obj = {
        mod_id: "",
        title,
        autoloads: rawAutoloads,
        required,
        external: true,
        note,
      };
      extSeen.set(key, obj);
      out.push(obj);
    }
  }
  return out;
}

export async function readSubmissionFromRelease(repo, token, release, timeoutMs = 8000) {
  const assets = Array.isArray(release.assets) ? release.assets : [];
  const subAsset = assets.find((a) => a.name === "submission.json");
  if (!subAsset) return null;
  const raw = await downloadReleaseAsset(repo, token, subAsset.id, timeoutMs);
  const obj = JSON.parse(bytesToUtf8(raw));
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
  let coverUrl = "";
  let manualUrl = "";
  let manualType = String(submissionObj.pending_manual_type || "").trim().toLowerCase();
  let manualFilename = String(submissionObj.pending_manual_filename || "").trim();
  let manualSize = Math.max(0, Number(submissionObj.pending_manual_size || 0) || 0);
  const coverFit = normalizeCoverFit(submissionObj.cover_fit);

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
    const previewDeps = normalizeDependencies(submissionObj.dependencies, [], modId);
    const depsLine = previewDeps.length
      ? `- 前置依赖：${previewDeps
          .map((d) => `${d.title}[${d.required ? "必需" : "联动"}${d.external ? "/外部" : ""}]`)
          .join("、")}`
      : "";
    const bodyText = [
      `## ${submissionObj.title} (${submissionObj.version})`,
      `- 作者：${submissionObj.author}`,
      `- 分类：${submissionObj.category}`,
      `- 安全评级：${(submissionObj.server_audit && submissionObj.server_audit.badge) || "已审核"}`,
      `- SHA-256：\`${submissionObj.sha256}\``,
      depsLine,
      "",
      submissionObj.description || "",
      submissionObj.changelog ? `\n### 更新说明\n${submissionObj.changelog}` : "",
    ]
      .filter((x, i, arr) => !(x === "" && i > 0 && arr[i - 1] === ""))
      .join("\n");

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

    const pendingCoverName = String(submissionObj.pending_cover_asset || "").trim();
    const coverAsset =
      (pendingCoverName ? pubAssets.find((a) => a.name === pendingCoverName) : null) ||
      pubAssets.find((a) => isCoverAssetName(a.name));
    if (coverAsset && coverAsset.browser_download_url) {
      coverUrl = coverAsset.browser_download_url;
    }

    const pendingManualName = String(submissionObj.pending_manual_asset || "").trim();
    const manualAsset =
      (pendingManualName ? pubAssets.find((a) => a.name === pendingManualName) : null) ||
      pubAssets.find((a) => isManualAssetName(a.name));
    if (manualAsset && manualAsset.browser_download_url) {
      manualUrl = manualAsset.browser_download_url;
      if (!manualType) {
        manualType = String(manualAsset.name || "").toLowerCase().endsWith(".pdf") ? "pdf" : "txt";
      }
      if (!manualFilename) {
        manualFilename = manualAsset.name || "";
      }
      if (!manualSize) {
        manualSize = Math.max(0, Number(manualAsset.size || 0) || 0);
      }
    }
  }

  const audit = submissionObj.server_audit || {};
  const depsProvided = submissionObj.dependencies_provided === true || Array.isArray(submissionObj.dependencies);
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
    media_release_tag: "",
    cover_url: coverUrl,
    cover_fit: coverFit,
    manual_url: manualUrl,
    manual_type: manualUrl ? (manualType || "pdf") : "",
    manual_filename: manualUrl ? manualFilename : "",
    manual_size: manualUrl ? manualSize : 0,
    godot_version: audit.godot_version || "",
    autoloads: Array.isArray(audit.autoloads) ? audit.autoloads : [],
    dependencies: normalizeDependencies(submissionObj.dependencies, [], modId),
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
        if (!newEntry.cover_url && !submissionObj.clear_cover && old.cover_url) {
          newEntry.cover_url = old.cover_url;
          if (!submissionObj.cover_fit_provided && old.cover_fit) {
            newEntry.cover_fit = normalizeCoverFit(old.cover_fit);
          }
          if (old.media_release_tag) {
            newEntry.media_release_tag = old.media_release_tag;
          } else if (old.release_tag) {
            newEntry.media_release_tag = old.release_tag;
          }
        } else if (submissionObj.clear_cover) {
          newEntry.cover_url = "";
        }
        if (!newEntry.manual_url && !submissionObj.clear_manual && old.manual_url) {
          newEntry.manual_url = old.manual_url;
          newEntry.manual_type = old.manual_type || "";
          newEntry.manual_filename = old.manual_filename || "";
          newEntry.manual_size = Math.max(0, Number(old.manual_size || 0) || 0);
          if (!newEntry.media_release_tag) {
            if (old.media_release_tag) newEntry.media_release_tag = old.media_release_tag;
            else if (old.release_tag) newEntry.media_release_tag = old.release_tag;
          }
        } else if (submissionObj.clear_manual) {
          newEntry.manual_url = "";
          newEntry.manual_type = "";
          newEntry.manual_filename = "";
          newEntry.manual_size = 0;
        }
        if (!depsProvided && Array.isArray(old.dependencies)) {
          newEntry.dependencies = normalizeDependencies(old.dependencies, list, modId);
        } else {
          newEntry.dependencies = normalizeDependencies(newEntry.dependencies, list, modId);
        }
        list.splice(existingIdx, 1);
      } else {
        newEntry.dependencies = normalizeDependencies(newEntry.dependencies, list, modId);
      }
      list.unshift(newEntry);
      idx.mods = list;
      return idx;
    },
    `Publish MOD ${submissionObj.title} ${submissionObj.version} (${modId})`
  );

  return newEntry;
}
