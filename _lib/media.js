export const MAX_COVER_BYTES = 2 * 1024 * 1024;
export const MAX_MANUAL_BYTES = Math.floor(3.5 * 1024 * 1024);

export function normalizeCoverFit(raw) {
  return String(raw || "").trim().toLowerCase() === "contain" ? "contain" : "cover";
}

export function safeDecodeHeader(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

export function validateCoverBuffer(buf, origFilename = "cover.webp") {
  const bytes = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || []);
  if (bytes.byteLength < 32 || bytes.byteLength > MAX_COVER_BYTES) {
    return {
      ok: false,
      error: `封面图大小需在 32 B ~ 2 MB 之间（当前 ${bytes.byteLength} 字节）`,
    };
  }

  let ext = "";
  let mime = "";
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    ext = "png";
    mime = "image/png";
  } else if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    // JPEG: FF D8 FF
    ext = "jpg";
    mime = "image/jpeg";
  } else if (
    bytes.byteLength >= 12 &&
    bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    bytes.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    // WebP: RIFF....WEBP
    ext = "webp";
    mime = "image/webp";
  } else {
    return {
      ok: false,
      error: "封面图格式仅支持标准 PNG / JPG / WebP 图片（文件魔数校验未通过）",
    };
  }

  const ts = Date.now().toString(36).slice(-6);
  const rand = Math.random().toString(36).slice(2, 5);
  return {
    ok: true,
    ext,
    mime,
    bytes,
    cleanName: String(origFilename || `cover.${ext}`).replace(/\\/g, "/").split("/").pop() || `cover.${ext}`,
    assetName: `cover_${ts}${rand}.${ext}`,
    size: bytes.byteLength,
  };
}

export function validateManualBuffer(buf, origFilename = "manual.pdf") {
  const bytes = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || []);
  if (bytes.byteLength < 1 || bytes.byteLength > MAX_MANUAL_BYTES) {
    return {
      ok: false,
      error: `说明书文件大小需在 1 B ~ 3.5 MB 之间（当前 ${bytes.byteLength} 字节）`,
    };
  }

  const base = String(origFilename || "").replace(/\\/g, "/").split("/").pop() || "manual";
  const cleanName = base.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").trim().slice(0, 80) || "manual";
  const lower = cleanName.toLowerCase();
  const ts = Date.now().toString(36).slice(-6);
  const rand = Math.random().toString(36).slice(2, 5);

  if (lower.endsWith(".pdf")) {
    const head = bytes.subarray(0, Math.min(bytes.byteLength, 1024)).toString("latin1");
    if (!head.includes("%PDF-")) {
      return { ok: false, error: "PDF 文件头无效（未检测到 %PDF- 标识）" };
    }
    return {
      ok: true,
      manualType: "pdf",
      ext: "pdf",
      mime: "application/pdf",
      bytes,
      cleanName,
      assetName: `manual_${ts}${rand}.pdf`,
      size: bytes.byteLength,
    };
  }

  if (lower.endsWith(".txt")) {
    if (bytes.includes(0x00)) {
      return { ok: false, error: "TXT 文件不能包含二进制 NUL 空字节" };
    }
    let decoded;
    try {
      decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      return { ok: false, error: "TXT 文本须为合法 UTF-8 编码" };
    }
    if (decoded.charCodeAt(0) === 0xfeff) {
      decoded = decoded.slice(1);
    }
    const utf8Buf = Buffer.from(decoded, "utf8");
    if (utf8Buf.byteLength > MAX_MANUAL_BYTES) {
      return { ok: false, error: "转换后 TXT 文本超过 3.5 MB 上限" };
    }
    return {
      ok: true,
      manualType: "txt",
      ext: "txt",
      mime: "text/plain; charset=utf-8",
      bytes: utf8Buf,
      cleanName,
      assetName: `manual_${ts}${rand}.txt`,
      size: utf8Buf.byteLength,
    };
  }

  return { ok: false, error: "说明书仅支持 .pdf 或 .txt 文件格式" };
}

export function isCoverAssetName(name) {
  return /^cover_[^/]+\.(webp|png|jpe?g)$/i.test(String(name || "").trim());
}

export function isManualAssetName(name) {
  return /^manual_[^/]+\.(pdf|txt)$/i.test(String(name || "").trim());
}

export function extractReleaseTagFromMod(mod) {
  if (!mod || typeof mod !== "object") return "";
  const mediaTag = String(mod.media_release_tag || "").trim();
  if (mediaTag) return mediaTag;
  const relTag = String(mod.release_tag || "").trim();
  if (relTag) return relTag;
  const dlUrl = String(mod.download_url || "").trim();
  const m = dlUrl.match(/\/releases\/download\/([^/]+)\//);
  if (m && m[1]) {
    try {
      return decodeURIComponent(m[1]);
    } catch {
      return m[1];
    }
  }
  return "";
}

export function guessMediaMime(urlOrName, kind = "cover", manualType = "") {
  const s = String(urlOrName || "").split("?")[0].trim().toLowerCase();
  if (kind === "manual") {
    const mt = String(manualType || "").trim().toLowerCase();
    if (mt === "pdf" || s.endsWith(".pdf")) return "application/pdf";
    return "text/plain; charset=utf-8";
  }
  if (s.endsWith(".png")) return "image/png";
  if (s.endsWith(".jpg") || s.endsWith(".jpeg")) return "image/jpeg";
  return "image/webp";
}
