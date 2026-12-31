import type { IncomingMessage, ServerResponse } from "node:http";
import type { TLSSocket } from "node:tls";
import { randomBytes } from "node:crypto";
import {
  AuthError, buildSessionCookie, createLoginLimiter, digestToken, hashPassword, matchesPassword,
  sessionToken, validateNewPassword,
} from "./auth.js";
import { LastAdminError, MemoryAccountStore, type Account, type AccountStore, type AccountPatch } from "./account-store.js";
import type { AccountInfo, Role, SessionData } from "../shared/types.js";

type Settings = { appPassword: string; sessionSecret: string; sessionTtlMs: number; publicOrigin?: string };
type Reader = (request: IncomingMessage, limit: number) => Promise<Record<string, unknown>>;
type Sender = (response: ServerResponse, status: number, payload: unknown) => void;

export async function initializeAccounts(store: AccountStore, password: string) {
  if (await store.countAccounts()) return;
  if (!password.trim() || password.length > 4096) throw new Error("初次启动请设置 APP_PASSWORD 初始化管理员，账本不会匿名开放");
  await store.ensureAdminHash(await hashPassword(password));
}

function accountInfo(account: Account): AccountInfo {
  const { id, username, display_name, role, disabled, must_change, revision } = account;
  return { id, username, display_name, role, disabled, must_change, revision };
}

function sessionData(account?: Account, expires_at: number | null = null): SessionData {
  return { authenticated: !!account, passwordRequired: true, user: account ? accountInfo(account) : null, expires_at };
}

function displayName(value: unknown) {
  if (typeof value !== "string" || !value.trim() || Array.from(value.trim()).length > 40 || /[\x00-\x1f]/.test(value)) {
    throw new AuthError(400, "显示名需要 1 至 40 个字符");
  }
  return value.trim();
}

function readRole(value: unknown): Role {
  if (value === "admin" || value === "editor" || value === "viewer") return value;
  throw new AuthError(400, "请选择有效的权限");
}

function device(req: IncomingMessage, client: unknown) {
  if (client === "cli") return "Bookeeper CLI";
  const ua = req.headers["user-agent"] || "";
  const os = /iPhone|iPad/.test(ua) ? "iOS" : /Android/.test(ua) ? "Android" :
    /Windows/.test(ua) ? "Windows" : /Macintosh/.test(ua) ? "Mac" : /Linux/.test(ua) ? "Linux" : "";
  const family = /Edg\//.test(ua) ? "Edge" : /Firefox/.test(ua) ? "Firefox" :
    /Chrome/.test(ua) ? "Chrome" : /Safari/.test(ua) ? "Safari" : "网页";
  return [os, family].filter(Boolean).join(" · ");
}

function sameOrigin(request: IncomingMessage, method: string, origin: string) {
  if (method === "GET" || method === "HEAD") return;
  const headers = request.headers;
  let source = headers.origin;
  if (!source && headers.referer) {
    try { source = new URL(headers.referer).origin; } catch { source = "invalid"; }
  }
  if (headers["sec-fetch-site"] === "cross-site" || (source && source !== origin)) {
    throw new AuthError(403, "请从账本网站发起操作", "wrong_origin");
  }
  if (method !== "DELETE" && !/^application\/json(?:\s*;|$)/i.test(headers["content-type"] || "")) {
    throw new AuthError(415, "请使用 JSON 请求");
  }
}

function canUse(role: Role, method: string, path: string) {
  if (role === "admin") return true;
  if (method === "GET") {
    if (["/api/meta", "/api/dashboard", "/api/records"].includes(path)) return true;
    return role === "editor" && path === "/api/export.csv";
  }
  if (method === "POST" && path === "/api/pricing/quote") return true;
  if (role !== "editor") return false;
  if (method === "POST") return ["/api/records", "/api/records/batch", "/api/dicts"].includes(path);
  return method === "PUT" && /^\/api\/records\/\d+$/.test(path);
}

const expired = () => new AuthError(401, "请重新登录", "unauthorized");
const forbidden = () => new AuthError(403, "此账号无权执行该操作", "forbidden");
const conflict = () => new AuthError(409, "账号信息已变化，请刷新后再操作", "account_changed");

export function createAuthGateway(
  config: Settings, persistent: AccountStore | undefined, readJson: Reader, json: Sender,
) {
  const store = persistent ?? new MemoryAccountStore();
  let bootstrap: Promise<void> | undefined;
  const perUser = createLoginLimiter(10);
  const perClient = createLoginLimiter(40);
  const sensitive = createLoginLimiter(8);
  const ttl = Math.max(1000, Math.min(30 * 86400000, config.sessionTtlMs));
  const hash = (value: string) => digestToken(config.sessionSecret, value);
  const deviceId = (key: string) => hash("session-display:" + key).slice(0, 20);
  let tail = Promise.resolve();
  function serialize<T>(task: () => Promise<T>) {
    const done = tail.then(task);
    tail = done.then(() => {}, () => {});
    return done;
  }

  return async function auth(request: IncomingMessage, response: ServerResponse, path: string, method: string):
    Promise<true | { accountId: number }> {
    const proxy = String(request.headers["x-forwarded-proto"] || "").split(",")[0].trim();
    const secure = config.publicOrigin ? config.publicOrigin.startsWith("https://") :
      proxy === "https" || !!(request.socket as TLSSocket)?.encrypted;
    const origin = config.publicOrigin || ((secure ? "https://" : "http://") + request.headers.host);
    sameOrigin(request, method, origin);
    if (!persistent) await (bootstrap ??= initializeAccounts(store, config.appPassword));
    const token = sessionToken(request.headers.cookie);
    const key = token && hash(token);
    const reply = (data: unknown, status = 200) => {
      json(response, status, { ok: true, data });
      return true as const;
    };
    const read = async () => {
      const body = await readJson(request, 16 * 1024);
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new AuthError(400, "账号请求格式错误");
      return body;
    };

    async function issue(account: Account, remember: boolean, deviceName: string, expires?: number) {
      const now = Date.now();
      const expires_at = expires ?? (now + (remember ? ttl : Math.min(ttl, 12 * 3600000)));
      if (expires_at <= now) throw expired();
      const value = randomBytes(32).toString("base64url");
      const created = await store.createSession({
        user_id: account.id, token_hash: hash(value), created_at: now, last_seen: now, expires_at, device: deviceName,
      }, account.revision);
      if (!created) throw expired();
      if (key) await store.deleteSession(key);
      response.setHeader("Set-Cookie", buildSessionCookie(value, { ttlMs: expires_at - now, secure, remember }));
      return reply(sessionData(account, expires_at));
    }

    if (method === "POST" && path === "/api/login") {
      const body = await read();
      const username = typeof body.username === "string" ? body.username.trim().toLowerCase() :
        body.username === undefined ? "admin" : "";
      const client = String(request.headers["x-forwarded-for"] || "").split(",").at(-1)?.trim() ||
        request.socket?.remoteAddress || "unknown";
      perClient.check(client);
      const valid = /^[a-z0-9][a-z0-9._-]{2,31}$/.test(username);
      const limitKey = valid ? username : "invalid";
      perUser.check(limitKey);
      const user = valid ? await store.findByUsername(username) : null;
      const correct = await matchesPassword(body.password, user?.password_hash);
      if (!correct || !user || user.disabled) throw new AuthError(401, "账号或密码不正确", "bad_login");
      perUser.reset(limitKey);
      perClient.reset(client);
      return issue(user, body.remember !== false, device(request, body.client));
    }
    if (method === "POST" && path === "/api/logout") {
      if (key) await store.deleteSession(key);
      response.setHeader("Set-Cookie", buildSessionCookie("", { ttlMs: 0, secure, remember: true }));
      return reply(sessionData());
    }
    const auth = key ? await store.getSession(key, Date.now()) : null;
    if (method === "GET" && path === "/api/session") return reply(sessionData(auth?.account, auth?.session.expires_at));
    if (!auth) throw expired();
    const { account: me, session } = auth;
    const changePassword = path === "/api/account/password" && method === "POST";
    if (me.must_change && !changePassword) {
      throw new AuthError(403, "首次登录请先修改临时密码", "must_change");
    }
    async function recheck(password: unknown) {
      const id = String(me.id);
      sensitive.check(id);
      if (!(await matchesPassword(password, me.password_hash))) throw new AuthError(400, "当前密码不正确");
      sensitive.reset(id);
    }
    const withIdentity = <T>(task: () => Promise<T>) => serialize(async () => {
      const verified = await store.getSession(key, Date.now());
      if (verified?.account.revision !== me.revision) throw expired();
      return task();
    });

    if (changePassword) {
      const body = await read();
      await recheck(body.current_password);
      validateNewPassword(body.new_password);
      if (body.new_password === body.current_password) throw new AuthError(400, "新密码需与当前密码不同");
      const password_hash = await hashPassword(body.new_password);
      return withIdentity(async () => {
        const updated = await store.updateAccount(me.id, { password_hash, must_change: false }, me.revision);
        if (!updated) throw conflict();
        return issue(updated, session.expires_at - session.created_at > 12 * 3600000, session.device, session.expires_at);
      });
    }
    if (path === "/api/account/sessions" && method === "GET") {
      const rows = await store.listSessions(me.id, Date.now());
      return reply({ sessions: rows.map(({ token_hash, device, created_at, last_seen, expires_at }) => ({
        id: deviceId(token_hash), current: token_hash === key,
        device, created_at, last_seen, expires_at,
      })) });
    }
    if (path === "/api/account/revoke-others" && method === "POST") {
      return withIdentity(async () => reply({ revoked: await store.revokeOthers(me.id, key) }));
    }
    const revokeDevice = /^\/api\/account\/sessions\/([a-f0-9]{20})\/revoke$/.exec(path);
    if (method === "POST" && revokeDevice) {
      return withIdentity(async () => {
        const devices = await store.listSessions(me.id, Date.now());
        const target = devices.find(item => deviceId(item.token_hash) === revokeDevice[1]);
        if (!target) throw new AuthError(404, "登录会话已失效，请刷新设备列表");
        if (target.token_hash === key) throw new AuthError(400, "请使用退出登录来退出当前设备");
        return reply({ revoked: Number(await store.deleteSession(target.token_hash)) });
      });
    }
    if (!canUse(me.role, method, path)) throw forbidden();
    if (path === "/api/accounts" && method === "GET") {
      return reply({ accounts: (await store.listAccounts()).map(accountInfo) });
    }
    if (path === "/api/accounts" && method === "POST") {
      const body = await read();
      await recheck(body.current_password);
      const username = typeof body.username === "string" ? body.username.trim().toLowerCase() : "";
      if (!/^[a-z0-9][a-z0-9._-]{2,31}$/.test(username)) throw new AuthError(400, "账号需为 3 至 32 位英文、数字或 . _ -，以字母或数字开头");
      const display_name = displayName(body.display_name);
      const role = readRole(body.role);
      validateNewPassword(body.password);
      if (body.password === body.current_password) throw new AuthError(400, "临时密码不能使用自己的密码");
      const password_hash = await hashPassword(body.password);
      return withIdentity(async () => {
        const account = await store.createAccount({ username, display_name, role, password_hash, disabled: false, must_change: true });
        if (!account) throw new AuthError(409, "该账号已存在");
        return reply(accountInfo(account), 201);
      });
    }

    const match = /^\/api\/accounts\/([1-9]\d*)(\/revoke)?$/.exec(path);
    if (match && method === (match[2] ? "POST" : "PUT")) {
      const id = Number(match[1]);
      if (id === me.id) throw new AuthError(400, "不能在成员管理中修改自己，请使用个人账户设置");
      const body = await read();
      await recheck(body.current_password);
      const current = await store.findById(id);
      if (!current) throw new AuthError(404, "账号不存在");
      if (match[2]) return withIdentity(async () => reply({ revoked: await store.revokeAll(id) }));
      if (body.revision !== current.revision) throw conflict();
      const patch: AccountPatch = {};
      if (body.display_name !== undefined) patch.display_name = displayName(body.display_name);
      if (body.role !== undefined) patch.role = readRole(body.role);
      if (body.disabled !== undefined) {
        if (typeof body.disabled !== "boolean") throw new AuthError(400, "账号状态无效");
        patch.disabled = body.disabled;
      }
      if (body.password !== undefined) {
        validateNewPassword(body.password);
        if (body.password === body.current_password) throw new AuthError(400, "临时密码不能使用自己的密码");
        patch.password_hash = await hashPassword(body.password);
        patch.must_change = true;
      }
      if (!Object.keys(patch).length) throw new AuthError(400, "请选择要修改的账号信息");
      return withIdentity(async () => {
        try {
          const updated = await store.updateAccount(id, patch, current.revision);
          if (!updated) throw conflict();
          return reply(accountInfo(updated));
        } catch (error) {
          if (error instanceof LastAdminError) throw new AuthError(409, error.message);
          throw error;
        }
      });
    }
    return { accountId: me.id };
  };
}
