import assert from "node:assert/strict";
import test from "node:test";
import type { Pool } from "mysql2/promise";
import {
  LastAdminError, MemoryAccountStore, MysqlAccountStore, type AccountInput, type AccountSession,
} from "../src/server/account-store.js";

const editor: AccountInput = {
  username: "editor-a", display_name: "测试录入员", role: "editor",
  password_hash: "test-hash-a", must_change: true, disabled: false,
};

function session(user_id: number, token_hash: string, created_at = 10_000): AccountSession {
  return { user_id, token_hash, device: "测试设备", created_at, last_seen: created_at, expires_at: created_at + 300_000 };
}

test("空库只初始化一次，登录名不区分大小写，不覆盖既有账号或密码", async () => {
  const store = new MemoryAccountStore();
  assert.equal(await store.countAccounts(), 0);
  await Promise.all([store.ensureAdminHash("test-hash-1"), store.ensureAdminHash("test-hash-2")]);
  assert.equal(await store.countAccounts(), 1);
  const admin = await store.findByUsername(" ADMIN ");
  assert.ok(admin);
  assert.equal(admin.password_hash, "test-hash-1");
  assert.equal(admin.role, "admin");
  assert.equal(admin.disabled, false);
  assert.equal(admin.must_change, false);
  assert.equal(await store.createAccount({ ...editor, username: "Admin" }), null);
  const changed = await store.updateAccount(admin.id, { password_hash: "test-hash-3" }, admin.revision);
  await store.ensureAdminHash("test-hash-4");
  assert.equal((await store.findById(admin.id))?.password_hash, changed?.password_hash);

  const occupied = new MemoryAccountStore();
  await occupied.createAccount(editor);
  await occupied.ensureAdminHash("test-hash-5");
  assert.equal(await occupied.findByUsername("admin"), null);
});

test("并发禁用与降级不能移除最后一个启用的管理员，禁用账号不计入", async () => {
  const store = new MemoryAccountStore();
  await store.ensureAdminHash("test-root");
  await store.createAccount({ ...editor, role: "admin" });
  await store.createAccount({ ...editor, username: "inactive", role: "admin", disabled: true });
  const [a, b] = await store.listAccounts();
  const results = await Promise.allSettled([
    store.updateAccount(a.id, { disabled: true }, a.revision),
    store.updateAccount(b.id, { role: "viewer" }, b.revision),
  ]);
  assert.equal(results.filter(r => r.status === "rejected" && r.reason instanceof LastAdminError).length, 1);
  const remaining = (await store.listAccounts()).filter(row => row.role === "admin" && !row.disabled);
  assert.equal(remaining.length, 1);
  const last = remaining[0];
  await assert.rejects(store.updateAccount(last.id, { disabled: true }, last.revision), LastAdminError);
  assert.deepEqual(await store.findById(last.id), last);
});

test("旧修订不能写入或签发会话，改名保留设备，改密、改角色和停用立即撤销", async () => {
  const store = new MemoryAccountStore();
  const created = await store.createAccount(editor);
  assert.ok(created);
  const id = created.id;
  const phone = session(id, "hash-phone");
  assert.ok(await store.createSession(phone, created.revision));
  assert.equal(await store.createSession(phone, created.revision), false);
  const [renamed, stale] = await Promise.all([
    store.updateAccount(id, { display_name: "测试新名称" }, created.revision),
    store.updateAccount(id, { role: "viewer" }, created.revision),
  ]);
  assert.ok(renamed);
  assert.equal(renamed.revision, created.revision + 1);
  assert.equal(stale, null);
  assert.deepEqual((await store.getSession(phone.token_hash, 20_000))?.account, renamed);
  assert.equal(await store.createSession(session(id, "stale"), created.revision), false);
  assert.ok(await store.createSession(session(id, "hash-tablet"), renamed.revision));

  let current = renamed;
  for (const patch of [{ password_hash: "test-reset", must_change: false }, { role: "viewer" as const }, { disabled: true }]) {
    const next = await store.updateAccount(id, patch, current.revision);
    assert.ok(next);
    assert.deepEqual(await store.listSessions(id, 20_000), []);
    assert.equal(await store.getSession(phone.token_hash, 20_000), null);
    assert.equal(await store.createSession(phone, current.revision), false);
    assert.equal(await store.createSession(phone, next.revision), !next.disabled);
    current = next;
  }
  const enabled = await store.updateAccount(id, { disabled: false }, current.revision);
  assert.ok(enabled);
  assert.equal(await store.getSession(phone.token_hash, 20_000), null);
});

test("设备列表按活跃时间排序，更新时间节流，过期边界精确到毫秒，返回值与存储相互独立", async () => {
  const store = new MemoryAccountStore();
  const user = await store.createAccount(editor);
  assert.ok(user);
  const first = session(user.id, "first");
  await store.createSession(first, user.revision);
  await store.createSession(session(user.id, "second", 20_000), user.revision);
  assert.equal((await store.getSession("first", 69_999))?.session.last_seen, first.created_at);
  assert.deepEqual((await store.listSessions(user.id, 69_999)).map(s => s.token_hash), ["second", "first"]);
  const hit = await store.getSession("first", 70_000);
  assert.ok(hit);
  assert.equal(hit.session.last_seen, 70_000);
  hit.session.expires_at = 0;
  hit.account.disabled = true;
  assert.deepEqual((await store.listSessions(user.id, 70_000)).map(s => s.token_hash), ["first", "second"]);
  assert.ok(await store.getSession("first", first.expires_at - 1));
  assert.equal(await store.getSession("first", first.expires_at), null);
  assert.deepEqual((await store.listSessions(user.id, first.expires_at)).map(s => s.token_hash), ["second"]);
});

test("撤销其他设备或全部设备只影响指定用户", async () => {
  const store = new MemoryAccountStore();
  const a = await store.createAccount(editor);
  const b = await store.createAccount({ ...editor, username: "viewer-b", role: "viewer" });
  assert.ok(a && b);
  for (const hash of ["keep", "remove", "other"]) await store.createSession(session(a.id, hash), a.revision);
  await store.createSession(session(b.id, "independent"), b.revision);
  assert.equal(await store.revokeOthers(a.id, "keep"), 2);
  assert.ok(await store.getSession("keep", 20_000));
  assert.equal(await store.revokeAll(a.id), 1);
  assert.equal(await store.getSession("keep", 20_000), null);
  assert.ok(await store.getSession("independent", 20_000));
  assert.equal(await store.deleteSession("independent"), true);
  assert.equal(await store.deleteSession("independent"), false);
});

/** 只用本地模拟连接，验证账号锁、会话撤销与提交/回滚的先后关系。 */
function mysqlFixture(results: unknown[]) {
  const operations: string[] = [];
  const db = {
    async beginTransaction() { operations.push("begin"); },
    async execute(sql: string) {
      operations.push(sql);
      assert.ok(results.length > 0, "意外 SQL：" + sql);
      const result = results.shift();
      if (result instanceof Error) throw result;
      return [result];
    },
    async commit() { operations.push("commit"); },
    async rollback() { operations.push("rollback"); },
    release() { operations.push("release"); },
  };
  const pool = { async getConnection() { return db; }, execute: db.execute } as unknown as Pool;
  return { store: new MysqlAccountStore(pool), operations };
}

test("MySQL 同事务内锁定管理员和目标账号，撤销失败回滚改密", async () => {
  const user = { ...editor, id: 2, revision: 4, disabled: 0, must_change: 1 };
  const last = mysqlFixture([[{ id: 2 }], [{ ...user, role: "admin" }]]);
  await assert.rejects(last.store.updateAccount(2, { disabled: true }, 4), LastAdminError);
  assert.match(last.operations[1], /role = 'admin'.*ORDER BY id FOR UPDATE/);
  assert.match(last.operations[2], /WHERE id = \? FOR UPDATE/);
  assert.deepEqual(last.operations.slice(3), ["rollback", "release"]);

  const failure = mysqlFixture([[{ id: 1 }], [user], { affectedRows: 1 }, new Error("模拟撤销失败")]);
  await assert.rejects(failure.store.updateAccount(2, { password_hash: "test-next" }, 4), /模拟撤销失败/);
  assert.match(failure.operations[3], /^UPDATE accounts/);
  assert.match(failure.operations[4], /^DELETE FROM account_sessions WHERE user_id/);
  assert.deepEqual(failure.operations.slice(5), ["rollback", "release"]);
});

test("MySQL 签发会话前锁定并复核凭据，拒绝旧修订和停用账号", async () => {
  for (const account of [{ revision: 3, disabled: 0 }, { revision: 2, disabled: 1 }]) {
    const fixture = mysqlFixture([[account]]);
    assert.equal(await fixture.store.createSession(session(2, "hash"), 2), false);
    assert.match(fixture.operations[1], /WHERE id = \? FOR UPDATE/);
    assert.deepEqual(fixture.operations.slice(2), ["commit", "release"]);
  }
  const ok = mysqlFixture([[{ revision: 2, disabled: 0 }], { affectedRows: 1 }, { affectedRows: 0 }]);
  assert.equal(await ok.store.createSession(session(2, "hash"), 2), true);
  assert.match(ok.operations[2], /^INSERT INTO account_sessions/);
  assert.deepEqual(ok.operations.slice(-2), ["commit", "release"]);
});

test("MySQL 读取会话时排除停用和过期账号，更新活跃时间时发现已撤销则拒绝", async () => {
  const row = { ...editor, id: 2, revision: 4, disabled: 0, must_change: 1, ...session(2, "hash") };
  const current = mysqlFixture([[row]]);
  const hit = await current.store.getSession("hash", 15_000);
  assert.match(current.operations[0], /s.expires_at > \? AND a.disabled = 0/);
  assert.equal(current.operations.length, 1);
  assert.equal(hit?.account.must_change, true);
  assert.deepEqual(hit?.session, session(2, "hash"));
  const revoked = mysqlFixture([[row], { affectedRows: 0 }, []]);
  assert.equal(await revoked.store.getSession("hash", 90_000), null);
});
