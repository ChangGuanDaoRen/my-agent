// 内置远程入口的门锁：TOTP (RFC 6238) + 签名 cookie + 按 IP 失败锁定。
// 凭据只读 MY_KEY_DIR/vault.json 的 my-remote 区（区名沿用旧名，不改用户 vault）。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const B32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const TOTP_STEP_S = 30;
const TOTP_DIGITS = 6;
const TOTP_WINDOW = 1; // ±1 步容差
const COOKIE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 天
const LOCK_AFTER_FAILS = 5;
const LOCK_MS = 60 * 1000;
export const VAULT_SECTION = 'my-remote';
const HEX64 = /^[0-9a-fA-F]{64}$/;
const B32_KEY = /^[A-Z2-7]{16,}$/;

export function base32Decode(str) {
  const clean = String(str).toUpperCase().replace(/[\s=]/g, '');
  if (!clean) return Buffer.alloc(0);
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of clean) {
    const idx = B32_ALPHABET.indexOf(ch);
    if (idx < 0) throw new Error(`非法 base32 字符: ${ch}`);
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function hotp(key, counter, digits = TOTP_DIGITS) {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const mac = crypto.createHmac('sha1', key).update(buf).digest();
  const off = mac[mac.length - 1] & 0x0f;
  const code = ((mac[off] & 0x7f) << 24) | (mac[off + 1] << 16) | (mac[off + 2] << 8) | mac[off + 3];
  return String(code % 10 ** digits).padStart(digits, '0');
}

export function totpAt(key, unixSeconds = Date.now() / 1000, { step = TOTP_STEP_S, digits = TOTP_DIGITS } = {}) {
  return hotp(key, Math.floor(unixSeconds / step), digits);
}

function safeEq(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

export function verifyTotpCode(key, code, { time = Date.now(), window = TOTP_WINDOW, step = TOTP_STEP_S, digits = TOTP_DIGITS } = {}) {
  const clean = String(code ?? '').replace(/\D/g, '');
  if (clean.length !== digits) return false;
  const counter = Math.floor(time / 1000 / step);
  for (let d = -window; d <= window; d += 1) {
    if (safeEq(hotp(key, counter + d, digits), clean)) return true;
  }
  return false;
}

export function sha256Hex(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

export function defaultVaultFile() {
  return path.join(process.env.MY_KEY_DIR ?? path.join('C:', 'my', 'key'), 'vault.json');
}

function normalizeTotp(value) {
  return typeof value === 'string' ? value.toUpperCase().replace(/[\s=]/g, '') : '';
}

function resolveCookieTtlMs(data) {
  const envDays = Number(process.env.MY_AGENT_REMOTE_COOKIE_TTL_DAYS);
  const vaultDays = Number(data?.cookieTtlDays);
  const days = Number.isFinite(envDays) && envDays > 0 ? envDays
    : (Number.isFinite(vaultDays) && vaultDays > 0 ? vaultDays : 30);
  // 可配置有效期：1～90 天（越界夹回），避免误配成永久或瞬间过期。
  return Math.round(Math.min(Math.max(days, 1), 90) * 24 * 60 * 60 * 1000);
}

function validateCreds(data, where) {
  if (!data || typeof data !== 'object') throw new Error(`${where} 不是对象`);
  const secret = typeof data.secret === 'string' ? data.secret.trim() : '';
  if (!secret) throw new Error(`${where}.secret 为空`);
  if (/[\r\n]/.test(secret)) throw new Error(`${where}.secret 含换行`);
  const totp = normalizeTotp(data.totp);
  if (!totp) throw new Error(`${where}.totp 为空`);
  if (!B32_KEY.test(totp)) throw new Error(`${where}.totp 不是合法 base32`);
  const cookieKey = typeof data.cookieKey === 'string' ? data.cookieKey.trim() : '';
  if (!HEX64.test(cookieKey)) throw new Error(`${where}.cookieKey 必须是 64 位 hex`);
  return { secret, totp, cookieKey, cookieTtlMs: resolveCookieTtlMs(data) };
}

export function loadCreds({ file = defaultVaultFile(), section = VAULT_SECTION } = {}) {
  if (!fs.existsSync(file)) throw new Error(`找不到凭据文件：${file}`);
  let root;
  try {
    root = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`${file} 不是合法 JSON：${err.message}`);
  }
  const data = root && typeof root === 'object' ? root[section] : undefined;
  if (!data || typeof data !== 'object') throw new Error(`缺少 "${section}" 区：${file}`);
  return { creds: validateCreds(data, `${file} 的 ${section}`), file, section };
}

export function createRemoteAuth(options = {}) {
  const { creds, file, section } = loadCreds(options);
  const secretKey = HEX64.test(creds.secret)
    ? Buffer.from(creds.secret, 'hex')
    : Buffer.from(sha256Hex(creds.secret), 'hex');
  const totpSecret = base32Decode(creds.totp);
  const cookieKey = Buffer.from(creds.cookieKey, 'hex');
  const secretDigest = Buffer.from(sha256Hex(creds.secret), 'utf8');
  const now = options.now || (() => Date.now());
  const locks = new Map();
  // 已签发 cookie 的会话表（sid → { exp, createdAt }）：
  // 撤销当前会话 / 全部会话靠它；只在进程内存里，面板重启后需要重新登录（凭据轮换同理使旧签名失效）。
  const sessions = new Map();
  const cookieTtlMs = Math.max(60_000, Number(options.cookieTtlMs) > 0 ? Number(options.cookieTtlMs) : creds.cookieTtlMs);

  function pruneSessions() {
    const t = now();
    for (const [sid, item] of sessions) {
      if (item.exp <= t) sessions.delete(sid);
    }
  }

  function verifySecret(input) {
    const given = Buffer.from(sha256Hex(typeof input === 'string' ? input.trim() : ''), 'utf8');
    return given.length === secretDigest.length && crypto.timingSafeEqual(given, secretDigest);
  }

  function lockState(ip) {
    const st = locks.get(ip);
    if (!st) return { fails: 0, lockedUntil: 0 };
    if (st.lockedUntil && st.lockedUntil <= now()) {
      locks.delete(ip);
      return { fails: 0, lockedUntil: 0 };
    }
    return st;
  }

  function isLocked(ip) {
    const st = lockState(ip);
    const left = st.lockedUntil - now();
    return left > 0 ? { locked: true, retryAfterMs: left } : { locked: false, retryAfterMs: 0 };
  }

  function recordFailure(ip) {
    if (locks.size > 4096) {
      for (const [key, value] of locks) {
        if (!value.lockedUntil || value.lockedUntil <= now()) locks.delete(key);
      }
    }
    const st = lockState(ip) || { fails: 0, lockedUntil: 0 };
    const fails = (st.fails || 0) + 1;
    const lockedUntil = fails >= LOCK_AFTER_FAILS ? now() + LOCK_MS : 0;
    locks.set(ip, { fails, lockedUntil });
    return { fails, locked: lockedUntil > 0, lockedUntil };
  }

  function recordSuccess(ip) {
    locks.delete(ip);
  }

  function verifyTotp(code, ip = 'default') {
    if (isLocked(ip).locked) return false;
    const ok = verifyTotpCode(totpSecret, code, { time: now() });
    if (ok) {
      recordSuccess(ip);
      return true;
    }
    recordFailure(ip);
    return false;
  }

  function b64url(buf) {
    return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function unb64url(str) {
    const s = String(str).replace(/-/g, '+').replace(/_/g, '/');
    return Buffer.from(s + '='.repeat((4 - (s.length % 4)) % 4), 'base64');
  }

  function hmac(payload) {
    return crypto.createHmac('sha256', cookieKey).update(payload).digest();
  }

  // 格式：v1.<expMs>.<sidHex>.<sigB64url>；sid 登记进 sessions，撤销后立即失效。
  function makeCookie(ttlMs = cookieTtlMs) {
    pruneSessions();
    const exp = now() + ttlMs;
    const nonce = crypto.randomBytes(12).toString('hex');
    sessions.set(nonce, { exp, createdAt: now() });
    const payload = `v1.${exp}.${nonce}`;
    return `${payload}.${b64url(hmac(payload))}`;
  }

  function checkCookie(value) {
    if (typeof value !== 'string' || !value) return { ok: false, reason: 'empty' };
    const parts = value.split('.');
    if (parts.length !== 4 || parts[0] !== 'v1') return { ok: false, reason: 'malformed' };
    const [ver, expStr, nonce, sig] = parts;
    const payload = `${ver}.${expStr}.${nonce}`;
    let given;
    try {
      given = unb64url(sig);
    } catch {
      return { ok: false, reason: 'malformed' };
    }
    const want = hmac(payload);
    if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) return { ok: false, reason: 'bad-signature' };
    const exp = Number(expStr);
    if (!Number.isFinite(exp)) return { ok: false, reason: 'malformed' };
    if (exp <= now()) return { ok: false, reason: 'expired', exp };
    const session = sessions.get(nonce);
    if (!session) return { ok: false, reason: 'revoked' };
    if (session.exp <= now()) {
      sessions.delete(nonce);
      return { ok: false, reason: 'expired', exp: session.exp };
    }
    return { ok: true, exp, sid: nonce };
  }

  /** 撤销一个会话（当前会话退出/撤销用）。 */
  function revokeSession(sid) {
    if (!sid) return false;
    return sessions.delete(String(sid));
  }

  /** 撤销全部会话。返回被撤销的数量。 */
  function revokeAllSessions() {
    const count = sessions.size;
    sessions.clear();
    return count;
  }

  function sessionCount() {
    pruneSessions();
    return sessions.size;
  }

  return {
    file,
    section,
    verifySecret,
    verifyTotp,
    isLocked,
    recordFailure,
    recordSuccess,
    makeCookie,
    checkCookie,
    revokeSession,
    revokeAllSessions,
    sessionCount,
    currentCode: () => totpAt(totpSecret, now() / 1000),
    constants: { TOTP_STEP_S, TOTP_DIGITS, TOTP_WINDOW, COOKIE_TTL_MS: cookieTtlMs, LOCK_AFTER_FAILS, LOCK_MS },
  };
}

export default createRemoteAuth;
