import { bytesToUtf8 } from "./bytes.js";
import {
  getModById,
  getModsByIds,
  getSubmissionById,
  getSubmissionByReleaseId,
  updateSubmissionStatus,
  upsertModRecord,
  upsertSubmissionRecord,
} from "./db.js";
import { isCoverAssetName, isManualAssetName, normalizeCoverFit } from "./media.js";
import {
  deleteBinaryAsset,
  deleteStagingContainer,
  downloadBinaryAsset,
  publishStagingContainer,
} from "./storage.js";

function sanitizeTagPart(str) {
  return String(str || "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32) || "v1";
}

export function isMobilePckAssetName(name) {
  return /^mobile__[^/]+\.pck$/i.test(String(name || "").trim());
}

export function makeSafeMobileAssetName(modId, _origFilename = "") {
  const safeId = sanitizeTagPart(modId || "mod");
  const shortTs = Date.now().toString(36).slice(-4);
  return `mobile__${safeId}_${shortTs}.pck`;
}

export function hasValidMobilePackage(mod) {
  return Boolean(
    mod &&
      mod.mobile_package &&
      typeof mod.mobile_package === "object" &&
      String(mod.mobile_package.download_url || "").trim()
  );
}

export function detectClientPlatform(request, reqUrl = null) {
  try {
    const urlObj = reqUrl || new URL(request.url);
    const pParam = String(
      urlObj.searchParams.get("platform") || urlObj.searchParams.get("variant") || ""
    )
      .trim()
      .toLowerCase();
    if (pParam === "android" || pParam === "mobile" || pParam === "phone") return "mobile";
    if (pParam === "pc" || pParam === "desktop" || pParam === "windows") return "pc";
  } catch {
    // ignore
  }
  const ua = String((request && request.headers && request.headers.get("user-agent")) || "").trim();
  const uaLow = ua.toLowerCase();
  if (
    uaLow.includes("gensokyomobilehub") ||
    uaLow.includes("touhousandboxbuiltin-android") ||
    uaLow.includes("gensokyoscrollframework-android")
  ) {
    return "mobile";
  }
  if (uaLow.includes("gensokyoscrollframework-workshop") || uaLow.includes("touhoumodloaderv21")) {
    return "pc";
  }
  if (/android|iphone|ipad|ipod|harmonyos|mobile/i.test(uaLow)) {
    return "mobile";
  }
  return "pc";
}

export function applyPlatformViewToMod(mod, platform = "pc") {
  const copy = { ...(mod || {}) };
  const hasMobile = hasValidMobilePackage(copy);
  const pcPkg = {
    filename: String(copy.filename || ""),
    size: Math.max(0, Number(copy.size || 0) || 0),
    sha256: String(copy.sha256 || "").toLowerCase(),
    download_url: String(copy.download_url || ""),
  };
  copy.dual_platform = hasMobile;
  copy.pc_package = pcPkg;
  copy.mobile_package = hasMobile ? { ...copy.mobile_package } : null;

  if (platform === "mobile" && hasMobile) {
    const mp = copy.mobile_package;
    copy.filename = String(mp.filename || copy.filename || "");
    copy.size = Math.max(0, Number(mp.size || copy.size || 0) || 0);
    copy.sha256 = String(mp.sha256 || copy.sha256 || "").toLowerCase();
    copy.download_url = String(mp.download_url || copy.download_url || "");
    copy.active_variant = "mobile";
  } else {
    copy.active_variant = "pc";
  }
  return copy;
}

const AUDIT_RANK = { safe: 1, warn: 2, danger: 3, blocked: 4 };

export function mergeAuditSeverity(levelA, levelB) {
  const la = String(levelA || "safe").trim().toLowerCase();
  const lb = String(levelB || "").trim().toLowerCase();
  if (!lb) return la || "warn";
  return (AUDIT_RANK[lb] || 2) > (AUDIT_RANK[la] || 2) ? lb : la;
}

export function extractDependencyModIds(rawList) {
  if (!Array.isArray(rawList)) return [];
  const ids = [];
  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    const mid = String(item.mod_id || "").trim();
    if (mid && !item.external) ids.push(mid);
  }
  return Array.from(new Set(ids));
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

export async function normalizeDependenciesWithDb(context, rawList, selfModId = "") {
  const depIds = extractDependencyModIds(rawList);
  const referencedMods = depIds.length > 0 ? await getModsByIds(context, depIds).catch(() => []) : [];
  return normalizeDependencies(rawList, referencedMods, selfModId);
}

/**
 * 优先从 Supabase `mod_submissions` 读取投稿元数据；
 * 若遇到迁移前的遗留 Draft Release，再兼容回退读取 GitHub Release 内的 `submission.json`。
 */
export async function loadSubmissionRecord(
  context,
  { submissionId = "", releaseId = 0, repo = "", token = "", release = null, timeoutMs = 8000 } = {}
) {
  if (submissionId) {
    const byId = await getSubmissionById(context, submissionId).catch(() => null);
    if (byId) return byId;
  }
  if (releaseId) {
    const byRel = await getSubmissionByReleaseId(context, releaseId).catch(() => null);
    if (byRel) return byRel;
  }
  if (release && repo && token) {
    return await readLegacySubmissionFromRelease(repo, token, release, timeoutMs).catch(() => null);
  }
  return null;
}

export async function readLegacySubmissionFromRelease(repo, token, release, timeoutMs = 8000) {
  const assets = Array.isArray(release && release.assets) ? release.assets : [];
  const subAsset = assets.find((a) => a.name === "submission.json");
  if (!subAsset) return null;
  const raw = await downloadBinaryAsset(repo, token, subAsset.id, timeoutMs);
  const obj = JSON.parse(bytesToUtf8(raw));
  obj._release_id = release.id;
  obj.release_id = release.id;
  obj._submission_asset_id = subAsset.id;
  return obj;
}

export async function saveSubmissionRecord(context, submissionObj) {
  return await upsertSubmissionRecord(context, submissionObj);
}

export function findPckAsset(assets, submissionObj = {}) {
  const list = Array.isArray(assets) ? assets : [];
  const candidates = [submissionObj.asset_name, submissionObj.filename]
    .map((x) => String(x || "").trim())
    .filter((x) => x && !isMobilePckAssetName(x));
  for (const name of candidates) {
    const exact = list.find((a) => a.name === name && !isMobilePckAssetName(a.name));
    if (exact) return exact;
  }
  return (
    list.find(
      (a) =>
        a.name &&
        a.name.toLowerCase().endsWith(".pck") &&
        !a.name.startsWith("__part_") &&
        !a.name.startsWith("__mpart_") &&
        !isMobilePckAssetName(a.name)
    ) || null
  );
}

export function findMobilePckAsset(assets, submissionObj = {}) {
  const list = Array.isArray(assets) ? assets : [];
  const cand = String(submissionObj.mobile_asset_name || "").trim();
  if (cand) {
    const exact = list.find((a) => a.name === cand);
    if (exact) return exact;
  }
  return list.find((a) => a && isMobilePckAssetName(a.name)) || null;
}

export function makeSafeReleaseAssetName(modId, origFilename) {
  const base = String(origFilename || "").trim();
  if (/^[A-Za-z0-9._-]+$/.test(base) && base.toLowerCase().endsWith(".pck") && !isMobilePckAssetName(base)) {
    return base;
  }
  const safeId = sanitizeTagPart(modId || "mod");
  return `${safeId}.pck`;
}

export function buildMobilePackageRecord(submissionObj, mobileAsset, releaseTag) {
  if (!mobileAsset || !mobileAsset.browser_download_url) return null;
  const mAudit = submissionObj.mobile_server_audit || {};
  return {
    filename: String(submissionObj.mobile_filename || mobileAsset.name || "mobile.pck").trim(),
    asset_name: String(mobileAsset.name || submissionObj.mobile_asset_name || "").trim(),
    size: Math.max(0, Number(submissionObj.mobile_size || mobileAsset.size || 0) || 0),
    sha256: String(submissionObj.mobile_sha256 || "").toLowerCase(),
    download_url: String(mobileAsset.browser_download_url || "").trim(),
    release_tag: String(releaseTag || "").trim(),
    autoloads: Array.isArray(mAudit.autoloads) ? mAudit.autoloads : [],
    security_level: mAudit.level || "warn",
    security_badge: mAudit.badge || "🟡 待复核",
    zero_network: Boolean(mAudit.zero_network),
    capabilities: Array.isArray(mAudit.capabilities) ? mAudit.capabilities : [],
    audit_summary: mAudit.summary || "",
    updated_at: new Date().toISOString(),
  };
}

export async function publishSubmissionRelease(context, repo, token, release, submissionObj, reviewerNote = "") {
  const modId = submissionObj.mod_id;
  const nowIso = new Date().toISOString();
  let downloadUrl = "";
  let releaseTag = "";
  let releaseUrl = "";
  let mediaReleaseTag = "";
  let coverUrl = "";
  let manualUrl = "";
  let manualType = String(submissionObj.pending_manual_type || "").trim().toLowerCase();
  let manualFilename = String(submissionObj.pending_manual_filename || "").trim();
  let manualSize = Math.max(0, Number(submissionObj.pending_manual_size || 0) || 0);
  const coverFit = normalizeCoverFit(submissionObj.cover_fit);
  let mobilePackage = null;

  if (submissionObj.mode === "external") {
    downloadUrl = String(submissionObj.external_url || "").trim();
    if (!downloadUrl.startsWith("https://")) {
      throw new Error("外链投稿下载地址必须为 https://");
    }
    const assets = Array.isArray(release && release.assets) ? release.assets : [];
    const mobileAssetPre = findMobilePckAsset(assets, submissionObj);
    const coverAssetPre = assets.find((a) => isCoverAssetName(a.name));
    const manualAssetPre = assets.find((a) => isManualAssetName(a.name));
    const hasKeepAssets = Boolean(mobileAssetPre || coverAssetPre || manualAssetPre);

    if (release && release.id && hasKeepAssets) {
      const garbageAssets = assets.filter(
        (a) =>
          a.name === "submission.json" ||
          (a.name && (a.name.startsWith("__part_") || a.name.startsWith("__mpart_")))
      );
      await Promise.all(
        garbageAssets.map((a) => deleteBinaryAsset(repo, token, a.id).catch(() => false))
      );
      const shortTs = Date.now().toString(36).slice(-5);
      mediaReleaseTag = `media-${sanitizeTagPart(modId)}-${shortTs}`;
      const publishedRel = await publishStagingContainer(repo, token, release.id, {
        tag_name: mediaReleaseTag,
        name: `[附件/手机版] ${submissionObj.title} ${submissionObj.version}`,
        body: `MOD ${modId} 手机优化版与媒体附件`,
        draft: false,
        prerelease: false,
      });
      const pubAssets = Array.isArray(publishedRel.assets) ? publishedRel.assets : [];
      const pubMobile = findMobilePckAsset(pubAssets, submissionObj) || mobileAssetPre;
      if (pubMobile) {
        mobilePackage = buildMobilePackageRecord(submissionObj, pubMobile, mediaReleaseTag);
      }
      const pubCover = pubAssets.find((a) => isCoverAssetName(a.name)) || coverAssetPre;
      if (pubCover && pubCover.browser_download_url) coverUrl = pubCover.browser_download_url;
      const pubManual = pubAssets.find((a) => isManualAssetName(a.name)) || manualAssetPre;
      if (pubManual && pubManual.browser_download_url) {
        manualUrl = pubManual.browser_download_url;
        if (!manualType) manualType = String(pubManual.name || "").toLowerCase().endsWith(".pdf") ? "pdf" : "txt";
        if (!manualFilename) manualFilename = pubManual.name || "";
        if (!manualSize) manualSize = Math.max(0, Number(pubManual.size || 0) || 0);
      }
    } else if (release && release.id) {
      await deleteStagingContainer(repo, token, release.id, release.tag_name || "");
    }
  } else {
    const assets = Array.isArray(release.assets) ? release.assets : [];
    const pckAsset = findPckAsset(assets, submissionObj);
    if (!pckAsset) {
      throw new Error(`Draft Release 中未找到目标 .pck 资产 (期望: ${submissionObj.filename || "mod.pck"})`);
    }
    const garbageAssets = assets.filter(
      (a) =>
        a.name === "submission.json" ||
        (a.name && (a.name.startsWith("__part_") || a.name.startsWith("__mpart_")))
    );
    await Promise.all(
      garbageAssets.map((a) => deleteBinaryAsset(repo, token, a.id).catch(() => false))
    );
    const shortTs = Date.now().toString(36).slice(-5);
    releaseTag = `mod-${sanitizeTagPart(modId)}-${sanitizeTagPart(submissionObj.version)}-${shortTs}`;
    const previewDeps = normalizeDependencies(submissionObj.dependencies, [], modId);
    const depsLine = previewDeps.length
      ? `- 前置依赖：${previewDeps
          .map((d) => `${d.title}[${d.required ? "必需" : "联动"}${d.external ? "/外部" : ""}]`)
          .join("、")}`
      : "";
    const mobileLine = submissionObj.has_mobile && submissionObj.mobile_filename
      ? `- 手机优化版：\`${submissionObj.mobile_filename}\` (SHA-256: \`${submissionObj.mobile_sha256 || ""}\`)`
      : "";
    const bodyText = [
      `## ${submissionObj.title} (${submissionObj.version})`,
      `- 作者：${submissionObj.author}`,
      `- 分类：${submissionObj.category}`,
      `- 安全评级：${(submissionObj.server_audit && submissionObj.server_audit.badge) || "已审核"}`,
      `- SHA-256：\`${submissionObj.sha256}\``,
      mobileLine,
      depsLine,
      "",
      submissionObj.description || "",
      submissionObj.changelog ? `\n### 更新说明\n${submissionObj.changelog}` : "",
    ]
      .filter((x, i, arr) => !(x === "" && i > 0 && arr[i - 1] === ""))
      .join("\n");

    const publishedRel = await publishStagingContainer(repo, token, release.id, {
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

    const pubMobile = findMobilePckAsset(pubAssets, submissionObj);
    if (pubMobile) {
      mobilePackage = buildMobilePackageRecord(submissionObj, pubMobile, releaseTag);
    }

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
  const existing = await getModById(context, modId);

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
    media_release_tag: mediaReleaseTag,
    cover_url: coverUrl,
    cover_fit: coverFit,
    manual_url: manualUrl,
    manual_type: manualUrl ? (manualType || "pdf") : "",
    manual_filename: manualUrl ? manualFilename : "",
    manual_size: manualUrl ? manualSize : 0,
    mobile_package: mobilePackage,
    dual_platform: Boolean(mobilePackage && mobilePackage.download_url),
    godot_version: audit.godot_version || "",
    autoloads: Array.isArray(audit.autoloads) ? audit.autoloads : [],
    dependencies: [],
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

  if (existing) {
    newEntry.created_at = existing.created_at || nowIso;
    if (!newEntry.update_key_hash && existing.update_key_hash) {
      newEntry.update_key_hash = existing.update_key_hash;
    }
    if ((!submissionObj.key_scheme || submissionObj.key_scheme === "legacy") && existing.key_scheme) {
      newEntry.key_scheme = existing.key_scheme;
    }
    if (!newEntry.author_id && existing.author_id) {
      newEntry.author_id = existing.author_id;
    }
    if (!newEntry.description && existing.description) {
      newEntry.description = String(existing.description).trim().slice(0, 4000);
    }
    if (!newEntry.cover_url && !submissionObj.clear_cover && existing.cover_url) {
      newEntry.cover_url = existing.cover_url;
      if (!submissionObj.cover_fit_provided && existing.cover_fit) {
        newEntry.cover_fit = normalizeCoverFit(existing.cover_fit);
      }
      if (!newEntry.media_release_tag) {
        if (existing.media_release_tag) newEntry.media_release_tag = existing.media_release_tag;
        else if (existing.release_tag) newEntry.media_release_tag = existing.release_tag;
      }
    } else if (submissionObj.clear_cover) {
      newEntry.cover_url = "";
    }
    if (!newEntry.manual_url && !submissionObj.clear_manual && existing.manual_url) {
      newEntry.manual_url = existing.manual_url;
      newEntry.manual_type = existing.manual_type || "";
      newEntry.manual_filename = existing.manual_filename || "";
      newEntry.manual_size = Math.max(0, Number(existing.manual_size || 0) || 0);
      if (!newEntry.media_release_tag) {
        if (existing.media_release_tag) newEntry.media_release_tag = existing.media_release_tag;
        else if (existing.release_tag) newEntry.media_release_tag = existing.release_tag;
      }
    } else if (submissionObj.clear_manual) {
      newEntry.manual_url = "";
      newEntry.manual_type = "";
      newEntry.manual_filename = "";
      newEntry.manual_size = 0;
    }
    if (!newEntry.mobile_package && !submissionObj.clear_mobile && hasValidMobilePackage(existing)) {
      newEntry.mobile_package = { ...existing.mobile_package };
      newEntry.dual_platform = true;
    } else if (submissionObj.clear_mobile && !newEntry.mobile_package) {
      newEntry.mobile_package = null;
      newEntry.dual_platform = false;
    }
    const depsSource = !depsProvided && Array.isArray(existing.dependencies)
      ? existing.dependencies
      : submissionObj.dependencies;
    newEntry.dependencies = await normalizeDependenciesWithDb(context, depsSource, modId);
  } else {
    newEntry.dependencies = await normalizeDependenciesWithDb(context, submissionObj.dependencies, modId);
  }

  const saved = await upsertModRecord(context, newEntry, { includeCounters: false });

  if (submissionObj.submission_id || (release && release.id)) {
    await updateSubmissionStatus(context, {
      submissionId: submissionObj.submission_id || "",
      releaseId: (release && release.id) || submissionObj.release_id || 0,
      status: "published",
    }).catch(() => {});
  }

  return saved || newEntry;
}
