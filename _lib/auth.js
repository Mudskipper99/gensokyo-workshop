import crypto from "node:crypto";

export function getEnv(context, key, fallback = "") {
  const fromCtx = context && context.env && context.env[key];
  if (fromCtx !== undefined && fromCtx !== null && String(fromCtx).trim() !== "") {
    return String(fromCtx).trim();
  }
  const fromProc = typeof process !== "undefined" && process.env ? process.env[key] : undefined;
  if (fromProc !== undefined && fromProc !== null && String(fromProc).trim() !== "") {
    return String(fromProc).trim();
  }
  return fallback;
}

export function timingSafeEqualStr(a, b) {
  const sa = String(a || "");
  const sb = String(b || "");
  if (!sa || !sb) return false;
  const ba = Buffer.from(sa, "utf8");
  const bb = Buffer.from(sb, "utf8");
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

export function sha256Hex(input) {
  const hash = crypto.createHash("sha256");
  if (Buffer.isBuffer(input) || ArrayBuffer.isView(input)) {
    hash.update(input);
  } else {
    hash.update(String(input || ""), "utf8");
  }
  return hash.digest("hex").toLowerCase();
}

export const MAX_DESC_LEN = 4000;

export const WEAK_MASTER_KEYS = new Set([
  "12345678",
  "123456789",
  "1234567890",
  "88888888",
  "00000000",
  "password",
  "qwertyui",
  "abcdefgh",
  "touhou123",
]);

export function normalizeAuthorId(raw) {
  return String(raw || "").trim();
}

export function validateAuthorCredentials(authorId, masterKey) {
  const aid = normalizeAuthorId(authorId);
  if (aid.length < 2 || aid.length > 32) {
    return { ok: false, error: "作者代号长度需在 2~32 字之间" };
  }
  if (/[\x00-\x1f:]/.test(aid)) {
    return { ok: false, error: "作者代号不能包含冒号(:)或控制字符" };
  }
  const mk = String(masterKey || "").trim();
  if (mk.length < 8 || mk.length > 64) {
    return { ok: false, error: "通用更新码长度需在 8~64 位之间" };
  }
  if (WEAK_MASTER_KEYS.has(mk.toLowerCase()) || /^(.)\1+$/.test(mk)) {
    return { ok: false, error: "通用更新码过于简单，请设置更安全的组合（至少 8 位且非纯重复/连续弱口令）" };
  }
  return { ok: true, authorId: aid, masterKey: mk };
}

export function deriveAuthorKeyHash(authorId, masterKey) {
  const aid = normalizeAuthorId(authorId).toLowerCase();
  const mk = String(masterKey || "").trim();
  if (!aid || !mk) return "";
  return sha256Hex(`gsk_author_v2:${aid}:${mk}`);
}

export function verifyModCredential(existingMod, { updateKey = "", authorId = "", masterKey = "" } = {}) {
  if (!existingMod || !existingMod.update_key_hash) return false;
  const legacy = String(updateKey || "").trim();
  if (legacy && timingSafeEqualStr(sha256Hex(legacy), existingMod.update_key_hash)) {
    return true;
  }
  const aid = normalizeAuthorId(authorId);
  const mk = String(masterKey || "").trim();
  if (aid && mk) {
    const h = deriveAuthorKeyHash(aid, mk);
    if (h && timingSafeEqualStr(h, existingMod.update_key_hash)) {
      return true;
    }
  }
  return false;
}

export function randomTokenStr(bytesLen = 18) {
  return crypto.randomBytes(bytesLen).toString("base64url");
}

function getSigningSecret(envCtx) {
  const adminSec = getEnv(envCtx, "ADMIN_SECRET", "");
  const ghToken = getEnv(envCtx, "GITHUB_TOKEN", "");
  const seed = adminSec || ghToken || "gensokyo-local-fallback";
  return crypto.createHash("sha256").update("gsk_hmac_v1:" + seed, "utf8").digest();
}

export function signUploadToken(envCtx, payloadObj, ttlSeconds = 1200) {
  const nowSec = Math.floor(Date.now() / 1000);
  const fullPayload = {
    ...payloadObj,
    iat: nowSec,
    exp: nowSec + Math.max(60, Number(ttlSeconds) || 1200),
  };
  const bodyB64 = Buffer.from(JSON.stringify(fullPayload), "utf8").toString("base64url");
  const sig = crypto.createHmac("sha256", getSigningSecret(envCtx)).update(bodyB64).digest("base64url");
  return `${bodyB64}.${sig}`;
}

export function verifyUploadToken(envCtx, token) {
  if (!token || typeof token !== "string") {
    return { ok: false, error: "缺少上传令牌" };
  }
  const parts = token.split(".");
  if (parts.length !== 2) {
    return { ok: false, error: "上传令牌格式非法" };
  }
  const [bodyB64, sigB64] = parts;
  const expectedSig = crypto.createHmac("sha256", getSigningSecret(envCtx)).update(bodyB64).digest("base64url");
  if (!timingSafeEqualStr(sigB64, expectedSig)) {
    return { ok: false, error: "上传令牌签名校验失败" };
  }
  try {
    const payload = JSON.parse(Buffer.from(bodyB64, "base64url").toString("utf8"));
    const nowSec = Math.floor(Date.now() / 1000);
    if (!payload.exp || nowSec > Number(payload.exp)) {
      return { ok: false, error: "上传会话已过期，请重新发起上传" };
    }
    return { ok: true, payload };
  } catch (err) {
    return { ok: false, error: "上传令牌载荷解析失败" };
  }
}

export function isWhitelistedKey(context, key) {
  const candidate = String(key || "").trim();
  if (!candidate) return false;
  const raw = getEnv(context, "WHITELIST_KEYS", "");
  if (!raw) return false;
  const list = raw
    .split(/[,;\r\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  for (const item of list) {
    if (timingSafeEqualStr(candidate, item)) {
      return true;
    }
  }
  return false;
}

export function shouldAutoApprove(context, auditLevel, whitelisted = false) {
  const lvl = String(auditLevel || "").toLowerCase();
  // 含违禁二进制/加密包(blocked)永远禁止接收
  if (lvl === "blocked") {
    return false;
  }
  // 白名单口令校验通过：熟人信任通道，safe / warn / danger 全部免审直接上架
  if (whitelisted) {
    return true;
  }
  // 非白名单通道：高危风险(danger)一律进人工复核
  if (lvl === "danger") {
    return false;
  }
  const policy = getEnv(context, "AUTO_APPROVE_LEVEL", "none").toLowerCase();
  if (policy === "warn") {
    return lvl === "safe" || lvl === "warn";
  }
  if (policy === "safe" || policy === "1" || policy === "true") {
    return lvl === "safe";
  }
  return false;
}

export function checkAdminSecret(context) {
  const expected = getEnv(context, "ADMIN_SECRET", "");
  if (!expected) {
    return { ok: false, status: 500, error: "服务端未配置 ADMIN_SECRET 环境变量" };
  }
  const provided = context.request.headers.get("X-Admin-Secret") || "";
  if (!timingSafeEqualStr(provided, expected)) {
    return { ok: false, status: 401, error: "站长口令错误或未登录" };
  }
  return { ok: true };
}

export function corsHeaders(extra = {}) {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Admin-Secret, X-Filename, X-Update-Key, X-Author-Id, X-Master-Key, X-Mod-Id, X-Media-Kind, X-Cover-Fit",
    ...extra,
  };
}

export function jsonResponse(obj, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: corsHeaders({
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders,
    }),
  });
}

export function optionsResponse() {
  return new Response(null, {
    status: 204,
    headers: corsHeaders(),
  });
}
