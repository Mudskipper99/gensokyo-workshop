import { sha256Hex } from "./auth.js";
import {
  dbDelete,
  dbInsert,
  dbRpc,
  dbSelect,
  getModById,
  invalidateModsCache,
  patchModRecord,
} from "./db.js";
import { loadDynamicModerationRules, moderateCommentInput, normalizeForModeration } from "./moderation.js";
import { hashClientIp } from "./rate_limit.js";

const MAX_COMMENTS_PER_MOD = 500;
const COOLDOWN_MS = 20 * 1000;
const MAX_COMMENTS_PER_10M_PER_SENDER = 5;
const MAX_COMMENTS_PER_1H_PER_SENDER = 12;
const DUP_SENDER_WINDOW_MS = 30 * 60 * 1000;
const GLOBAL_DUP_WINDOW_MS = 10 * 60 * 1000;
const GLOBAL_DUP_MAX_COUNT = 3;

const _cooldownMap = new Map(); // `${modId}:${key}` -> ts

function validateModId(modId) {
  const clean = String(modId || "").trim();
  if (!/^[a-zA-Z0-9._-]{2,80}$/.test(clean)) {
    const err = new Error("非法的 MOD ID");
    err.status = 400;
    throw err;
  }
  return clean;
}

export function buildCommentAuthorHash(clientId, fallbackIp = "") {
  const seed = String(clientId || "").trim() || String(fallbackIp || "").trim() || "anon";
  return sha256Hex(`gsk_cmt_v1:${seed.slice(0, 128)}`).slice(0, 16);
}

function rowToCommentItem(raw, modId) {
  if (!raw || typeof raw !== "object") return null;
  const id = String(raw.id || "").trim();
  const content = String(raw.content || "").trim();
  if (!id || !content) return null;
  return {
    id,
    mod_id: String(raw.mod_id || modId || ""),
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

async function fetchModCommentsRaw(context, modId) {
  const rows = await dbSelect(context, "mod_comments", {
    select: "*",
    mod_id: `eq.${modId}`,
    order: "is_pinned.desc,created_at.desc",
    limit: String(MAX_COMMENTS_PER_MOD + 20),
  });
  return (Array.isArray(rows) ? rows : []).map((r) => rowToCommentItem(r, modId)).filter(Boolean);
}

export async function getModComments(
  context,
  modId,
  { clientId = "", fallbackIp = "", includeIpHash = false } = {}
) {
  const cleanId = validateModId(modId);
  const viewerHash = buildCommentAuthorHash(clientId, fallbackIp);
  const [modRow, items] = await Promise.all([
    getModById(context, cleanId).catch(() => null),
    fetchModCommentsRaw(context, cleanId),
  ]);
  const commentsEnabled = modRow ? Boolean(modRow.comments_enabled) : true;
  const pinned = items.find((x) => x.is_pinned);
  return {
    mod_id: cleanId,
    comments_enabled: commentsEnabled,
    pinned_id: pinned ? pinned.id : "",
    total: items.length,
    comments: items.map((it) => sanitizeCommentForClient(it, viewerHash, { includeIpHash })),
  };
}

async function pruneOverflowCommentsInDb(context, modId, currentItems) {
  if (!Array.isArray(currentItems) || currentItems.length <= MAX_COMMENTS_PER_MOD) return;
  const overflowCount = currentItems.length - MAX_COMMENTS_PER_MOD;
  const candidates = currentItems
    .filter((it) => it && !it.is_pinned)
    .sort((a, b) => {
      const ta = (Date.parse(a.created_at || "") || 0) + (a.is_author ? 10 * 365 * 86400 * 1000 : 0);
      const tb = (Date.parse(b.created_at || "") || 0) + (b.is_author ? 10 * 365 * 86400 * 1000 : 0);
      return ta - tb;
    })
    .slice(0, overflowCount);

  if (!candidates.length) return;
  const inExpr = `in.(${candidates.map((c) => `"${String(c.id).replace(/"/g, '\\"')}"`).join(",")})`;
  await dbDelete(context, "mod_comments", { mod_id: `eq.${modId}`, id: inExpr }).catch(() => {});
}

export async function createModComment(
  context,
  { modId, nickname = "", content = "", clientId = "", fallbackIp = "", isAuthor = false, replyTo = "", extraBlockWords = [] }
) {
  const cleanId = validateModId(modId);
  const ipHash = hashClientIp(fallbackIp);
  const authorHash = buildCommentAuthorHash(clientId, fallbackIp);

  let dynamicRules = null;
  try {
    dynamicRules = await loadDynamicModerationRules(context);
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

  const [modRow, existingItems] = await Promise.all([
    getModById(context, cleanId),
    fetchModCommentsRaw(context, cleanId),
  ]);

  if (!modRow) {
    const err = new Error(`未找到已上架的 MOD: ${cleanId}`);
    err.status = 404;
    throw err;
  }

  if (!isAuthor && !modRow.comments_enabled) {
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

    for (const it of existingItems) {
      if (!it || it.is_author) continue;
      const itemTs = Date.parse(it.created_at || "") || 0;
      const age = nowMs - itemTs;
      if (age > 60 * 60 * 1000) continue;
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

    if (latestSenderTs && nowMs - latestSenderTs < COOLDOWN_MS) {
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
    const target = existingItems.find((x) => x.id === cleanReply);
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

  await dbInsert(context, "mod_comments", [entry], { returning: false });
  invalidateModsCache();

  if (!isAuthor) {
    _cooldownMap.set(`${cleanId}:${ipHash || authorHash}`, Date.now());
  }

  const updatedItems = [entry, ...existingItems];
  if (updatedItems.length > MAX_COMMENTS_PER_MOD) {
    await pruneOverflowCommentsInDb(context, cleanId, updatedItems);
  }

  const freshItems = await fetchModCommentsRaw(context, cleanId);
  const viewerHash = isAuthor ? "author_official" : authorHash;
  return {
    mod_id: cleanId,
    comment: sanitizeCommentForClient(entry, viewerHash),
    comments_enabled: Boolean(modRow.comments_enabled),
    total: freshItems.length,
    comments: freshItems.map((it) => sanitizeCommentForClient(it, viewerHash)),
  };
}

export async function deleteModComment(
  context,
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
  const rows = await dbSelect(context, "mod_comments", {
    select: "*",
    mod_id: `eq.${cleanId}`,
    id: `eq.${cleanCmtId}`,
    limit: "1",
  });
  const target = Array.isArray(rows) && rows.length > 0 ? rowToCommentItem(rows[0], cleanId) : null;
  if (!target) {
    const err = new Error("未找到目标评论（可能已被删除）");
    err.status = 404;
    throw err;
  }
  if (!privileged && (!target.author_hash || target.author_hash !== viewerHash)) {
    const err = new Error("只能删除自己发表的评论");
    err.status = 403;
    throw err;
  }

  await dbDelete(context, "mod_comments", { mod_id: `eq.${cleanId}`, id: `eq.${cleanCmtId}` });
  invalidateModsCache();

  const [modRow, freshItems] = await Promise.all([
    getModById(context, cleanId).catch(() => null),
    fetchModCommentsRaw(context, cleanId),
  ]);
  const outViewer = privileged ? "author_official" : viewerHash;
  return {
    mod_id: cleanId,
    deleted_id: cleanCmtId,
    comments_enabled: modRow ? Boolean(modRow.comments_enabled) : true,
    total: freshItems.length,
    comments: freshItems.map((it) => sanitizeCommentForClient(it, outViewer)),
  };
}

export async function pinModComment(context, { modId, commentId, pinned = true }) {
  const cleanId = validateModId(modId);
  const cleanCmtId = String(commentId || "").trim();
  if (!cleanCmtId) {
    const err = new Error("缺少 comment_id 参数");
    err.status = 400;
    throw err;
  }

  const rpcRes = await dbRpc(context, "set_pinned_comment", {
    p_mod_id: cleanId,
    p_comment_id: cleanCmtId,
    p_pinned: Boolean(pinned),
  });
  if (!rpcRes || rpcRes.found === false) {
    const err = new Error("未找到要置顶的评论");
    err.status = 404;
    throw err;
  }

  invalidateModsCache();
  const [modRow, freshItems] = await Promise.all([
    getModById(context, cleanId).catch(() => null),
    fetchModCommentsRaw(context, cleanId),
  ]);
  return {
    mod_id: cleanId,
    pinned_id: String(rpcRes.pinned_id || ""),
    comments_enabled: modRow ? Boolean(modRow.comments_enabled) : true,
    total: freshItems.length,
    comments: freshItems.map((it) => sanitizeCommentForClient(it, "author_official")),
  };
}

export async function toggleModCommentsEnabled(context, { modId, enabled }) {
  const cleanId = validateModId(modId);
  const existing = await getModById(context, cleanId);
  if (!existing) {
    const err = new Error(`未找到已上架的 MOD: ${cleanId}`);
    err.status = 404;
    throw err;
  }
  const nextEnabled = enabled === undefined ? !existing.comments_enabled : Boolean(enabled);
  await patchModRecord(context, cleanId, {
    comments_enabled: nextEnabled,
    updated_at: new Date().toISOString(),
  });
  const freshItems = await fetchModCommentsRaw(context, cleanId);
  return {
    mod_id: cleanId,
    comments_enabled: nextEnabled,
    total: freshItems.length,
    comments: freshItems.map((it) => sanitizeCommentForClient(it, "author_official")),
  };
}

export function _resetCommentsCooldownForTests() {
  _cooldownMap.clear();
}

export function clearCommentsCooldownForTest() {
  _cooldownMap.clear();
}
