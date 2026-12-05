import { sha256Hex } from "./auth.js";
import { readLatestJsonAsset, writeVersionedJsonAsset } from "./data_store.js";
import { loadDynamicModerationRules, moderateCommentInput, normalizeForModeration } from "./moderation.js";
import { hashClientIp } from "./rate_limit.js";

export const COMMENTS_META_PREFIX = "comments_meta";
const MAX_COMMENTS_PER_MOD = 300;
const COOLDOWN_MS = 20 * 1000;
const MAX_COMMENTS_PER_10M_PER_SENDER = 5;
const MAX_COMMENTS_PER_1H_PER_SENDER = 12;
const DUP_SENDER_WINDOW_MS = 30 * 60 * 1000;
const GLOBAL_DUP_WINDOW_MS = 10 * 60 * 1000;
const GLOBAL_DUP_MAX_COUNT = 3;

const _cooldownMap = new Map(); // `${modId}:${authorHash}` -> ts

function validateModId(modId) {
  const clean = String(modId || "").trim();
  if (!/^[a-zA-Z0-9._-]{2,80}$/.test(clean)) {
    const err = new Error("非法的 MOD ID");
    err.status = 400;
    throw err;
  }
  return clean;
}

function commentAssetPrefix(modId) {
  return `comments__${validateModId(modId)}`;
}

export function buildCommentAuthorHash(clientId, fallbackIp = "") {
  const seed = String(clientId || "").trim() || String(fallbackIp || "").trim() || "anon";
  return sha256Hex(`gsk_cmt_v1:${seed.slice(0, 128)}`).slice(0, 16);
}

function createEmptyCommentsDoc(modId) {
  return {
    schema_version: 1,
    mod_id: modId,
    comments_enabled: true,
    updated_at: "",
    items: [],
  };
}

function normalizeCommentItem(raw, modId) {
  if (!raw || typeof raw !== "object") return null;
  const id = String(raw.id || "").trim();
  const content = String(raw.content || "").trim();
  if (!id || !content) return null;
  return {
    id,
    mod_id: modId,
    nickname: String(raw.nickname || "幻想乡旅人").trim().slice(0, 24) || "幻想乡旅人",
    content: content.slice(0, 300),
    created_at: String(raw.created_at || new Date().toISOString()),
    is_author: Boolean(raw.is_author),
    is_pinned: Boolean(raw.is_pinned),
    reply_to: String(raw.reply_to || "").trim(),
    reply_to_nickname: String(raw.reply_to_nickname || "").trim().slice(0, 24),
    author_hash: String(raw.author_hash || "").trim(),
    ip_hash: String(raw.ip_hash || "").trim(),
  };
}

function normalizeCommentsDoc(raw, modId) {
  const base = createEmptyCommentsDoc(modId);
  if (!raw || typeof raw !== "object") return base;
  base.comments_enabled = raw.comments_enabled === undefined ? true : Boolean(raw.comments_enabled);
  base.updated_at = String(raw.updated_at || "");
  const items = Array.isArray(raw.items) ? raw.items : [];
  base.items = items.map((it) => normalizeCommentItem(it, modId)).filter(Boolean);
  return base;
}

function sortCommentsForDisplay(items) {
  return [...items].sort((a, b) => {
    const pinDiff = (b.is_pinned ? 1 : 0) - (a.is_pinned ? 1 : 0);
    if (pinDiff !== 0) return pinDiff;
    const ta = Date.parse(a.created_at || "") || 0;
    const tb = Date.parse(b.created_at || "") || 0;
    return tb - ta;
  });
}

function sanitizeCommentForClient(item, viewerHash = "", { includeIpHash = false } = {}) {
  const obj = {
    id: item.id,
    mod_id: item.mod_id,
    nickname: item.nickname,
    content: item.content,
    created_at: item.created_at,
    is_author: Boolean(item.is_author),
    is_pinned: Boolean(item.is_pinned),
    reply_to: item.reply_to || "",
    reply_to_nickname: item.reply_to_nickname || "",
    is_mine: Boolean(viewerHash && item.author_hash && viewerHash === item.author_hash),
  };
  if (includeIpHash) {
    obj.ip_hash = item.ip_hash || "";
  }
  return obj;
}

function createEmptyCommentsMeta() {
  return {
    schema_version: 1,
    updated_at: "",
    mods: {},
  };
}

export function normalizeCommentsMeta(raw) {
  const base = createEmptyCommentsMeta();
  if (!raw || typeof raw !== "object") return base;
  base.updated_at = String(raw.updated_at || "");
  if (raw.mods && typeof raw.mods === "object") {
    for (const [mid, val] of Object.entries(raw.mods)) {
      const id = String(mid || "").trim();
      if (!id || !val || typeof val !== "object") continue;
      base.mods[id] = {
        count: Math.max(0, Math.floor(Number(val.count || 0) || 0)),
        enabled: val.enabled === undefined ? true : Boolean(val.enabled),
        pinned_id: String(val.pinned_id || "").trim(),
        last_comment_at: String(val.last_comment_at || ""),
      };
    }
  }
  return base;
}

export async function getCommentsMeta(repo, token, { forceRefresh = false } = {}) {
  try {
    const res = await readLatestJsonAsset(repo, token, COMMENTS_META_PREFIX, { forceRefresh, timeoutMs: 8000 });
    return normalizeCommentsMeta(res && res.data);
  } catch {
    return createEmptyCommentsMeta();
  }
}

async function syncCommentsMetaForMod(repo, token, modId, doc) {
  const pinned = doc.items.find((x) => x.is_pinned);
  const newest = doc.items.reduce((acc, cur) => {
    const t = Date.parse(cur.created_at || "") || 0;
    return t > acc.ts ? { ts: t, iso: cur.created_at } : acc;
  }, { ts: 0, iso: "" });

  const meta = await getCommentsMeta(repo, token, { forceRefresh: true });
  meta.updated_at = new Date().toISOString();
  meta.mods[modId] = {
    count: doc.items.length,
    enabled: Boolean(doc.comments_enabled),
    pinned_id: pinned ? pinned.id : "",
    last_comment_at: newest.iso,
  };
  await writeVersionedJsonAsset(repo, token, COMMENTS_META_PREFIX, meta);
  return meta.mods[modId];
}

export async function getModComments(
  repo,
  token,
  modId,
  { clientId = "", fallbackIp = "", forceRefresh = false, includeIpHash = false } = {}
) {
  const cleanId = validateModId(modId);
  const viewerHash = buildCommentAuthorHash(clientId, fallbackIp);
  const res = await readLatestJsonAsset(repo, token, commentAssetPrefix(cleanId), { forceRefresh, timeoutMs: 10000 });
  const doc = normalizeCommentsDoc(res && res.data, cleanId);
  const sorted = sortCommentsForDisplay(doc.items);
  const pinned = sorted.find((x) => x.is_pinned);
  return {
    mod_id: cleanId,
    comments_enabled: doc.comments_enabled,
    pinned_id: pinned ? pinned.id : "",
    total: sorted.length,
    comments: sorted.map((it) => sanitizeCommentForClient(it, viewerHash, { includeIpHash })),
  };
}

function pruneOverflowComments(items) {
  if (items.length <= MAX_COMMENTS_PER_MOD) return items;
  const keep = [...items];
  while (keep.length > MAX_COMMENTS_PER_MOD) {
    // 优先淘汰最早的非置顶、非作者回复评论
    let dropIdx = -1;
    let oldestTs = Infinity;
    for (let i = 0; i < keep.length; i++) {
      const it = keep[i];
      if (it.is_pinned) continue;
      const ts = Date.parse(it.created_at || "") || 0;
      const penalty = it.is_author ? 10 * 365 * 86400 * 1000 : 0;
      if (ts + penalty < oldestTs) {
        oldestTs = ts + penalty;
        dropIdx = i;
      }
    }
    if (dropIdx < 0) break;
    keep.splice(dropIdx, 1);
  }
  return keep;
}

export async function createModComment(
  repo,
  token,
  { modId, nickname = "", content = "", clientId = "", fallbackIp = "", isAuthor = false, replyTo = "", extraBlockWords = [] }
) {
  const cleanId = validateModId(modId);
  const ipHash = hashClientIp(fallbackIp);
  const authorHash = buildCommentAuthorHash(clientId, fallbackIp);

  let dynamicRules = null;
  try {
    dynamicRules = await loadDynamicModerationRules(repo, token);
  } catch {
    dynamicRules = null;
  }

  if (!isAuthor && dynamicRules) {
    if (dynamicRules.global_comments_paused) {
      const err = new Error("站长已临时开启全站评论只读模式，请稍后再试");
      err.status = 403;
      throw err;
    }
    if (ipHash && Array.isArray(dynamicRules.banned_ip_hashes) && dynamicRules.banned_ip_hashes.includes(ipHash)) {
      const err = new Error("当前网络环境已被限制评论");
      err.status = 403;
      throw err;
    }
  }

  const modCheck = moderateCommentInput({
    nickname: isAuthor ? (String(nickname || "").trim() || "MOD 作者") : nickname,
    content,
    extraBlockWords,
    rules: dynamicRules,
  });
  if (!modCheck.ok) {
    const err = new Error(modCheck.error);
    err.status = 400;
    err.blocked = true;
    err.category = modCheck.category;
    throw err;
  }

  if (!isAuthor) {
    const cdKey = `${cleanId}:${ipHash || authorHash}`;
    const lastTs = _cooldownMap.get(cdKey) || 0;
    const now = Date.now();
    if (now - lastTs < COOLDOWN_MS) {
      const waitSec = Math.max(1, Math.ceil((COOLDOWN_MS - (now - lastTs)) / 1000));
      const err = new Error(`发言太快啦，请 ${waitSec} 秒后再试`);
      err.status = 429;
      err.retryAfter = waitSec;
      throw err;
    }
  }

  const res = await readLatestJsonAsset(repo, token, commentAssetPrefix(cleanId), { forceRefresh: true });
  const doc = normalizeCommentsDoc(res && res.data, cleanId);

  if (!isAuthor && !doc.comments_enabled) {
    const err = new Error("作者已暂时关闭该 MOD 的评论区");
    err.status = 403;
    throw err;
  }

  if (!isAuthor) {
    const nowMs = Date.now();
    const curCompact = normalizeForModeration(modCheck.content).normCompact;
    let sender10m = 0;
    let sender1h = 0;
    let globalSame10m = 0;
    let latestSenderTs = 0;

    for (const it of doc.items) {
      if (!it || it.is_author) continue;
      const itemTs = Date.parse(it.created_at || "") || 0;
      const age = nowMs - itemTs;
      const sameSender = Boolean(
        (ipHash && it.ip_hash && it.ip_hash === ipHash) ||
        (authorHash && it.author_hash === authorHash)
      );
      if (sameSender) {
        if (itemTs > latestSenderTs) latestSenderTs = itemTs;
        if (age < 10 * 60 * 1000) sender10m++;
        if (age < 60 * 60 * 1000) sender1h++;
        if (age < DUP_SENDER_WINDOW_MS && curCompact) {
          const prevCompact = normalizeForModeration(it.content).normCompact;
          if (prevCompact && prevCompact === curCompact) {
            const err = new Error("请勿重复发送相同内容的评论");
            err.status = 400;
            err.blocked = true;
            err.category = "duplicate";
            throw err;
          }
        }
      }
      if (age < GLOBAL_DUP_WINDOW_MS && curCompact) {
        const prevCompact = normalizeForModeration(it.content).normCompact;
        if (prevCompact && prevCompact === curCompact) {
          globalSame10m++;
        }
      }
    }

    if (latestSenderTs && (nowMs - latestSenderTs) < COOLDOWN_MS) {
      const waitSec = Math.max(1, Math.ceil((COOLDOWN_MS - (nowMs - latestSenderTs)) / 1000));
      const err = new Error(`发言过于频繁，请 ${waitSec} 秒后再试`);
      err.status = 429;
      err.retryAfter = waitSec;
      throw err;
    }
    if (sender10m >= MAX_COMMENTS_PER_10M_PER_SENDER) {
      const err = new Error("10 分钟内在该 MOD 评论过多，请休息几分钟再来~");
      err.status = 429;
      err.retryAfter = 180;
      throw err;
    }
    if (sender1h >= MAX_COMMENTS_PER_1H_PER_SENDER) {
      const err = new Error("1 小时内评论已达上限，请稍后再试");
      err.status = 429;
      err.retryAfter = 600;
      throw err;
    }
    if (globalSame10m >= GLOBAL_DUP_MAX_COUNT) {
      const err = new Error("检测到短时间重复刷屏内容，已被系统自动拦截");
      err.status = 429;
      err.retryAfter = 120;
      throw err;
    }
  }

  let replyToId = "";
  let replyToNick = "";
  const cleanReply = String(replyTo || "").trim();
  if (cleanReply) {
    const target = doc.items.find((x) => x.id === cleanReply);
    if (target) {
      replyToId = target.id;
      replyToNick = target.nickname;
    }
  }

  const nowIso = new Date().toISOString();
  const cmtId = `c_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const entry = {
    id: cmtId,
    mod_id: cleanId,
    nickname: modCheck.nickname,
    content: modCheck.content,
    created_at: nowIso,
    is_author: Boolean(isAuthor),
    is_pinned: false,
    reply_to: replyToId,
    reply_to_nickname: replyToNick,
    author_hash: isAuthor ? "author_official" : authorHash,
    ip_hash: isAuthor ? "" : ipHash,
  };

  doc.items.unshift(entry);
  doc.items = pruneOverflowComments(doc.items);
  doc.updated_at = nowIso;

  await writeVersionedJsonAsset(repo, token, commentAssetPrefix(cleanId), doc);
  await syncCommentsMetaForMod(repo, token, cleanId, doc);

  if (!isAuthor) {
    _cooldownMap.set(`${cleanId}:${ipHash || authorHash}`, Date.now());
  }

  const sorted = sortCommentsForDisplay(doc.items);
  return {
    mod_id: cleanId,
    comment: sanitizeCommentForClient(entry, isAuthor ? "author_official" : authorHash),
    comments_enabled: doc.comments_enabled,
    total: sorted.length,
    comments: sorted.map((it) => sanitizeCommentForClient(it, isAuthor ? "author_official" : authorHash)),
  };
}

export async function deleteModComment(
  repo,
  token,
  { modId, commentId, clientId = "", fallbackIp = "", privileged = false }
) {
  const cleanId = validateModId(modId);
  const cleanCmtId = String(commentId || "").trim();
  if (!cleanCmtId) {
    const err = new Error("缺少 comment_id 参数");
    err.status = 400;
    throw err;
  }

  const viewerHash = buildCommentAuthorHash(clientId, fallbackIp);
  const res = await readLatestJsonAsset(repo, token, commentAssetPrefix(cleanId), { forceRefresh: true });
  const doc = normalizeCommentsDoc(res && res.data, cleanId);
  const idx = doc.items.findIndex((x) => x.id === cleanCmtId);
  if (idx < 0) {
    const err = new Error("未找到目标评论（可能已被删除）");
    err.status = 404;
    throw err;
  }
  const target = doc.items[idx];
  if (!privileged && (!target.author_hash || target.author_hash !== viewerHash)) {
    const err = new Error("只能删除自己发表的评论");
    err.status = 403;
    throw err;
  }

  doc.items.splice(idx, 1);
  doc.updated_at = new Date().toISOString();
  await writeVersionedJsonAsset(repo, token, commentAssetPrefix(cleanId), doc);
  await syncCommentsMetaForMod(repo, token, cleanId, doc);

  const sorted = sortCommentsForDisplay(doc.items);
  return {
    mod_id: cleanId,
    deleted_id: cleanCmtId,
    comments_enabled: doc.comments_enabled,
    total: sorted.length,
    comments: sorted.map((it) => sanitizeCommentForClient(it, privileged ? "author_official" : viewerHash)),
  };
}

export async function pinModComment(repo, token, { modId, commentId, pinned = true }) {
  const cleanId = validateModId(modId);
  const cleanCmtId = String(commentId || "").trim();
  if (!cleanCmtId) {
    const err = new Error("缺少 comment_id 参数");
    err.status = 400;
    throw err;
  }

  const res = await readLatestJsonAsset(repo, token, commentAssetPrefix(cleanId), { forceRefresh: true });
  const doc = normalizeCommentsDoc(res && res.data, cleanId);
  const target = doc.items.find((x) => x.id === cleanCmtId);
  if (!target) {
    const err = new Error("未找到要置顶的评论");
    err.status = 404;
    throw err;
  }

  const nextPinned = Boolean(pinned);
  for (const it of doc.items) {
    it.is_pinned = nextPinned ? it.id === cleanCmtId : false;
  }
  doc.updated_at = new Date().toISOString();
  await writeVersionedJsonAsset(repo, token, commentAssetPrefix(cleanId), doc);
  await syncCommentsMetaForMod(repo, token, cleanId, doc);

  const sorted = sortCommentsForDisplay(doc.items);
  return {
    mod_id: cleanId,
    pinned_id: nextPinned ? cleanCmtId : "",
    comments_enabled: doc.comments_enabled,
    total: sorted.length,
    comments: sorted.map((it) => sanitizeCommentForClient(it, "author_official")),
  };
}

export function _resetCommentsCooldownForTests() {
  _cooldownMap.clear();
}

export async function toggleModCommentsEnabled(repo, token, { modId, enabled }) {
  const cleanId = validateModId(modId);
  const res = await readLatestJsonAsset(repo, token, commentAssetPrefix(cleanId), { forceRefresh: true });
  const doc = normalizeCommentsDoc(res && res.data, cleanId);
  doc.comments_enabled = enabled === undefined ? !doc.comments_enabled : Boolean(enabled);
  doc.updated_at = new Date().toISOString();

  await writeVersionedJsonAsset(repo, token, commentAssetPrefix(cleanId), doc);
  await syncCommentsMetaForMod(repo, token, cleanId, doc);

  const sorted = sortCommentsForDisplay(doc.items);
  return {
    mod_id: cleanId,
    comments_enabled: doc.comments_enabled,
    total: sorted.length,
    comments: sorted.map((it) => sanitizeCommentForClient(it, "author_official")),
  };
}

export function clearCommentsCooldownForTest() {
  _cooldownMap.clear();
}
