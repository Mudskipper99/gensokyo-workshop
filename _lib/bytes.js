const _utf8Enc = new TextEncoder();
const _utf8Dec = new TextDecoder("utf-8", { fatal: false });

export function utf8ToBytes(str) {
  return _utf8Enc.encode(String(str || ""));
}

export function bytesToUtf8(input) {
  return _utf8Dec.decode(toUint8Array(input));
}

export function toUint8Array(input) {
  if (input instanceof Uint8Array) {
    return input;
  }
  if (input instanceof ArrayBuffer) {
    return new Uint8Array(input);
  }
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  if (typeof input === "string") {
    return utf8ToBytes(input);
  }
  if (Array.isArray(input)) {
    return Uint8Array.from(input);
  }
  return new Uint8Array(0);
}

export function concatBytes(chunks) {
  const arrs = (chunks || []).map((c) => toUint8Array(c));
  let total = 0;
  for (const a of arrs) total += a.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const a of arrs) {
    out.set(a, offset);
    offset += a.byteLength;
  }
  return out;
}

export function bytesToAscii(input) {
  const bytes = toUint8Array(input);
  const parts = [];
  const chunk = 8192;
  for (let i = 0; i < bytes.byteLength; i += chunk) {
    const sub = bytes.subarray(i, i + chunk);
    let s = "";
    for (let j = 0; j < sub.length; j++) {
      s += String.fromCharCode(sub[j] & 0x7f);
    }
    parts.push(s);
  }
  return parts.join("");
}

export function bytesToLatin1(input) {
  const bytes = toUint8Array(input);
  const parts = [];
  const chunk = 8192;
  for (let i = 0; i < bytes.byteLength; i += chunk) {
    const sub = bytes.subarray(i, i + chunk);
    parts.push(String.fromCharCode.apply(null, sub));
  }
  return parts.join("");
}

export function bytesToBase64(input) {
  const bytes = toUint8Array(input);
  if (!bytes.byteLength) return "";
  const bin = bytesToLatin1(bytes);
  return btoa(bin);
}

export function base64ToBytes(b64) {
  const clean = String(b64 || "")
    .replace(/\s+/g, "")
    .replace(/-/g, "+")
    .replace(/_/g, "/");
  if (!clean) return new Uint8Array(0);
  const padLen = (4 - (clean.length % 4)) % 4;
  const padded = clean + "=".repeat(padLen);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i) & 0xff;
  }
  return out;
}

export function utf8ToBase64(str) {
  return bytesToBase64(utf8ToBytes(str));
}

export function base64ToUtf8(b64) {
  return bytesToUtf8(base64ToBytes(b64));
}

export function bytesToBase64Url(input) {
  return bytesToBase64(input).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function utf8ToBase64Url(str) {
  return bytesToBase64Url(utf8ToBytes(str));
}

export function base64UrlToUtf8(b64url) {
  return base64ToUtf8(b64url);
}

export function bytesToHex(input) {
  const bytes = toUint8Array(input);
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

export function randomBytes(len = 18) {
  const n = Math.max(0, Math.floor(Number(len) || 0));
  const out = new Uint8Array(n);
  if (n > 0) {
    crypto.getRandomValues(out);
  }
  return out;
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr(x, n) {
  return (x >>> n) | (x << (32 - n));
}

export function sha256BytesSync(input) {
  const msg = toUint8Array(input);
  const len = msg.byteLength;
  const totalLen = Math.ceil((len + 9) / 64) * 64;
  const padded = new Uint8Array(totalLen);
  padded.set(msg, 0);
  padded[len] = 0x80;

  const bitLenHi = Math.floor((len * 8) / 4294967296);
  const bitLenLo = (len * 8) >>> 0;
  const dv = new DataView(padded.buffer);
  dv.setUint32(totalLen - 8, bitLenHi, false);
  dv.setUint32(totalLen - 4, bitLenLo, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < totalLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = dv.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ ((~e) & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, h0, false);
  outView.setUint32(4, h1, false);
  outView.setUint32(8, h2, false);
  outView.setUint32(12, h3, false);
  outView.setUint32(16, h4, false);
  outView.setUint32(20, h5, false);
  outView.setUint32(24, h6, false);
  outView.setUint32(28, h7, false);
  return out;
}

export function sha256HexSync(input) {
  return bytesToHex(sha256BytesSync(input));
}

export function hmacSha256BytesSync(keyInput, msgInput) {
  let key = toUint8Array(keyInput);
  if (key.byteLength > 64) {
    key = sha256BytesSync(key);
  }
  const paddedKey = new Uint8Array(64);
  paddedKey.set(key, 0);

  const ipad = new Uint8Array(64);
  const opad = new Uint8Array(64);
  for (let i = 0; i < 64; i++) {
    ipad[i] = paddedKey[i] ^ 0x36;
    opad[i] = paddedKey[i] ^ 0x5c;
  }
  const inner = sha256BytesSync(concatBytes([ipad, toUint8Array(msgInput)]));
  return sha256BytesSync(concatBytes([opad, inner]));
}

export async function sha256HexAsync(input) {
  const bytes = toUint8Array(input);
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest("SHA-256", copy.buffer);
  return bytesToHex(new Uint8Array(digest));
}
