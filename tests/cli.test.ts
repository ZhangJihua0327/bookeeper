import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { MemoryAccountStore, MysqlAccountStore } from "../src/server/account-store.js";
import { initializeAccounts } from "../src/server/accounts.js";
import { createApp } from "../src/server/app.js";
import { createPool } from "../src/server/db.js";
import { MemoryStore } from "../src/server/memory-store.js";
import { migrateAndSeed } from "../src/server/seed.js";
import { MysqlStore } from "../src/server/store.js";

const script = fileURLToPath(new URL("../../skills/bookeeper/scripts/bookeeper.mjs", import.meta.url));
const password = " mock-only-password ";
const cookie = "mock_cookie-value.123";
const pump = { scope: "pump", entry_date: "2031-01-08", customer_name: "甲厂", truck_model: "一号", volume: 12 };
const mixer = { scope: "mixer", entry_date: "2031-01-09", customer_name: "乙厂", remark: "5+3\n4×2", amount_override: 0 };
const csv = "\uFEFF日期,备注\r\n2031-01-09,\"5+3\n4×2\"\r\n";

interface Call {
  path: string; url: URL; method?: string; cookie?: string; contentType?: string;
  body?: Record<string, unknown>;
}

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "bookeeper-cli-"));
  const calls: Call[] = [];
  const state = { redirect: false, mode: "", price: 100 };
  const server = createServer(async (req, res) => {
    let text = "";
    req.setEncoding("utf8");
    for await (const part of req) text += part;
    const url = new URL(req.url!, "http://127.0.0.1");
    const path = url.pathname;
    const body = text ? JSON.parse(text) : undefined;
    calls.push({ path, url, body, method: req.method, cookie: req.headers.cookie, contentType: req.headers["content-type"] });
    if (state.redirect && path !== "/follow") {
      res.writeHead(307, { Location: "/follow" }).end();
      return;
    }
    const ok = (data: unknown, status = 200) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, data }));
    };
    switch (path) {
      case "/api/login":
        if (body.password !== password) {
          res.writeHead(401).end(JSON.stringify({ ok: false, error: body.password }));
          return;
        }
        res.setHeader("Set-Cookie", ["other=ignored; Path=/", "bookeeper_session=" + cookie + "; Path=/; HttpOnly"]);
        ok({ authenticated: true });
        return;
      case "/api/session":
        ok({ authenticated: Boolean(req.headers.cookie), passwordRequired: true,
          user: req.headers.cookie ? { id: 1, username: "admin", role: "admin", display_name: "测试", must_change: false } : null,
          expires_at: null });
        return;
      case "/api/logout": ok({ authenticated: false }); return;
      case "/api/account/sessions": ok({ sessions: [{ device: "Bookeeper CLI", current: true }] }); return;
      case "/api/account/revoke-others": ok({ revoked: 1 }); return;
      case "/api/records": ok({ rows: [pump], total: 1 }); return;
      case "/api/dashboard": ok({ kpi: { count: 1, amount: 10 }, rows: [pump] }); return;
      case "/api/meta": ok({ prices: [{ price: 8 }] }); return;
      case "/api/export.csv":
        res.writeHead(200, { "Content-Type": "text/csv; charset=utf-8" }).end(csv);
        return;
      case "/api/pricing/quote":
        ok({ rows: body.rows.map((row: typeof pump & { amount_override?: number }) => ({
          volume: row.volume ?? 16, amount: row.amount_override ?? state.price, detail: "模拟试算",
          error: state.mode === "invalid" ? "模拟错误" : "", missing: state.mode === "missing",
        })) });
        return;
      case "/api/records/batch":
        if (state.mode === "disconnect") { req.socket.destroy(); return; }
        ok({ saved: body.rows.length, ids: body.rows.map((_: unknown, i: number) => i + 1) }, 201);
        return;
      default:
        res.writeHead(404).end();
    }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = "http://127.0.0.1:" + address.port;
  return { cli: createCli(dir, base), calls, state, dir, base };
}

function createCli(dir: string, base: string) {
  return async function cli(args: string[], input = "", success = true) {
    const child = spawn(process.execPath, [script, ...args, "--json"], {
      cwd: dir, windowsHide: true, timeout: 30000, env: {
        SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, TEMP: dir, TMP: dir,
        BOOKEEPER_CONFIG_DIR: dir, BOOKEEPER_URL: base,
      },
    });
    let out = "", err = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { out += chunk; });
    child.stderr.setEncoding("utf8").on("data", chunk => { err += chunk; });
    child.stdin.on("error", () => {}); // 参数被拒绝时子进程可能已关闭管道。
    child.stdin.end(input);
    const code = await new Promise<number | null>((resolve, reject) => {
      child.on("error", reject).on("close", resolve);
    });
    assert.ok(![password.trim(), cookie].some(secret => (out + err).includes(secret)), "输出不能包含口令或会话");
    assert.equal(code, success ? 0 : 1, err);
    assert.equal(success ? err : out, "");
    return JSON.parse(success ? out : err);
  };
}

test("CLI 与完整应用联调，跨设备撤销后仍能试算、核价提交及注销", async t => {
  // CI 仅使用本机临时服务和测试专库。不读取部署配置，默认在内存里运行。
  const port = Number(process.env.BOOKEEPER_MYSQL_TEST_PORT);
  const pool = port ? createPool({
    host: "127.0.0.1", port, database: "bookeeper_ci", user: "ci_only", password: "test-only", connectionLimit: 3,
  }) : null;
  if (pool) t.after(() => pool.end());
  const accounts = pool ? new MysqlAccountStore(pool) : new MemoryAccountStore();
  const store = pool ? new MysqlStore(pool) : new MemoryStore();
  const logger = { info() {} };
  const config = { appPassword: password, sessionSecret: "cli-test-only", sessionTtlMs: 3600000, timeZone: "Asia/Shanghai" };
  await migrateAndSeed(store, logger);
  assert.equal(await accounts.countAccounts(), 0, "联调仅限临时空库");
  await initializeAccounts(accounts, password);
  await initializeAccounts(accounts, "never-reset-admin");
  const dir = await mkdtemp(join(tmpdir(), "bookeeper-integration-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const server = createServer(createApp({ accounts, store, config }));
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = "http://127.0.0.1:" + address.port;
  const cli = createCli(dir, base);
  const browser = await fetch(base + "/api/login", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password }),
  });
  assert.ok((await browser.json()).data.authenticated);
  const old = browser.headers.get("set-cookie")!.split(";")[0];
  assert.equal((await cli(["login", "--password-stdin"], password)).origin, base);
  assert.equal((await cli(["whoami"])).user.role, "admin");
  const { sessions } = await cli(["sessions"]);
  assert.equal(sessions.length, 2);
  assert.ok(sessions.some((s: { current: boolean; device: string }) => s.current && s.device === "Bookeeper CLI"));
  assert.equal((await cli(["logout", "--others"])).revoked, 1);
  const other = await fetch(base + "/api/session", { headers: { cookie: old } });
  assert.equal((await other.json()).data.authenticated, false);
  const query = ["--scope", "all", "--from", pump.entry_date, "--to", mixer.entry_date];
  const rows = [{ ...pump, volume: 19 }, { ...mixer, remark: "8+3", amount_override: undefined }];
  const preview = await cli(["add", "--stdin"], JSON.stringify(rows));
  assert.equal(preview.committed, false);
  const values = preview.rows.map((r: { expected_volume: number; expected_amount: number }) =>
    [r.expected_volume, r.expected_amount]);
  assert.deepEqual(values, [[19, 800], [11, 330]]);
  assert.equal((await cli(["list", ...query])).total, 0);
  const result = await cli(["add", "--stdin", "--commit"], JSON.stringify(preview));
  assert.equal(result.saved, 2);
  const again = await cli(["add", "--stdin", "--commit"], JSON.stringify(preview));
  assert.equal(again.replayed, true);
  assert.equal(again.added, 0);
  assert.deepEqual(again.ids, result.ids);
  assert.equal((await cli(["list", ...query])).total, 2);
  assert.equal((await cli(["summary", ...query])).kpi.amount, 1130);
  // 用同一套临时数据库验证两个连接同时抢占一个提交编号，以及事务失败后重试。
  const input = { ...pump, scope: "pump" as const, customer_name: "试验_客户", remark: "进度 10%", amount_override: null };
  const item = { id: null, data: input };
  const key = { accountId: 1, requestId: "a".repeat(32), rowsHash: "f".repeat(64) };
  const attempts = await Promise.all([store.saveRecordsOnce([item], key), store.saveRecordsOnce([item], key)]);
  assert.deepEqual(attempts.map(result => result.replayed).sort(), [false, true]);
  assert.deepEqual(attempts[0].ids, attempts[1].ids);
  assert.deepEqual(await store.getBatchReceipt(key), attempts[0].ids);
  await assert.rejects(store.saveRecordsOnce([item], { ...key, rowsHash: "b".repeat(64) }));
  const failed = { ...key, requestId: "c".repeat(32) };
  await assert.rejects(store.saveRecordsOnce([item, { ...item, id: 9001 }], failed));
  assert.equal(await store.getBatchReceipt(failed), null);
  for (const q of ["%", "_"]) assert.equal((await store.listRecords({ q })).length, 1);
  const id = attempts[0].ids[0];
  const original = await store.getRecord(id);
  await store.saveRecordsOnce([{ id, data: { ...input, remark: "已改" }, expectedRecord: original }]);
  await assert.rejects(store.saveRecordsOnce([{ id, data: input, expectedRecord: original }]), /已被修改/);
  await assert.rejects(store.deleteRecord(id, original), /已被修改/);
  assert.equal((await store.getRecord(id))?.remark, "已改");
  assert.equal((await store.listRecords()).length, 3);
  assert.equal((await store.saveRecordsOnce([item], failed)).replayed, false);
  assert.equal(await store.deleteRecord(id, await store.getRecord(id)), true);
  assert.equal(await store.getRecord(id), null);
  assert.equal((await cli(["logout"])).authenticated, false);
  assert.equal((await accounts.listSessions(1, Date.now())).length, 0);
  assert.equal((await cli(["whoami"])).authenticated, false);
});

test("CLI 只从终端或显式的密码管道登录，会话按站点隔离，注销时清除", async t => {
  const { cli, calls, dir } = await fixture(t);
  await cli(["login", "--password", password], "", false);
  await cli(["login"], password, false);
  await cli(["login", "--password-stdin"], password + "\nextra", false);
  assert.equal(calls.length, 0);
  await cli(["login", "--password-stdin", "--username", "viewer"], password.trim(), false);
  assert.equal(calls[0].body?.username, "viewer");
  assert.deepEqual(await readdir(dir), []);
  const login = await cli(["login", "--password-stdin"], password + "\r\n");
  assert.equal(login.authenticated, true);
  assert.deepEqual(calls[1].body, { username: "admin", password, remember: true, client: "cli" });
  assert.equal(calls[1].contentType, "application/json");
  const files = (await readdir(dir)).filter(name => name.endsWith(".session"));
  assert.equal(files.length, 1);
  const file = join(dir, files[0]);
  const stored = await readFile(file, "utf8");
  assert.ok(!stored.includes(password.trim()));
  if (process.platform === "win32") assert.ok(!stored.includes(cookie));
  else assert.equal((await stat(file)).mode & 0o777, 0o600);
  const session = await cli(["whoami"]);
  assert.equal(session.user.role, "admin");
  assert.equal(session.origin, login.origin);
  assert.equal((await cli(["sessions"])).sessions[0].current, true);
  assert.equal((await cli(["logout", "--others"])).revoked, 1);
  assert.equal(calls.at(-1)?.method, "POST");
  assert.equal(calls.at(-1)?.path, "/api/account/revoke-others");
  assert.match((await cli(["passwd"], password, false)).error, /交互终端/);
  assert.ok(!calls.some(c => c.path === "/api/account/password"));
  assert.equal(calls.at(-1)?.cookie, "bookeeper_session=" + cookie);
  const other = await fixture(t);
  await cli(["whoami", "--base-url", other.base]);
  assert.equal(other.calls[0].cookie, undefined);
  await cli(["logout"]);
  assert.equal(calls.at(-1)?.cookie, "bookeeper_session=" + cookie);
  assert.deepEqual(calls.at(-1)?.body, {});
  assert.equal((await readdir(dir)).filter(name => name.endsWith(".session")).length, 0);
  assert.equal((await cli(["whoami"])).authenticated, false);
});

test("CLI 拒绝非本地 HTTP、地址凭据、跳转及错误选项，绝不跟随登录重定向", async t => {
  const { cli, calls, base, state } = await fixture(t);
  for (const url of ["http://example.invalid", base + "/path", base.replace("//", "//u:p@"), base + "?query"]) {
    await cli(["whoami", "--base-url", url], "", false);
  }
  await cli(["quote", "--stdin", "--commit"], JSON.stringify(pump), false);
  await cli(["list", "--from", "2031-02-29"], "", false);
  await cli(["summary", "--limit", "20001"], "", false);
  assert.equal(calls.length, 0);
  state.redirect = true;
  await cli(["login", "--password-stdin"], password, false);
  assert.deepEqual(calls.map(c => c.path), ["/api/login"]);
});

test("CLI 查询筛选、看板和 CSV 导出，文件不被覆盖", async t => {
  const { cli, calls, dir } = await fixture(t);
  const flags = ["--scope", "pump", "--from", "2031-01-01", "--to", "2031-01-31",
    "--model", "一号", "--customer", "甲厂", "--q", "a&b+#", "--limit", "5"];
  assert.equal((await cli(["list", ...flags])).total, 1);
  assert.deepEqual(Object.fromEntries(calls[0].url.searchParams), {
    scope: "pump", from: "2031-01-01", to: "2031-01-31", model: "一号", customer: "甲厂", q: "a&b+#", limit: "5",
  });
  assert.deepEqual(await cli(["summary"]), { kpi: { count: 1, amount: 10 } });
  assert.equal(calls[1].url.search, "");
  assert.deepEqual((await cli(["prices"])).prices, [{ price: 8 }]);
  const file = join(dir, "账单.csv");
  await cli(["export", "--out", file, ...flags]);
  assert.equal(await readFile(file, "utf8"), csv);
  await cli(["export", "--out", file], "", false);
  assert.ok(calls.every(c => c.method === "GET"));
});

test("CLI 试算和新增预览不写入，复核快照后只提交一次含两项预期值的批次", async t => {
  const { cli, dir, calls, state } = await fixture(t);
  const file = join(dir, "draft.json");
  await writeFile(file, "\uFEFF" + JSON.stringify([pump, mixer]));
  const one = await cli(["quote", "--stdin"], JSON.stringify(mixer));
  assert.equal(one.rows[0].expected_amount, 0);
  const draft = await cli(["add", "--file", file]);
  assert.equal(draft.committed, false);
  assert.deepEqual(draft.rows, [
    { ...pump, expected_volume: 12, expected_amount: 100 }, { ...mixer, expected_volume: 16, expected_amount: 0 },
  ]);
  const commit = ["add", "--stdin", "--commit"];
  await cli(commit, JSON.stringify(pump), false);
  const stale = structuredClone(draft);
  stale.rows[1].expected_volume = 17;
  await cli(commit, JSON.stringify(stale), false);
  state.price = 101;
  await cli(commit, JSON.stringify(draft), false);
  state.price = 100;
  for (state.mode of ["invalid", "missing"]) await cli(commit, JSON.stringify(draft), false);
  state.mode = "";
  assert.ok(calls.every(c => c.path === "/api/pricing/quote"));
  const result = await cli(commit, JSON.stringify(draft));
  assert.deepEqual(result, { committed: true, saved: 2, ids: [1, 2] });
  assert.deepEqual(calls.slice(-2).map(c => c.path), ["/api/pricing/quote", "/api/records/batch"]);
  assert.deepEqual(calls.at(-1)?.body, { rows: draft.rows, request_id: draft.request_id });
  assert.ok(calls.every(c => c.method === "POST" && c.contentType === "application/json"));
  state.mode = "disconnect";
  const error = await cli(commit, JSON.stringify(draft), false);
  assert.match(error.error, /核查/);
  assert.equal(calls.filter(c => c.path === "/api/records/batch").length, 2, "中断后不得自动重试");
});

test("CLI 新增拒绝 id、未知字段、无效输入和超大批次", async t => {
  const { cli, calls } = await fixture(t);
  for (const data of [{ ...pump, id: 9 }, { ...pump, amount: 1 }, { ...pump, truck_model: "" },
    { ...mixer, remark: "" }, { ...pump, amount_override: "" }, [], Array(201).fill(pump)]) {
    await cli(["add", "--stdin"], JSON.stringify(data), false);
  }
  await cli(["add", "--file", "unused", "--stdin"], "{}", false);
  assert.equal(calls.length, 0);
});
