import { readLatestJsonAsset, writeVersionedJsonAsset } from "./data_store.js";

export const MODERATION_RULES_PREFIX = "moderation_rules";

const RULES_CACHE_TTL_MS = 20 * 1000;
const _rulesCache = new Map(); // repo -> { ts, rules }

const ZERO_WIDTH_RE = /[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff\u00ad]/g;
const COMPACT_SEP_RE = /[\s_\-.*|/\\·•~`'\"!@#$%^&()+=[\]{}<>?？!！,，。、:：;；]+/g;

// 分级违禁词库：避免误伤东方二次创作正常设定词（如 病娇/催眠/妖怪/幽灵/死神/血脉/魔法）
const POLITICAL_OR_ILLEGAL_TERMS = [
  "法轮功", "李洪志", "天安门事件", "六四事件", "八九学运", "台独", "藏独", "疆独", "港独",
  "颠覆国家政权", "推翻共产党", "反党反社会", "恐怖袭击", "制造炸药", "枪支弹药买卖",
  "买卖毒品", "冰毒", "海洛因", "迷奸药", "催情药水", "幼女色情", "炼铜资源", "儿童色情",
];

const PORN_OR_SCAM_TERMS = [
  "约炮", "裸聊", "嫖娼", "卖淫", "成人片", "黄片网站", "色情网站", "av女优资源",
  "草逼", "操逼", "肏屄", "日逼", "口交视频", "内射视频", "乱伦视频",
  "博彩网", "网络赌博", "澳门赌场", "太阳城赌", "兼职刷单", "日结高薪刷单",
  "加vx领资源", "加微领福利", "加qq看片", "代开发票", "黑客接单盗号",
];

const ABUSE_TERMS = [
  "草泥马", "操你妈", "肏你妈", "日你妈", "干你娘", "操你全家", "死全家", "全家死光",
  "户口本一页", "孤儿院出来的", "你妈死了", "nmsl", "cnm", "sb作者", "傻逼作者",
  "脑残作者", "弱智作者", "死妈", "滚出中国", "去死吧你", "废物东西", "畜生东西",
  "智障东西", "杂种", "狗娘养",
];

const URL_SPAM_RE = /(?:https?:\/\/|www\.)[^\s]{4,}/i;
const CONTACT_SPAM_RE = /(?:加|联系|私聊|vx|微信|微信号|qq|企鹅号)\s*[:：]?\s*[a-z0-9_-]{5,}/i;
const REPEAT_FLOOD_RE = /(.)\1{11,}/u;
const PHRASE_REPEAT_RE = /(.{1,6})\1{4,}/u;
const KEYBOARD_SMASH_ROWS = ["qwerty", "asdfgh", "zxcvbn", "qazwsx", "poiuyt", "lkjhgf", "mnbvcx"];

function parseIpHashList(input, maxItems = 500) {
  const parts = Array.isArray(input) ? input : String(input || "").split(/[,;\s\r\n]+/);
  const seen = new Set();
  const out = [];
  for (const p of parts) {
    const clean = String(p || "").trim().toLowerCase();
    if (!/^[a-f0-9]{8,64}$/.test(clean)) continue;
    if (seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= maxItems) break;
  }
  return out;
}

export function detectMeaninglessSpam(rawText, normRaw, normCompact) {
  const compact = String(normCompact || "");
  const raw = String(normRaw || "");
  if (!compact) return { hit: false };

  const phraseMatch = compact.match(PHRASE_REPEAT_RE);
  if (phraseMatch) {
    return {
      hit: true,
      reason: "请勿发送重复刷屏灌水内容",
      matched: phraseMatch[0].slice(0, 24),
    };
  }

  const chars = [...compact];
  if (chars.length >= 10 && new Set(chars).size <= 3) {
    return {
      hit: true,
      reason: "检测到低信息量重复字符灌水，已被自动拦截",
      matched: compact.slice(0, 24),
    };
  }

  if (/^\d{5,}$/.test(compact)) {
    return {
      hit: true,
      reason: "请勿发送纯数字无意义评论",
      matched: compact.slice(0, 24),
    };
  }

  const trimmedRaw = raw.trim();
  if (compact.length >= 10 && /^[a-z0-9]+$/i.test(trimmedRaw)) {
    const lower = trimmedRaw.toLowerCase();
    const rowHit = KEYBOARD_SMASH_ROWS.find((row) => lower.includes(row));
    if (rowHit) {
      return {
        hit: true,
        reason: "检测到无意义键盘乱敲或字母刷屏，已被自动拦截",
        matched: rowHit,
      };
    }
    const lettersOnly = lower.replace(/[^a-z]/g, "");
    if (lettersOnly.length >= 12) {
      const vowels = (lettersOnly.match(/[aeiouy]/g) || []).length;
      if (vowels / lettersOnly.length < 0.12) {
        return {
          hit: true,
          reason: "检测到无意义乱码字母刷屏，已被自动拦截",
          matched: lettersOnly.slice(0, 24),
        };
      }
    }
  }

  return { hit: false };
}

function escapeRegExp(str) {
  return String(str || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function getBuiltinModerationStats() {
  return {
    political_illegal: POLITICAL_OR_ILLEGAL_TERMS.length,
    porn_scam: PORN_OR_SCAM_TERMS.length,
    abuse: ABUSE_TERMS.length,
    total: POLITICAL_OR_ILLEGAL_TERMS.length + PORN_OR_SCAM_TERMS.length + ABUSE_TERMS.length,
  };
}

export function normalizeForModeration(text) {
  const raw = String(text || "")
    .normalize("NFKC")
    .replace(ZERO_WIDTH_RE, "");
  const normRaw = raw.toLowerCase().replace(/\s+/g, " ").trim();
  const normCompact = raw.toLowerCase().replace(COMPACT_SEP_RE, "").trim();
  return { raw, normRaw, normCompact };
}

export function parseWordList(input, { maxItems = 2000, minLen = 2, maxLen = 40 } = {}) {
  const parts = Array.isArray(input)
    ? input
    : String(input || "").split(/[,，;；\r\n]+/);
  const seen = new Set();
  const out = [];
  for (const item of parts) {
    const cleaned = String(item || "")
      .normalize("NFKC")
      .replace(ZERO_WIDTH_RE, "")
      .trim();
    if (!cleaned || cleaned.length < minLen || cleaned.length > maxLen) continue;
    const dedupKey = cleaned.toLowerCase().replace(COMPACT_SEP_RE, "").trim() || cleaned.toLowerCase();
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    out.push(cleaned);
    if (out.length >= maxItems) break;
  }
  return out;
}

export function createDefaultModerationRules() {
  return {
    schema_version: 1,
    updated_at: "",
    enable_builtin: true,
    enable_gibberish_filter: true,
    block_urls: true,
    block_contacts: true,
    global_comments_paused: false,
    custom_block_words: [],
    allow_words: [],
    banned_ip_hashes: [],
  };
}

export function normalizeModerationRules(raw) {
  const base = createDefaultModerationRules();
  if (!raw || typeof raw !== "object") return base;
  base.schema_version = 1;
  base.updated_at = String(raw.updated_at || "");
  base.enable_builtin = raw.enable_builtin === undefined ? true : Boolean(raw.enable_builtin);
  base.enable_gibberish_filter = raw.enable_gibberish_filter === undefined ? true : Boolean(raw.enable_gibberish_filter);
  base.block_urls = raw.block_urls === undefined ? true : Boolean(raw.block_urls);
  base.block_contacts = raw.block_contacts === undefined ? true : Boolean(raw.block_contacts);
  base.global_comments_paused = Boolean(raw.global_comments_paused);
  base.custom_block_words = parseWordList(raw.custom_block_words || []);
  base.allow_words = parseWordList(raw.allow_words || [], { maxItems: 500, minLen: 2, maxLen: 40 });
  base.banned_ip_hashes = parseIpHashList(raw.banned_ip_hashes || []);
  return base;
}

export async function loadDynamicModerationRules(repo, token, { forceRefresh = false } = {}) {
  if (!repo) return createDefaultModerationRules();
  const now = Date.now();
  const cached = _rulesCache.get(repo);
  if (!forceRefresh && cached && (now - cached.ts) < RULES_CACHE_TTL_MS && cached.rules) {
    return normalizeModerationRules(cached.rules);
  }
  if (!token) {
    return cached && cached.rules ? normalizeModerationRules(cached.rules) : createDefaultModerationRules();
  }
  try {
    const res = await readLatestJsonAsset(repo, token, MODERATION_RULES_PREFIX, { forceRefresh, timeoutMs: 8000 });
    const rules = normalizeModerationRules(res && res.exists ? res.data : null);
    _rulesCache.set(repo, { ts: Date.now(), rules });
    return rules;
  } catch {
    return cached && cached.rules ? normalizeModerationRules(cached.rules) : createDefaultModerationRules();
  }
}

export async function saveDynamicModerationRules(repo, token, patch = {}) {
  const current = await loadDynamicModerationRules(repo, token, { forceRefresh: true });
  const merged = {
    schema_version: 1,
    updated_at: new Date().toISOString(),
    enable_builtin: patch.enable_builtin === undefined ? current.enable_builtin : Boolean(patch.enable_builtin),
    enable_gibberish_filter: patch.enable_gibberish_filter === undefined
      ? current.enable_gibberish_filter
      : Boolean(patch.enable_gibberish_filter),
    block_urls: patch.block_urls === undefined ? current.block_urls : Boolean(patch.block_urls),
    block_contacts: patch.block_contacts === undefined ? current.block_contacts : Boolean(patch.block_contacts),
    global_comments_paused: patch.global_comments_paused === undefined
      ? current.global_comments_paused
      : Boolean(patch.global_comments_paused),
    custom_block_words: patch.custom_block_words === undefined
      ? current.custom_block_words
      : parseWordList(patch.custom_block_words),
    allow_words: patch.allow_words === undefined
      ? current.allow_words
      : parseWordList(patch.allow_words, { maxItems: 500, minLen: 2, maxLen: 40 }),
    banned_ip_hashes: patch.banned_ip_hashes === undefined
      ? current.banned_ip_hashes
      : parseIpHashList(patch.banned_ip_hashes),
  };
  const nextDoc = normalizeModerationRules(merged);
  nextDoc.updated_at = merged.updated_at;
  await writeVersionedJsonAsset(repo, token, MODERATION_RULES_PREFIX, nextDoc);
  _rulesCache.set(repo, { ts: Date.now(), rules: nextDoc });
  return nextDoc;
}

export function getExtraBlockWords(context) {
  const fromCtx = context && context.env && context.env.COMMENT_BLOCK_WORDS;
  const fromProc = typeof process !== "undefined" && process.env ? process.env.COMMENT_BLOCK_WORDS : "";
  const raw = String(fromCtx || fromProc || "").trim();
  if (!raw) return [];
  return parseWordList(raw, { maxItems: 500, minLen: 2, maxLen: 40 });
}

function findMatchedTerm(normRaw, normCompact, list) {
  for (const rawTerm of list) {
    const t = normalizeForModeration(rawTerm);
    if (!t.normCompact) continue;
    if (normCompact.includes(t.normCompact) || normRaw.includes(t.normRaw)) {
      return rawTerm;
    }
  }
  return "";
}

function stripAllowWords(rawText, allowWords = []) {
  const cleanAllow = parseWordList(allowWords, { maxItems: 500, minLen: 2, maxLen: 40 });
  if (!cleanAllow.length) return rawText;
  let working = String(rawText || "").normalize("NFKC").replace(ZERO_WIDTH_RE, "");
  const sorted = [...cleanAllow].sort((a, b) => b.length - a.length);
  for (const w of sorted) {
    const rx = new RegExp(escapeRegExp(w), "gi");
    working = working.replace(rx, " ");
  }
  return working;
}

export function checkTextCompliance(
  text,
  {
    fieldLabel = "内容",
    extraBlockWords = [],
    allowWords = [],
    allowUrls = false,
    allowContacts = false,
    enableBuiltin = true,
    enableGibberish = true,
    includeMatched = false,
  } = {}
) {
  const origNorm = normalizeForModeration(text);
  if (!origNorm.normCompact) {
    return { ok: false, blocked: true, category: "empty", error: `${fieldLabel}不能为空或全为符号` };
  }

  const scanSource = stripAllowWords(origNorm.raw, allowWords);
  const { normRaw, normCompact } = normalizeForModeration(scanSource);
  if (!normCompact) {
    return { ok: true, blocked: false, category: "" };
  }

  if (REPEAT_FLOOD_RE.test(normCompact)) {
    const out = {
      ok: false,
      blocked: true,
      category: "spam",
      error: `${fieldLabel}包含过多重复刷屏字符，请文明发言`,
    };
    if (includeMatched) out.matched_term = "连续重复刷屏字符";
    return out;
  }

  if (enableGibberish) {
    const gib = detectMeaninglessSpam(scanSource, normRaw, normCompact);
    if (gib.hit) {
      const out = {
        ok: false,
        blocked: true,
        category: "gibberish",
        error: `${fieldLabel}：${gib.reason}`,
      };
      if (includeMatched) out.matched_term = gib.matched || "无意义灌水";
      return out;
    }
  }

  if (!allowUrls) {
    const urlHit = normRaw.match(URL_SPAM_RE);
    if (urlHit) {
      const out = {
        ok: false,
        blocked: true,
        category: "spam_ad",
        error: `${fieldLabel}包含外部网址，已被系统自动拦截`,
      };
      if (includeMatched) out.matched_term = urlHit[0];
      return out;
    }
  }

  if (!allowContacts) {
    const contactHit = normRaw.match(CONTACT_SPAM_RE);
    if (contactHit) {
      const out = {
        ok: false,
        blocked: true,
        category: "spam_ad",
        error: `${fieldLabel}包含加微/加QQ引流联系方式，已被系统自动拦截`,
      };
      if (includeMatched) out.matched_term = contactHit[0];
      return out;
    }
  }

  if (enableBuiltin) {
    const hitPol = findMatchedTerm(normRaw, normCompact, POLITICAL_OR_ILLEGAL_TERMS);
    if (hitPol) {
      const out = {
        ok: false,
        blocked: true,
        category: "illegal",
        error: `${fieldLabel}包含违反法律法规或公序良俗的内容，已被系统自动过滤`,
      };
      if (includeMatched) out.matched_term = hitPol;
      return out;
    }

    const hitPorn = findMatchedTerm(normRaw, normCompact, PORN_OR_SCAM_TERMS);
    if (hitPorn) {
      const out = {
        ok: false,
        blocked: true,
        category: "nsfw_scam",
        error: `${fieldLabel}包含低俗色情或引流广告违规词，已被系统自动过滤`,
      };
      if (includeMatched) out.matched_term = hitPorn;
      return out;
    }

    const hitAbuse = findMatchedTerm(normRaw, normCompact, ABUSE_TERMS);
    if (hitAbuse) {
      const out = {
        ok: false,
        blocked: true,
        category: "abuse",
        error: `${fieldLabel}包含不友善或人身攻击词汇，请保持礼貌交流`,
      };
      if (includeMatched) out.matched_term = hitAbuse;
      return out;
    }
  }

  const mergedExtra = parseWordList(extraBlockWords, { maxItems: 2500, minLen: 2, maxLen: 40 });
  if (mergedExtra.length) {
    const hitExtra = findMatchedTerm(normRaw, normCompact, mergedExtra);
    if (hitExtra) {
      const out = {
        ok: false,
        blocked: true,
        category: "custom_block",
        error: `${fieldLabel}触发站长自定义过滤规则，已被拦截`,
      };
      if (includeMatched) out.matched_term = hitExtra;
      return out;
    }
  }

  return { ok: true, blocked: false, category: "" };
}

export function moderateCommentInput({
  nickname = "",
  content = "",
  extraBlockWords = [],
  rules = null,
  includeMatched = false,
} = {}) {
  const cleanNick = String(nickname || "").replace(ZERO_WIDTH_RE, "").trim();
  const cleanContent = String(content || "").replace(ZERO_WIDTH_RE, "").trim();

  const normalizedRules = rules ? normalizeModerationRules(rules) : null;
  const combinedExtra = [
    ...(Array.isArray(extraBlockWords) ? extraBlockWords : parseWordList(extraBlockWords)),
    ...((normalizedRules && normalizedRules.custom_block_words) || []),
  ];
  const allowWords = (normalizedRules && normalizedRules.allow_words) || [];
  const allowUrls = normalizedRules ? !normalizedRules.block_urls : false;
  const allowContacts = normalizedRules ? !normalizedRules.block_contacts : false;
  const enableBuiltin = normalizedRules ? normalizedRules.enable_builtin !== false : true;
  const enableGibberish = normalizedRules ? normalizedRules.enable_gibberish_filter !== false : true;

  const optsBase = {
    extraBlockWords: combinedExtra,
    allowWords,
    allowUrls,
    allowContacts,
    enableBuiltin,
    enableGibberish,
    includeMatched,
  };

  if (cleanNick) {
    if (cleanNick.length > 24) {
      return { ok: false, blocked: true, category: "length", error: "昵称长度不能超过 24 字" };
    }
    const nickCheck = checkTextCompliance(cleanNick, { ...optsBase, fieldLabel: "昵称" });
    if (!nickCheck.ok) return nickCheck;
  }

  if (cleanContent.length < 2 || cleanContent.length > 300) {
    return { ok: false, blocked: true, category: "length", error: "评论内容长度需在 2~300 字之间" };
  }

  const bodyCheck = checkTextCompliance(cleanContent, { ...optsBase, fieldLabel: "评论内容" });
  if (!bodyCheck.ok) return bodyCheck;

  return {
    ok: true,
    blocked: false,
    nickname: cleanNick || "幻想乡旅人",
    content: cleanContent,
  };
}
