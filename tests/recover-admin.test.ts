import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { MemoryAccountStore } from "../src/server/account-store.js";
import { hashPassword, matchesPassword } from "../src/server/auth.js";
import { resetAdminPassword } from "../src/server/recover-admin.js";

const replacement = "仅测试使用-test-password";

test("恢复指定管理员时清除该账号的所有会话，其他账号不受影响", async () => {
  const store = new MemoryAccountStore();
  await store.ensureAdminHash("first-hash");
  const target = await store.createAccount({
    username: "second", display_name: "第二管理员", role: "admin",
    must_change: true, disabled: false, password_hash: await hashPassword("old-password"),
  });
  assert.ok(target);
  const original = await store.findByUsername("admin");
  assert.ok(original);
  for (const [token_hash, account] of [["first", original], ["cli", target], ["web", target]] as const) {
    assert.ok(await store.createSession({
      token_hash, user_id: account.id, device: "测试设备", created_at: 1, last_seen: 1, expires_at: 1000,
    }, account.revision));
  }
  await assert.rejects(resetAdminPassword(store, target.username, "short"), /12 至 128/);
  await assert.rejects(resetAdminPassword(store, target.username, "old-password"), /与当前密码不同/);
  assert.equal((await store.listSessions(target.id, 2)).length, 2);
  await resetAdminPassword(store, target.username, replacement);
  const current = await store.findById(target.id);
  assert.ok(current);
  assert.equal(current.must_change, false);
  assert.equal(current.revision, target.revision + 1);
  assert.ok(await matchesPassword(replacement, current.password_hash));
  assert.equal((await store.listSessions(target.id, 2)).length, 0);
  assert.deepEqual(await store.findById(original.id), original);
  assert.ok(await store.getSession("first", 2));
});

test("找回密码不会新建账号、启用停用账号或提升成员权限", async () => {
  const store = new MemoryAccountStore();
  for (const role of ["editor", "viewer", "admin"] as const) {
    await store.createAccount({
      username: role, display_name: role, role, disabled: role === "admin", must_change: true, password_hash: "old",
    });
  }
  const before = await store.listAccounts();
  for (const username of ["absent", "editor", "viewer", "admin"]) {
    await assert.rejects(resetAdminPassword(store, username, replacement), /已启用的管理员/);
  }
  assert.deepEqual(await store.listAccounts(), before);
});

test("服务器恢复命令拒绝密码参数和管道输入，不回显输入内容", () => {
  const command = fileURLToPath(new URL("../src/server/recover-admin.js", import.meta.url));
  for (const args of [["admin", replacement], ["--password=" + replacement], []]) {
    const result = spawnSync(process.execPath, [command, ...args], {
      input: replacement + "\n" + replacement + "\n", encoding: "utf8", timeout: 5000,
      env: { SystemRoot: process.env.SystemRoot, DB_HOST: "127.0.0.1", DB_PORT: "1" },
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, args.length ? /用法/ : /交互式终端/);
    assert.equal((result.stdout + result.stderr).includes(replacement), false);
  }
});
