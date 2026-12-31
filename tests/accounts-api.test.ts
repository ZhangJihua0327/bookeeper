import assert from "node:assert/strict";
import http from "node:http";
import test, { type TestContext } from "node:test";

import { MemoryAccountStore } from "../src/server/account-store.js";
import { initializeAccounts } from "../src/server/accounts.js";
import { createApp } from "../src/server/app.js";
import { hashPassword } from "../src/server/auth.js";
import { MemoryStore } from "../src/server/memory-store.js";
import { migrateAndSeed } from "../src/server/seed.js";
import type { AccountInfo, DecoratedRecord, SessionData } from "../src/shared/types.js";

const initial = "test-initial-only";
const temporary = "test-temporary-only";
const personal = "test-personal-only";
const publicOrigin = "https://ledger.example.invalid";
const row = { scope: "pump", entry_date: "2026-11-15", customer_name: "测试甲厂", truck_model: "一号", volume: 20 };

type Options = {
  method?: string;
  body?: unknown;
  cookie?: string;
  headers?: Record<string, string>;
  status?: number;
};

async function fixture(t: TestContext, accounts = new MemoryAccountStore(), appPassword = initial) {
  const store = new MemoryStore();
  const logger = { info() {}, error() {} };
  const config = { appPassword, sessionSecret: "test-session-only", sessionTtlMs: 86400000, timeZone: "Asia/Shanghai", publicOrigin };
  await migrateAndSeed(store, logger);
  await initializeAccounts(accounts, appPassword);
  const server = http.createServer(createApp({ accounts, config, store, logger }));
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const base = "http://127.0.0.1:" + address.port;

  async function request<T = unknown>(path: string, options: Options = {}) {
    const { cookie, body, status = 200, method = body === undefined ? "GET" : "POST" } = options;
    const headers: Record<string, string> = { ...options.headers };
    if (cookie) headers.Cookie = cookie;
    if (body !== undefined) headers["Content-Type"] ??= "application/json";
    const response = await fetch(base + path, { method, headers, body: JSON.stringify(body) });
    const text = await response.text();
    assert.equal(response.status, status, method + " " + path);
    assert.doesNotMatch(text, /"(password_hash|token_hash|password|current_password|new_password)"\s*:/);
    const json = response.headers.get("content-type")?.includes("application/json")
      ? JSON.parse(text) as { data: T; code?: string } : null;
    const setCookie = response.headers.get("set-cookie") ?? "";
    return { data: json?.data, code: json?.code, setCookie, cookie: setCookie.split(";")[0] };
  }

  async function login(username = "admin", password = initial, remember = true) {
    const res = await request<SessionData>("/api/login", {
      body: { username, password, remember }, headers: { Origin: publicOrigin },
    });
    assert.ok(res.data?.authenticated && res.data.user);
    assert.match(res.cookie, /^bookeeper_session=[\w-]+$/);
    return { cookie: res.cookie, user: res.data.user, expires: res.data.expires_at, setCookie: res.setCookie };
  }

  async function stale(cookie: string) {
    const state = await request<SessionData>("/api/session", { cookie });
    assert.equal(state.data?.authenticated, false);
    assert.equal(state.data?.user, null);
    assert.equal((await request("/api/meta", { cookie, status: 401 })).code, "unauthorized");
  }

  return { accounts, store, request, login, stale };
}

test("管理员首次初始化、旧会话失效、改密及重启后不恢复环境中的密码", async t => {
  const accounts = new MemoryAccountStore();
  await assert.rejects(initializeAccounts(accounts, "  "));
  const { login, request, stale } = await fixture(t, accounts);
  await stale("bookeeper_session=legacy-cookie.invalid");
  const admin = await login();
  assert.equal(admin.user.role, "admin");
  assert.equal(admin.user.must_change, false);
  assert.match(admin.setCookie, /HttpOnly/);
  assert.match(admin.setCookie, /Secure/);
  assert.match(admin.setCookie, /SameSite=Lax/);
  assert.match(admin.setCookie, /Max-Age=/);
  const other = await login("admin", initial, false);
  assert.doesNotMatch(other.setCookie, /Max-Age=/);
  const change = { current_password: initial, new_password: personal };
  for (const body of [{ ...change, current_password: "incorrect" }, { ...change, new_password: initial },
    { ...change, new_password: "short" }]) {
    await request("/api/account/password", { cookie: admin.cookie, body, status: 400 });
  }
  const updated = await request<SessionData>("/api/account/password", { cookie: admin.cookie, body: change });
  assert.ok(updated.cookie && updated.cookie !== admin.cookie);
  assert.equal(updated.data?.expires_at, admin.expires);
  await stale(admin.cookie);
  await stale(other.cookie);
  await request("/api/meta", { cookie: updated.cookie });

  // 复用持久层、重新创建应用，模拟重启。环境密码只负责首次初始化。
  const restart = await fixture(t, accounts);
  await restart.request("/api/login", { body: { username: "admin", password: initial }, status: 401 });
  const active = await restart.login("admin", personal);
  const logout = await restart.request("/api/logout", { cookie: active.cookie, body: {} });
  assert.match(logout.setCookie, /Max-Age=0/);
  await restart.stale(active.cookie);
});

test("新增成员须验证管理员密码，临时密码只能用于修改密码，改权与停用撤销登录", async t => {
  const { request, login, stale } = await fixture(t);
  const admin = await login();
  const cookie = admin.cookie;
  const body = {
    username: "Member-A", display_name: "测试成员", role: "viewer", password: temporary, current_password: initial,
  };
  await request("/api/accounts", { cookie, body: { ...body, current_password: "incorrect" }, status: 400 });
  await request("/api/accounts", { cookie, body: { ...body, password: initial }, status: 400 });
  const created = await request<AccountInfo>("/api/accounts", { cookie, body, status: 201 });
  assert.ok(created.data?.must_change);
  assert.equal(created.data.username, "member-a");
  const memberPath = "/api/accounts/" + created.data.id;
  await request("/api/accounts", { cookie, body: { ...body, username: "member-a" }, status: 409 });
  await request("/api/accounts/" + admin.user.id, {
    cookie, method: "PUT", body: { current_password: initial, disabled: true, revision: admin.user.revision }, status: 400,
  });

  const member = await login(body.username, temporary);
  assert.equal(member.user.must_change, true);
  for (const path of ["/api/dashboard", "/api/meta", "/api/account/sessions"]) {
    assert.equal((await request(path, { cookie: member.cookie, status: 403 })).code, "must_change");
  }
  const change = await request<SessionData>("/api/account/password", {
    cookie: member.cookie, body: { current_password: temporary, new_password: personal },
  });
  assert.ok(change.data?.user && !change.data.user.must_change);
  await stale(member.cookie);
  await request("/api/login", { body: { username: body.username, password: temporary }, status: 401 });
  await request("/api/dashboard", { cookie: change.cookie });

  const promote = { current_password: initial, revision: change.data.user.revision, role: "editor" };
  await request(memberPath, { cookie, method: "PUT", status: 400, body: { ...promote, current_password: "wrong" } });
  const result = await request<AccountInfo>(memberPath, { cookie, method: "PUT", body: promote });
  assert.equal(result.data?.role, "editor");
  await stale(change.cookie);
  const active = await login("member-a", personal);
  assert.equal(active.user.role, "editor");
  const conflict = await request(memberPath, { cookie, method: "PUT", body: promote, status: 409 });
  assert.equal(conflict.code, "account_changed");
  await request("/api/dashboard", { cookie: active.cookie });
  const disable = { current_password: initial, revision: active.user.revision, disabled: true };
  const disabled = await request<AccountInfo>(memberPath, { method: "PUT", cookie, body: disable });
  assert.ok(disabled.data?.disabled);
  await stale(active.cookie);
  const denied = await request("/api/login", { body: { username: body.username, password: personal }, status: 401 });
  assert.equal(denied.code, "bad_login");
  const reset = { current_password: initial, revision: disabled.data.revision, password: temporary, disabled: false };
  await request(memberPath, { cookie, method: "PUT", body: reset });
  await stale(active.cookie);
  assert.equal((await login("member-a", temporary)).user.must_change, true);
});

test("只读和录入权限按接口区分，录入员可以导出和修改记录但不能删除或配置计价", async t => {
  const { request, login, accounts, store } = await fixture(t);
  for (const role of ["viewer", "editor"] as const) {
    await accounts.createAccount({
      role, username: role, display_name: "测试账号", disabled: false, must_change: false,
      password_hash: await hashPassword(personal),
    });
  }
  const viewer = await login("viewer", personal);
  const editor = await login("editor", personal);
  for (const { cookie } of [viewer, editor]) {
    for (const path of ["/api/meta", "/api/dashboard", "/api/records"]) await request(path, { cookie });
    await request("/api/pricing/quote", { cookie, body: { rows: [row] } });
    for (const [method, path] of [
      ["GET", "/api/accounts"], ["POST", "/api/accounts"], ["PUT", "/api/accounts/1"],
      ["POST", "/api/accounts/1/revoke"], ["POST", "/api/prices"], ["PUT", "/api/formulas"],
      ["POST", "/api/pricing/versions"], ["DELETE", "/api/dicts/1"],
    ]) {
      const denied = await request(path, { cookie, method, body: method === "GET" ? undefined : {}, status: 403 });
      assert.equal(denied.code, "forbidden");
    }
  }
  await request("/api/export.csv", { cookie: viewer.cookie, status: 403 });
  await request("/api/records", { cookie: viewer.cookie, body: row, status: 403 });
  await request("/api/records/batch", { cookie: viewer.cookie, body: { rows: [row] }, status: 403 });
  assert.deepEqual(await store.listRecords(), []);
  const created = await request<DecoratedRecord>("/api/records", { cookie: editor.cookie, body: row, status: 201 });
  assert.ok(created.data?.id);
  const path = "/api/records/" + created.data.id;
  const body = { ...row, volume: 42 };
  await request(path, { cookie: viewer.cookie, method: "PUT", body, status: 403 });
  const updated = await request<DecoratedRecord>(path, { cookie: editor.cookie, method: "PUT", body });
  assert.equal(updated.data?.volume, 42);
  await request("/api/records/batch", { cookie: editor.cookie, body: { rows: [row] }, status: 201 });
  await request("/api/export.csv", { cookie: editor.cookie });
  await request(path, { cookie: editor.cookie, method: "DELETE", status: 403 });
  assert.equal((await store.listRecords()).length, 2);
  const admin = await login();
  await request(path, { cookie: admin.cookie, method: "DELETE" });
  assert.equal((await store.listRecords()).length, 1);
});

test("只列出自己的会话，退出其他设备保留本机，管理员验证后可撤销指定成员的会话", async t => {
  const { request, login, accounts, stale } = await fixture(t);
  const member = await accounts.createAccount({
    username: "devices", display_name: "测试多设备", role: "editor", password_hash: await hashPassword(personal),
    disabled: false, must_change: false,
  });
  assert.ok(member);
  const admin = await login();
  const web = await login("devices", personal);
  const cli = await request("/api/login", { body: { username: "devices", password: personal, client: "cli" } });
  type Devices = { sessions: { current: boolean; device: string; id: string }[] };
  const devices = await request<Devices>("/api/account/sessions", { cookie: web.cookie });
  assert.equal(devices.data?.sessions.length, 2);
  assert.equal(devices.data.sessions.filter(s => s.current).length, 1);
  assert.ok(devices.data.sessions.some(s => !s.current && s.device === "Bookeeper CLI"));
  const revoke = (current: boolean) =>
    "/api/account/sessions/" + devices.data!.sessions.find(s => s.current === current)!.id + "/revoke";
  await request(revoke(false), { cookie: admin.cookie, body: {}, status: 404 });
  await request(revoke(true), { cookie: web.cookie, body: {}, status: 400 });
  const tablet = await login("devices", personal);
  assert.equal((await request<{ revoked: number }>(revoke(false), { cookie: web.cookie, body: {} })).data?.revoked, 1);
  await stale(cli.cookie);
  await request("/api/meta", { cookie: tablet.cookie });
  const removed = await request<{ revoked: number }>("/api/account/revoke-others", { cookie: web.cookie, body: {} });
  assert.equal(removed.data?.revoked, 1);
  await stale(tablet.cookie);
  const path = "/api/accounts/" + member.id + "/revoke";
  await request(path, { cookie: admin.cookie, body: { current_password: "incorrect" }, status: 400 });
  await request("/api/meta", { cookie: web.cookie });
  const revoked = await request<{ revoked: number }>(path, { cookie: admin.cookie, body: { current_password: initial } });
  assert.equal(revoked.data?.revoked, 1);
  await stale(web.cookie);
  const list = await request<{ accounts: AccountInfo[] }>("/api/accounts", { cookie: admin.cookie });
  assert.equal(list.data?.accounts.length, 2);
});

test("跨站登录和写入被拒绝，非 JSON 请求不能更改账号或账单", async t => {
  const { request, login, store } = await fixture(t);
  const other = "https://other.example.invalid";
  await request("/api/login", { body: { username: "admin", password: initial }, headers: { Origin: other }, status: 403 });
  const { cookie } = await login();
  const denied: Record<string, string>[] = [
    { Origin: other }, { Referer: other + "/any" }, { "Sec-Fetch-Site": "cross-site" },
  ];
  for (const headers of denied) {
    const result = await request("/api/records", { cookie, body: row, headers, status: 403 });
    assert.equal(result.code, "wrong_origin");
  }
  await request("/api/accounts", { cookie, body: {}, headers: { "Content-Type": "text/plain" }, status: 415 });
  assert.deepEqual(await store.listRecords(), []);
  await request("/api/records", { cookie, body: row, headers: { Origin: publicOrigin }, status: 201 });
});

test("登录失败达到账号限额后返回 429，其他账号仍可登录", async t => {
  const { request, login } = await fixture(t);
  const body = { username: "test-absent", password: "test-invalid-only" };
  for (let i = 0; i < 10; i++) {
    const failed = await request("/api/login", { body, status: 401 });
    assert.equal(failed.code, "bad_login");
    assert.equal(failed.cookie, "");
  }
  const limited = await request("/api/login", { body, status: 429 });
  assert.equal(limited.code, "rate_limited");
  assert.equal(limited.cookie, "");
  await login();
});
