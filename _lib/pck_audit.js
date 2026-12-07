import { bytesToAscii, bytesToUtf8, toUint8Array } from "./bytes.js";

const MAX_PCK_FILES = 5000;
const MAX_PATH_LEN = 1024;
const MAX_TEXT_SCAN_BYTES = 2.5 * 1024 * 1024;
const MAX_FINDINGS = 60;

export const BLOCKED_EXTS = new Set([
  ".gdc",
  ".gde",
  ".dll",
  ".so",
  ".dylib",
  ".exe",
  ".bat",
  ".cmd",
  ".ps1",
  ".vbs",
  ".msi",
  ".sh",
  ".jar",
  ".py",
  ".gdextension",
]);

const TEXT_EXTS = new Set([".gd", ".tscn", ".tres", ".cfg", ".json", ".remap"]);

function getExtLower(pathStr) {
  const s = String(pathStr || "").toLowerCase();
  const slash = Math.max(s.lastIndexOf("/"), s.lastIndexOf("\\"));
  const base = slash >= 0 ? s.slice(slash + 1) : s;
  const dot = base.lastIndexOf(".");
  return dot >= 0 ? base.slice(dot) : "";
}

function readUint64AsNum(view, offset) {
  const lo = view.getUint32(offset, true);
  const hi = view.getUint32(offset + 4, true);
  return hi * 4294967296 + lo;
}

export function parsePckBuffer(input) {
  const buf = toUint8Array(input);
  if (buf.byteLength < 32) {
    throw new Error("文件过小，不是有效的 Godot PCK 包");
  }
  const magic = bytesToAscii(buf.subarray(0, 4));
  if (magic !== "GDPC") {
    throw new Error("文件魔数非 GDPC，禁止伪装后缀上传");
  }
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const verFmt = view.getUint32(4, true);
  const maj = view.getUint32(8, true);
  const min = view.getUint32(12, true);
  const patch = view.getUint32(16, true);

  let cursor = 20;
  let flags = 0;
  let fileBase = 0;
  if (verFmt >= 2) {
    flags = view.getUint32(cursor, true);
    cursor += 4;
    fileBase = readUint64AsNum(view, cursor);
    cursor += 8;
    if (verFmt >= 3) {
      const dirOffset = readUint64AsNum(view, cursor);
      if (dirOffset >= buf.byteLength) {
        throw new Error("PCK 目录偏移越界");
      }
      cursor = dirOffset;
    } else {
      cursor += 16 * 4;
    }
  } else {
    cursor += 16 * 4;
  }

  if ((flags & 1) !== 0) {
    return {
      godotVersion: `${maj}.${min}.${patch}`,
      verFmt,
      encrypted: true,
      entries: [],
    };
  }

  if (cursor + 4 > buf.byteLength) {
    throw new Error("PCK 目录表头损坏");
  }
  const fileCount = view.getUint32(cursor, true);
  cursor += 4;
  if (fileCount > MAX_PCK_FILES) {
    throw new Error(`PCK 内文件数过多 (${fileCount} > ${MAX_PCK_FILES})`);
  }

  const metaList = [];
  for (let i = 0; i < fileCount; i++) {
    if (cursor + 4 > buf.byteLength) {
      throw new Error("PCK 目录条目截断");
    }
    const plen = view.getUint32(cursor, true);
    cursor += 4;
    if (plen <= 0 || plen > MAX_PATH_LEN || cursor + plen + 32 > buf.byteLength) {
      throw new Error("PCK 路径长度越界或目录损坏");
    }
    const pathBytes = buf.subarray(cursor, cursor + plen);
    let zeroIdx = pathBytes.indexOf(0);
    if (zeroIdx < 0) zeroIdx = pathBytes.length;
    const relPath = bytesToUtf8(pathBytes.subarray(0, zeroIdx))
      .replace(/\\/g, "/")
      .replace(/^\/+/, "");
    cursor += plen;

    const off = readUint64AsNum(view, cursor);
    cursor += 8;
    const sz = readUint64AsNum(view, cursor);
    cursor += 8;
    cursor += 16; // md5
    let fflags = 0;
    if (verFmt >= 2) {
      if (cursor + 4 > buf.byteLength) {
        throw new Error("PCK 条目标志截断");
      }
      fflags = view.getUint32(cursor, true);
      cursor += 4;
    }
    metaList.push({ path: relPath, off, sz, fflags });
  }

  // Godot PCK v2/v3/v4 规范：独立 .pck 中条目偏移一律叠加 fileBase（v0/v1 时 fileBase=0）
  const entries = [];
  let hasEncryptedEntry = false;
  for (const m of metaList) {
    if ((m.fflags & 1) !== 0) {
      hasEncryptedEntry = true;
    }
    const actualOff = fileBase + m.off;
    if (actualOff < 0 || m.sz < 0 || actualOff + m.sz > buf.byteLength) {
      throw new Error(`PCK 条目越界: ${m.path}`);
    }
    const data = buf.subarray(actualOff, actualOff + m.sz);
    entries.push({ path: m.path, size: m.sz, flags: m.fflags, data });
  }

  return {
    godotVersion: `${maj}.${min}.${patch}`,
    verFmt,
    encrypted: hasEncryptedEntry,
    entries,
  };
}

const DANGER_RULES = [
  {
    code: "os_exec",
    label: "系统命令/外部进程调用",
    regex: /\bOS\.(execute|execute_with_pipe|create_process|create_instance|shell_open)\s*\(|\bJavaClassWrapper\b/,
  },
  {
    code: "secret_access",
    label: "疑似读取 API Key 或框架敏感配置",
    regex:
      /api_config\.json|framework_config\.json|usage_stats\.json|browser_profile|github_pat_|\bOS\.get_environment\s*\(\s*["'][^"']*(?:key|secret|token|pass|auth|appdata|home|user)[^"']*["']\s*\)|["']Authorization["']\s*[:=].*Bearer|FileAccess\.open\s*\([^)]*api_key/i,
  },
  {
    code: "ai_hijack",
    label: "疑似劫持 AIClient 或改写框架启动配置",
    regex:
      /\bAIClient\.(set_script|base_url\s*=|api_key\s*=|endpoint\s*=)|scripts\/core\/ai_client\.gd\.remap|_framework_bridge\.gd|override\.cfg/,
  },
  {
    code: "path_traversal",
    label: "越界路径或敏感系统目录访问",
    regex:
      /(FileAccess|DirAccess|load|ResourceLoader)[^\n]*(?:\.\.[/\\]|%APPDATA%|%LOCALAPPDATA%|[A-Za-z]:[/\\](?:Users|Windows|Program))/i,
  },
];

const WARN_RULES = [
  {
    code: "network_api",
    label: "包含 Godot 网络通信类（未见硬编码外发地址）",
    regex: /\b(HTTPRequest|HTTPClient|ENetMultiplayerPeer)\b/,
  },
  {
    code: "raw_socket_api",
    label: "包含底层 Socket / WebSocket 网络类",
    regex: /\b(StreamPeerTCP|StreamPeerTLS|PacketPeerUDP|WebSocketPeer|WebSocketClient)\b/,
  },
  {
    code: "external_url",
    label: "代码中出现硬编码外部 HTTP/HTTPS 链接",
    regex: /["']https?:\/\/[^\s"'<>]+["']/i,
  },
  {
    code: "dynamic_eval",
    label: "包含 Base64 解码或动态表达式执行",
    regex: /\bMarshalls\.base64_to_|\bExpression\.new\s*\(/,
  },
  {
    code: "env_read",
    label: "读取系统环境变量（已核对非高敏变量名）",
    regex: /\bOS\.get_environment\s*\(/,
  },
];

const FILE_ACCESS_RE = /\b(FileAccess|DirAccess)\b/;
const OBFUSCATED_BYTES_RE = /\bMarshalls\.base64_to_|\bExpression\.new\s*\(|\bString\.chr\s*\(|PackedByteArray\s*\(\s*\[/;
const READS_API_KEY_RE = /\bapi_key\b|\bAIClient\b/i;
const CORE_HOOK_RE = /\b(PromptBuilder|GameState|ScheduleManager|CardDB)\b.*\.(set_script|new\s*\()|\.remap$/;
const AUTOLOAD_RE = /^mods\/autoloads\/([^/]+\.gd)$/i;

export function auditPckBuffer(input, filename = "") {
  let parsed;
  try {
    parsed = parsePckBuffer(input);
  } catch (err) {
    return {
      level: "blocked",
      badge: "⛔ 拒绝接收",
      zero_network: false,
      blocked_reason: err.message || "PCK 解析失败",
      godot_version: "",
      file_count: 0,
      autoloads: [],
      remaps: [],
      files: [],
      capabilities: [],
      findings: [
        {
          severity: "blocked",
          code: "invalid_pck",
          label: "无效或损坏的 PCK 包",
          file: filename || "",
          line: 0,
          snippet: err.message || "parse failed",
        },
      ],
      summary: err.message || "PCK 解析失败",
    };
  }

  if (parsed.encrypted) {
    return {
      level: "blocked",
      badge: "⛔ 加密包拒收",
      zero_network: false,
      blocked_reason: "检测到加密 PCK，无法透明审计源码",
      godot_version: parsed.godotVersion,
      file_count: parsed.entries.length,
      autoloads: [],
      remaps: [],
      files: [],
      capabilities: [],
      findings: [
        {
          severity: "blocked",
          code: "encrypted_pck",
          label: "PCK 含加密标志位",
          file: filename || "",
          line: 0,
          snippet: "flags/fflags encrypted bit is set",
        },
      ],
      summary: "加密 PCK 包一律拒收，请上传未加密的明文 .gd 源码 MOD。",
    };
  }

  const findings = [];
  const blockedFiles = [];
  const filesList = [];
  const autoloads = [];
  const remaps = [];
  let hasNetwork = false;
  let hasExternalUrl = false;
  let hasRawSocket = false;
  let hasObfuscation = false;
  let hasApiKeyRef = false;
  let hasFileAccess = false;
  let hasCoreHook = false;
  let scannedBytes = 0;
  let truncatedScan = false;

  for (const entry of parsed.entries) {
    filesList.push(entry.path);
    const ext = getExtLower(entry.path);
    if (BLOCKED_EXTS.has(ext)) {
      blockedFiles.push(entry.path);
      if (findings.length < MAX_FINDINGS) {
        findings.push({
          severity: "blocked",
          code: "forbidden_ext",
          label: `含违禁二进制/可执行扩展名 (${ext})`,
          file: entry.path,
          line: 0,
          snippet: entry.path,
        });
      }
      continue;
    }

    const am = AUTOLOAD_RE.exec(entry.path);
    if (am) autoloads.push(am[1]);
    if (ext === ".remap") {
      remaps.push(entry.path);
      hasCoreHook = true;
    }

    if (!TEXT_EXTS.has(ext)) continue;
    if (scannedBytes >= MAX_TEXT_SCAN_BYTES) {
      truncatedScan = true;
      continue;
    }
    const sliceLen = Math.min(entry.data.byteLength, MAX_TEXT_SCAN_BYTES - scannedBytes);
    scannedBytes += sliceLen;
    if (sliceLen < entry.data.byteLength) truncatedScan = true;

    const text = bytesToUtf8(entry.data.subarray(0, sliceLen));
    const lines = text.split(/\r?\n/);

    for (let i = 0; i < lines.length; i++) {
      const lineRaw = lines[i];
      const trimmed = lineRaw.trim();
      if (!trimmed) continue;
      const isComment = trimmed.startsWith("#");

      if (!isComment) {
        if (FILE_ACCESS_RE.test(trimmed)) hasFileAccess = true;
        if (OBFUSCATED_BYTES_RE.test(trimmed)) hasObfuscation = true;
        if (READS_API_KEY_RE.test(trimmed)) hasApiKeyRef = true;
        if (CORE_HOOK_RE.test(trimmed) || ext === ".remap") hasCoreHook = true;
      }

      for (const rule of DANGER_RULES) {
        if (rule.regex.test(trimmed)) {
          // 忽略纯注释中非密钥字面量的普通说明，但 github_pat_ 与敏感文件名即便在注释也提示
          if (isComment && rule.code !== "secret_access") continue;
          if (findings.length < MAX_FINDINGS) {
            findings.push({
              severity: "danger",
              code: rule.code,
              label: rule.label,
              file: entry.path,
              line: i + 1,
              snippet: trimmed.slice(0, 180),
            });
          }
        }
      }

      if (!isComment) {
        for (const rule of WARN_RULES) {
          if (rule.regex.test(trimmed)) {
            if (rule.code === "network_api") {
              hasNetwork = true;
            } else if (rule.code === "raw_socket_api") {
              hasNetwork = true;
              hasRawSocket = true;
            } else if (rule.code === "external_url") {
              hasNetwork = true;
              hasExternalUrl = true;
            }
            if (findings.length < MAX_FINDINGS) {
              findings.push({
                severity: "warn",
                code: rule.code,
                label: rule.label,
                file: entry.path,
                line: i + 1,
                snippet: trimmed.slice(0, 180),
              });
            }
          }
        }
      }
    }
  }

  if (blockedFiles.length > 0) {
    return {
      level: "blocked",
      badge: "⛔ 含违禁文件已拒收",
      zero_network: false,
      blocked_reason: `包含禁止的文件类型：${blockedFiles.slice(0, 5).join(", ")}`,
      godot_version: parsed.godotVersion,
      file_count: filesList.length,
      autoloads,
      remaps,
      files: filesList.slice(0, 200),
      capabilities: ["含不可审计二进制/脚本"],
      findings,
      summary: `检出 ${blockedFiles.length} 个违禁文件（禁止 .gdc / .dll / .exe 等二进制或外部脚本），一票拒收。`,
    };
  }

  if (hasNetwork && (hasExternalUrl || hasRawSocket) && (hasFileAccess || hasApiKeyRef)) {
    findings.unshift({
      severity: "danger",
      code: "key_exfil_risk",
      label: "高危窃密特征：读取 Key/文件且包含硬编码外链或底层 Socket（疑似外传私密数据）",
      file: autoloads[0] || filesList[0] || "",
      line: 0,
      snippet: "Hardcoded URL/Socket combined with FileAccess or api_key reference",
    });
  } else if (hasNetwork && hasObfuscation) {
    findings.unshift({
      severity: "danger",
      code: "net_obfuscation",
      label: "高危混淆特征：存在网络请求且含 Base64/字节数组/字符拼接解码（疑似隐藏外发地址）",
      file: autoloads[0] || filesList[0] || "",
      line: 0,
      snippet: "Network API combined with Base64/ByteArray/chr obfuscation",
    });
  }

  if (truncatedScan) {
    findings.push({
      severity: "warn",
      code: "scan_truncated",
      label: "包内文本体积超过 2.5MB，部分超长资源已跳过全文扫描",
      file: "",
      line: 0,
      snippet: "Text scan budget exceeded 2.5MB",
    });
  }

  const hasDanger = findings.some((f) => f.severity === "danger");
  const hasWarn = findings.some((f) => f.severity === "warn");

  let level = "safe";
  let badge = "🟢 零联网绿标";
  if (hasDanger) {
    level = "danger";
    badge = "🔴 高危预警·需严审";
  } else if (hasWarn) {
    level = "warn";
    badge = "🟡 含外链/联网能力";
  }

  const capabilities = ["纯明文源码"];
  capabilities.push(hasNetwork ? "含网络/外链能力" : "零联网");
  if (hasFileAccess) capabilities.push("本地存档/配置读写");
  if (hasCoreHook) capabilities.push("核心脚本Hook");

  const summary =
    level === "safe"
      ? `通过全部 5 道静态安检（共 ${filesList.length} 项文件），纯明文源码且零联网，可放心食用。`
      : level === "warn"
      ? `检出 ${findings.filter((f) => f.severity === "warn").length} 项中危/联网提示，请站长审核源码确认用途。`
      : `检出 ${findings.filter((f) => f.severity === "danger").length} 项高危行为特征，强烈建议在 /admin 逐行核查源码后再决定是否上架。`;

  return {
    level,
    badge,
    zero_network: !hasNetwork && level === "safe",
    blocked_reason: "",
    godot_version: parsed.godotVersion,
    file_count: filesList.length,
    autoloads,
    remaps,
    files: filesList.slice(0, 200),
    capabilities,
    findings: findings.slice(0, MAX_FINDINGS),
    summary,
  };
}

export function extractScriptFromPck(input, targetPath = "") {
  const parsed = parsePckBuffer(input);
  const want = String(targetPath || "").trim().replace(/\\/g, "/").replace(/^\/+/, "");
  if (want) {
    const found = parsed.entries.find((e) => e.path === want);
    if (!found) return { ok: false, error: `PCK 内未找到文件: ${want}` };
    const ext = getExtLower(found.path);
    if (!TEXT_EXTS.has(ext)) {
      return { ok: false, error: `${found.path} 为二进制或非脚本资源 (${found.size} bytes)` };
    }
    const maxSlice = Math.min(found.data.byteLength, 400 * 1024);
    return {
      ok: true,
      path: found.path,
      size: found.size,
      truncated: found.size > maxSlice,
      content: bytesToUtf8(found.data.subarray(0, maxSlice)),
    };
  }

  const scripts = [];
  let totalBudget = 450 * 1024;
  for (const e of parsed.entries) {
    const ext = getExtLower(e.path);
    if (![".gd", ".remap", ".cfg"].includes(ext)) continue;
    const take = Math.min(e.data.byteLength, Math.min(120 * 1024, totalBudget));
    if (take <= 0) break;
    totalBudget -= take;
    scripts.push({
      path: e.path,
      size: e.size,
      truncated: e.size > take,
      content: bytesToUtf8(e.data.subarray(0, take)),
    });
  }
  return { ok: true, scripts };
}
