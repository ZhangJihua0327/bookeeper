import { createHmac, randomBytes, scrypt, timingSafeEqual } from "node:crypto";

export const SESSION_COOKIE = "bookeeper_session";

export class AuthError extends Error {
  constructor(readonly status: number, message: string, readonly code = "account_error") {
    super(message);
  }
}

const parameters = { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
const prefix = "scrypt$32768$8$3";
let inFlight = 0;
async function derive(password: string, salt: Buffer) {
  if (inFlight >= 3) throw new AuthError(429, "当前登录请求较多，请稍后重试", "busy");
  inFlight++;
  try {
    return await new Promise<Buffer>((resolve, reject) => {
      scrypt(password, salt, 32, parameters, (err, value) => err ? reject(err) : resolve(value));
    });
  } finally {
    inFlight--;
  }
}

export function validateNewPassword(password: unknown): asserts password is string {
  if (typeof password !== "string" || !password.trim() || Array.from(password).length < 12 ||
      Array.from(password).length > 128) throw new AuthError(400, "密码需要 12 至 128 个字符，不能全为空格");
}

export async function hashPassword(password: string) {
  const salt = randomBytes(16);
  const hash = await derive(password, salt);
  return [prefix, salt.toString("base64url"), hash.toString("base64url")].join("$");
}

// 未命中的账号也执行相同的派生操作，错误提示统一。
export async function matchesPassword(password: unknown, encoded: string | undefined) {
  const bits = encoded?.split("$") ?? [];
  const valid = bits.length === 6 && bits.slice(0, 4).join("$") === prefix &&
    /^[\w-]{22}$/.test(bits[4]) && /^[\w-]{43}$/.test(bits[5]);
  const salt = valid ? Buffer.from(bits[4], "base64url") : Buffer.alloc(16);
  const expected = valid ? Buffer.from(bits[5], "base64url") : Buffer.alloc(32);
  const input = typeof password === "string" && password.length <= 4096 ? password : "";
  const actual = await derive(input, salt);
  return timingSafeEqual(expected, actual) && valid && input.length > 0;
}

export function digestToken(secret: string, token: string) {
  return createHmac("sha256", secret).update(token).digest("hex");
}

export function sessionToken(header: string | undefined) {
  for (const item of (header || "").split(";")) {
    const key = item.indexOf("=");
    if (key < 0 || item.slice(0, key).trim() !== SESSION_COOKIE) continue;
    const value = item.slice(key + 1).trim();
    return /^[A-Za-z0-9_-]{43}$/.test(value) ? value : "";
  }
  return "";
}

export function buildSessionCookie(token: string, options: { ttlMs: number; secure: boolean; remember: boolean }) {
  const parts = [SESSION_COOKIE + "=" + token, "Path=/", "HttpOnly", "SameSite=Lax"];
  if (options.remember) parts.push("Max-Age=" + Math.max(0, Math.floor(options.ttlMs / 1000)));
  if (options.secure) parts.push("Secure");
  return parts.join("; ");
}

export function createLoginLimiter(max: number, windowMs = 5 * 60 * 1000) {
  const attempts = new Map<string, { count: number; resetAt: number }>();
  return {
    check(key: string, now = Date.now()) {
      const entry = attempts.get(key);
      if (!entry || entry.resetAt <= now) {
        if (attempts.size >= 4096) {
          for (const [id, value] of attempts) if (value.resetAt <= now) attempts.delete(id);
          if (attempts.size >= 4096) throw new AuthError(429, "登录请求较多，请稍后再试", "rate_limited");
        }
        attempts.set(key, { count: 1, resetAt: now + windowMs });
        return;
      }
      if (++entry.count > max) throw new AuthError(429, "尝试次数过多，请稍后再试", "rate_limited");
    },
    reset(key: string) { attempts.delete(key); },
  };
}
