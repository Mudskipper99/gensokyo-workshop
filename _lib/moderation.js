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

export function normalizeForModeration(text) {
  const raw = String(text || "")
    .normalize("NFKC")
    .replace(ZERO_WIDTH_RE, "");
  const normRaw = raw.toLowerCase().replace(/\s+/g, " ").trim();
  const normCompact = raw.toLowerCase().replace(COMPACT_SEP_RE, "").trim();
  return { raw, normRaw, normCompact };
}

export function getExtraBlockWords(context) {
  const fromCtx = context && context.env && context.env.COMMENT_BLOCK_WORDS;
  const fromProc = typeof process !== "undefined" && process.env ? process.env.COMMENT_BLOCK_WORDS : "";
  const raw = String(fromCtx || fromProc || "").trim();
  if (!raw) return [];
  return raw
    .split(/[,;\r\n]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2);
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

export function checkTextCompliance(text, { fieldLabel = "内容", extraBlockWords = [], allowUrls = false } = {}) {
  const { normRaw, normCompact } = normalizeForModeration(text);
  if (!normCompact) {
    return { ok: false, blocked: true, category: "empty", error: `${fieldLabel}不能为空或全为符号` };
  }

  if (REPEAT_FLOOD_RE.test(normCompact)) {
    return {
      ok: false,
      blocked: true,
      category: "spam",
      error: `${fieldLabel}包含过多重复刷屏字符，请文明发言`,
    };
  }

  if (!allowUrls && (URL_SPAM_RE.test(normRaw) || CONTACT_SPAM_RE.test(normRaw))) {
    return {
      ok: false,
      blocked: true,
      category: "spam_ad",
      error: `${fieldLabel}包含外部网址或引流联系方式，已被系统自动拦截`,
    };
  }

  const hitPol = findMatchedTerm(normRaw, normCompact, POLITICAL_OR_ILLEGAL_TERMS);
  if (hitPol) {
    return {
      ok: false,
      blocked: true,
      category: "illegal",
      error: `${fieldLabel}包含违反法律法规或公序良俗的内容，已被系统自动过滤`,
    };
  }

  const hitPorn = findMatchedTerm(normRaw, normCompact, PORN_OR_SCAM_TERMS);
  if (hitPorn) {
    return {
      ok: false,
      blocked: true,
      category: "nsfw_scam",
      error: `${fieldLabel}包含低俗色情或引流广告违规词，已被系统自动过滤`,
    };
  }

  const hitAbuse = findMatchedTerm(normRaw, normCompact, ABUSE_TERMS);
  if (hitAbuse) {
    return {
      ok: false,
      blocked: true,
      category: "abuse",
      error: `${fieldLabel}包含不友善或人身攻击词汇，请保持礼貌交流`,
    };
  }

  if (Array.isArray(extraBlockWords) && extraBlockWords.length) {
    const hitExtra = findMatchedTerm(normRaw, normCompact, extraBlockWords);
    if (hitExtra) {
      return {
        ok: false,
        blocked: true,
        category: "custom_block",
        error: `${fieldLabel}触发站长自定义过滤规则，已被拦截`,
      };
    }
  }

  return { ok: true, blocked: false, category: "" };
}

export function moderateCommentInput({ nickname = "", content = "", extraBlockWords = [] } = {}) {
  const cleanNick = String(nickname || "").replace(ZERO_WIDTH_RE, "").trim();
  const cleanContent = String(content || "").replace(ZERO_WIDTH_RE, "").trim();

  if (cleanNick) {
    if (cleanNick.length > 24) {
      return { ok: false, blocked: true, category: "length", error: "昵称长度不能超过 24 字" };
    }
    const nickCheck = checkTextCompliance(cleanNick, {
      fieldLabel: "昵称",
      extraBlockWords,
      allowUrls: false,
    });
    if (!nickCheck.ok) return nickCheck;
  }

  if (cleanContent.length < 2 || cleanContent.length > 300) {
    return { ok: false, blocked: true, category: "length", error: "评论内容长度需在 2~300 字之间" };
  }

  const bodyCheck = checkTextCompliance(cleanContent, {
    fieldLabel: "评论内容",
    extraBlockWords,
    allowUrls: false,
  });
  if (!bodyCheck.ok) return bodyCheck;

  return {
    ok: true,
    blocked: false,
    nickname: cleanNick || "幻想乡旅人",
    content: cleanContent,
  };
}
