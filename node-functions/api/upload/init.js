import {
  getEnv,
  isWhitelistedKey,
  jsonResponse,
  optionsResponse,
  randomTokenStr,
  sha256Hex,
  signUploadToken,
} from "../../../_lib/auth.js";
import { createDraftRelease, getIndexJson, uploadReleaseAsset } from "../../../_lib/github.js";

const VALID_CATEGORIES = new Set(["gameplay", "story", "visual", "utility", "overhaul", "other"]);
const MAX_DIRECT_BYTES = 25 * 1024 * 1024;
const CHUNK_BYTES = 3500000;

function sanitizeFilename(raw) {
  const base = String(raw || "").replace(/\\/g, "/").split("/").pop() || "mod.pck";
  const cleaned = base.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").trim();
  return cleaned || "mod.pck";
}

function makeModSlug(title, filename) {
  const raw = String(title || filename || "mod")
    .toLowerCase()
    .replace(/\.pck$/i, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24);
  const rand = randomTokenStr(4).toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 6) || "01";
  return `${raw || "mod"}-${rand}`;
}

export function onRequestOptions() {
  return optionsResponse();
}

export async function onRequestPost(context) {
  const token = getEnv(context, "GITHUB_TOKEN", "");
  const repo = getEnv(context, "GITHUB_REPO", "Mudskipper99/gensokyo-workshop");
  if (!token) {
    return jsonResponse({ ok: false, error: "服务端未配置 GITHUB_TOKEN 环境变量" }, 500);
  }

  let body;
  try {
    body = await context.request.json();
  } catch {
    return jsonResponse({ ok: false, error: "请求体不是合法 JSON" }, 400);
  }

  const title = String(body.title || "").trim();
  const version = String(body.version || "").trim();
  const author = String(body.author || "").trim() || "匿名作者";
  const categoryRaw = String(body.category || "gameplay").trim().toLowerCase();
  const category = VALID_CATEGORIES.has(categoryRaw) ? categoryRaw : "other";
  let description = String(body.description || "").trim().slice(0, 600);
  const changelog = String(body.changelog || "").trim().slice(0, 600);
  const mode = String(body.mode || "direct").trim().toLowerCase() === "external" ? "external" : "direct";
  const filename = sanitizeFilename(body.filename || `${title}.pck`);
  const size = Number(body.size || 0);
  const sha256 = String(body.sha256 || "").trim().toLowerCase();
  const externalUrl = String(body.external_url || "").trim();
  const reqModId = String(body.mod_id || "").trim();
  const providedUpdateKey = String(body.update_key || "").trim();
  const whitelistKey = String(body.whitelist_key || "").trim();
  const clientAudit = body.client_audit && typeof body.client_audit === "object" ? body.client_audit : null;

  if (title.length < 2 || title.length > 60) {
    return jsonResponse({ ok: false, error: "MOD 标题长度需在 2~60 字之间" }, 400);
  }
  if (!version || version.length > 24) {
    return jsonResponse({ ok: false, error: "请填写有效版本号（不超过 24 字）" }, 400);
  }
  if (author.length > 32) {
    return jsonResponse({ ok: false, error: "作者署名不能超过 32 字" }, 400);
  }
  if (!filename.toLowerCase().endsWith(".pck")) {
    return jsonResponse({ ok: false, error: "文件名必须以 .pck 结尾" }, 400);
  }
  if (!/^[a-f0-9]{64}$/.test(sha256)) {
    return jsonResponse({ ok: false, error: "缺少合法的 64 位 SHA-256 文件摘要" }, 400);
  }
  if (!Number.isFinite(size) || size <= 32) {
    return jsonResponse({ ok: false, error: "文件体积无效" }, 400);
  }
  if (clientAudit && clientAudit.level === "blocked") {
    return jsonResponse({ ok: false, error: `本地安检已拒收：${clientAudit.blocked_reason || "包含违禁文件或加密"}` }, 400);
  }

  let totalParts = 1;
  if (mode === "direct") {
    if (size > MAX_DIRECT_BYTES) {
      return jsonResponse(
        { ok: false, error: "直传上限为 25 MB，超大立绘/音频包请选择「外链投稿」模式" },
        400
      );
    }
    totalParts = Math.max(1, Math.ceil(size / CHUNK_BYTES));
    if (totalParts > 8) {
      return jsonResponse({ ok: false, error: "分片数量超限（最多 8 片）" }, 400);
    }
  } else {
    if (!/^https:\/\/[^\s]+$/i.test(externalUrl)) {
      return jsonResponse({ ok: false, error: "外链模式必须填写 https:// 开头的真实直链" }, 400);
    }
  }

  let modId = reqModId;
  let updateKeyToReturn = "";
  let updateKeyHash = "";

  if (modId) {
    const { index } = await getIndexJson(repo, token);
    const existing = (index.mods || []).find((m) => m.id === modId);
    if (!existing) {
      return jsonResponse({ ok: false, error: `未找到要更新的 MOD ID: ${modId}` }, 404);
    }
    if (!existing.update_key_hash || sha256Hex(providedUpdateKey) !== existing.update_key_hash) {
      return jsonResponse({ ok: false, error: "创作者更新码校验失败，无法覆盖更新他人 MOD" }, 403);
    }
    if (!description && existing.description) {
      description = String(existing.description).trim().slice(0, 600);
    }
    updateKeyHash = existing.update_key_hash;
  } else {
    modId = makeModSlug(title, filename);
    updateKeyToReturn = randomTokenStr(18);
    updateKeyHash = sha256Hex(updateKeyToReturn);
  }

  const whitelisted = isWhitelistedKey(context, whitelistKey);
  const subId = `sub_${Date.now().toString(36)}_${randomTokenStr(4).toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 6)}`;
  const createdAt = new Date().toISOString();

  const draftRelease = await createDraftRelease(repo, token, {
    tagName: `pending-${subId}`,
    name: `[待审] ${title} ${version} (${modId})`,
    body: `submission_id=${subId}\nauthor=${author}\nmode=${mode}\nsha256=${sha256}`,
  });

  const submissionObj = {
    submission_id: subId,
    mod_id: modId,
    is_update: Boolean(reqModId),
    title,
    version,
    author,
    category,
    description,
    changelog,
    mode,
    filename,
    size,
    sha256,
    external_url: mode === "external" ? externalUrl : "",
    total_parts: mode === "direct" ? totalParts : 0,
    whitelisted,
    update_key_hash: updateKeyHash,
    client_audit: clientAudit,
    server_audit:
      mode === "external"
        ? clientAudit || {
            level: "warn",
            badge: "🟡 外链包·待审",
            zero_network: false,
            summary: "超大外链包（客户端提交，站长需复核外链域名与内容）。",
            findings: [],
          }
        : null,
    status: mode === "external" ? "pending_review" : "uploading",
    created_at: createdAt,
    release_id: draftRelease.id,
  };

  await uploadReleaseAsset(
    repo,
    token,
    draftRelease.upload_url,
    "submission.json",
    JSON.stringify(submissionObj, null, 2),
    "application/json"
  );

  if (mode === "external") {
    return jsonResponse({
      ok: true,
      mode: "external",
      status: "pending_review",
      submission_id: subId,
      mod_id: modId,
      release_id: draftRelease.id,
      update_key: updateKeyToReturn,
      message: "外链投稿已提交待审队列，请妥善保管您的创作者更新码！",
    });
  }

  const uploadToken = signUploadToken(context, {
    sub_id: subId,
    release_id: draftRelease.id,
    mod_id: modId,
    filename,
    expected_sha256: sha256,
    expected_size: size,
    total_parts: totalParts,
    whitelisted,
  });

  return jsonResponse({
    ok: true,
    mode: "direct",
    submission_id: subId,
    mod_id: modId,
    release_id: draftRelease.id,
    upload_token: uploadToken,
    total_parts: totalParts,
    chunk_bytes: CHUNK_BYTES,
    update_key: updateKeyToReturn,
  });
}
