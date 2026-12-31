import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import test, { type TestContext } from "node:test";

import { MemoryAccountStore } from "../src/server/account-store.js";
import { initializeAccounts } from "../src/server/accounts.js";
import { createApp } from "../src/server/app.js";
import { MemoryStore } from "../src/server/memory-store.js";
import { migrateAndSeed } from "../src/server/seed.js";

const row = {
  scope: "pump", customer_name: "试验客户", truck_model: "一号", entry_date: "2026-12-01",
  volume: 19, expected_volume: 19, expected_amount: 800,
};
const token = "1234567890abcdef".repeat(2);

async function fixture(t: TestContext) {
  const store = new MemoryStore();
  const accounts = new MemoryAccountStore();
  const config = {
    appPassword: "only-for-local-test", sessionSecret: "batch-test", sessionTtlMs: 60000, timeZone: "Asia/Shanghai",
  };
  const logger = { info() {}, error() {} };
  await migrateAndSeed(store, logger);
  await initializeAccounts(accounts, config.appPassword);
  const server = createServer(createApp({ store, accounts, config, logger }));
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve, reject) => {
    server.close(e => e ? reject(e) : resolve());
    server.closeAllConnections();
  }));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const send = (path: string, body: unknown, cookie: string, method = "POST") => fetch("http://127.0.0.1:" + address.port + path, {
    method, headers: body === undefined ? { cookie } : { "Content-Type": "application/json", cookie }, body: JSON.stringify(body),
  });
  async function login(username = "admin") {
    const res = await send("/api/login", { username, password: config.appPassword }, "");
    assert.equal(res.status, 200);
    await res.json();
    return res.headers.get("set-cookie")!.split(";")[0];
  }
  const admin = await login();
  async function request(path: string, body: unknown, method = "POST", cookie = admin) {
    const res = await send(path, body, cookie, method);
    const { code, data } = await res.json();
    return { status: res.status, code, data };
  }
  const batch = (body: unknown, cookie = admin) => request("/api/records/batch", body, "POST", cookie);
  return { store, accounts, login, batch, request };
}

test("同一账号的并发重试只写一次，键顺序和登录设备不影响回执，行顺序及手填值变化会冲突", async t => {
  const { store, batch, login } = await fixture(t);
  const second = { ...row, customer_name: "第二个客户", amount_override: 0, expected_amount: 0 };
  const body = { request_id: token, rows: [row, second] };
  const results = await Promise.all(Array.from({ length: 5 }, () => batch(body)));
  assert.equal(results.filter(r => r.status === 201).length, 1);
  const created = results.find(r => r.status === 201)!.data;
  assert.equal(created.saved, 2);
  for (const r of results.filter(r => r.status !== 201)) {
    assert.equal(r.status, 200);
    assert.deepEqual(r.data, { ...created, replayed: true });
  }
  const reordered = Object.fromEntries(Object.entries(row).reverse());
  const otherDevice = await batch({ ...body, rows: [reordered, second] }, await login());
  assert.equal(otherDevice.data.replayed, true);
  assert.deepEqual(otherDevice.data.ids, created.ids);
  for (const rows of [[second, row], [row, { ...second, amount_override: null }]]) {
    const error = await batch({ ...body, rows });
    assert.equal(error.status, 409);
    assert.equal(error.code, "request_id_conflict");
  }
  assert.equal((await store.listRecords()).length, 2);
});

test("提交已成功但回执丢失时，重试不再计价或恢复删除记录，内部错误不误报校验失败", async t => {
  const { store, batch } = await fixture(t);
  const body = { request_id: randomUUID(), rows: [row] };
  const save = store.saveRecordsOnce.bind(store);
  t.mock.method(store, "saveRecordsOnce", async (...args: Parameters<typeof save>) => {
    await save(...args);
    throw new Error("模拟账单写入后的异常");
  }, { times: 1 });
  assert.equal((await batch(body)).status, 500);
  const [created] = await store.listRecords();
  assert.ok(created);
  await store.deleteRecord(created.id);
  const pricing = t.mock.method(store, "getFormulas", () => { throw new Error("不应重新试算"); });
  const retry = await batch(body);
  assert.equal(retry.status, 200);
  assert.deepEqual(retry.data, { saved: 1, ids: [created.id], replayed: true });
  assert.equal(pricing.mock.callCount(), 0);
  assert.equal((await store.listRecords()).length, 0);
});

test("其他设备已改账时阻止旧页面覆盖，整批回滚，重新取值后可以继续保存", async t => {
  const { store, batch } = await fixture(t);
  const saved = await batch({ rows: [row] });
  const id = saved.data.ids[0];
  const original = await store.getRecord(id);
  const edit = { ...row, id, remark: "新值", expected_record: original };
  const first = await batch({ request_id: randomUUID(), rows: [edit] });
  assert.equal(first.status, 201);
  const stale = await batch({ request_id: token, rows: [row, { ...edit, remark: "旧界面" }] });
  assert.equal(stale.status, 409);
  assert.equal(stale.code, "record_changed");
  assert.equal(stale.data.problems[0].index, 1);
  assert.equal((await store.listRecords()).length, 1);
  const latest = await store.getRecord(id);
  assert.equal(latest?.remark, "新值");
  const next = await batch({ request_id: token, rows: [{ ...edit, remark: "再次修改", expected_record: latest }] });
  assert.equal(next.status, 201);
  assert.equal((await store.getRecord(id))?.remark, "再次修改");
});

test("单条更新与删除核对原值，旧记录冲突时保留他人修改，兼容无原值的旧客户端", async t => {
  const { store, batch, request } = await fixture(t);
  const { data } = await batch({ rows: [row, row] });
  const [id, legacy] = data.ids;
  const path = "/api/records/" + id;
  const original = await store.getRecord(id);
  const updated = await request(path, { ...row, remark: "他人已改", expected_record: original }, "PUT");
  assert.equal(updated.status, 200);
  for (const method of ["PUT", "DELETE"]) {
    const stale = await request(path, { ...row, expected_record: original }, method);
    assert.equal(stale.status, 409);
    assert.equal(stale.code, "record_changed");
    assert.equal(stale.data.problems[0].index, 0);
  }
  assert.equal((await request(path, null, "DELETE")).status, 400);
  assert.equal((await store.getRecord(id))?.remark, "他人已改");
  assert.equal((await request(path, { expected_record: updated.data }, "DELETE")).status, 200);
  assert.equal(await store.getRecord(id), null);
  assert.equal((await request(path, undefined, "DELETE")).status, 404);
  assert.equal((await request("/api/records/" + legacy, row, "PUT")).status, 200);
  assert.equal((await request("/api/records/" + legacy, undefined, "DELETE")).status, 200);
  assert.deepEqual(await store.listRecords(), []);
});

test("试算和写入都按入库精度限制方量、手填金额和单价，不限制公式的自动合计", async t => {
  const { store, batch, request } = await fixture(t);
  const tooLarge = [
    { ...row, volume: 1_000_000_000 },
    { ...row, volume: 999_999_999.9996 },
    { ...row, scope: "mixer", volume: null, remark: "500000000*2" },
    { ...row, amount_override: 10_000_000_000 },
    { ...row, amount_override: 9_999_999_999.996 },
  ];
  const quote = await request("/api/pricing/quote", { rows: tooLarge });
  const errors = (await batch({ rows: [row, ...tooLarge] })).data.problems;
  assert.equal(errors.length, tooLarge.length);
  for (const [i, { error }] of errors.entries()) {
    assert.match(error, /不能超过/);
    assert.equal(quote.data.rows[i].error, error);
  }
  assert.deepEqual(await store.listRecords(), []);
  const max = { ...row, volume: 999_999_999.999, expected_volume: 999_999_999.999, expected_amount: 19_999_999_999.98 };
  const manual = { ...row, amount_override: 9_999_999_999.99, expected_amount: 9_999_999_999.99 };
  assert.equal((await batch({ rows: [max, manual] })).status, 201);
  const price = { scope: "pump", price: 10_000_000_000 };
  assert.equal((await request("/api/prices", price)).status, 400);
  assert.equal((await request("/api/prices/1", price, "PUT")).status, 400);
});

test("报价、单价配置、记账按 Unicode 字符计数，保留生僻字，超长字段不截断", async t => {
  const { store, batch, request } = await fixture(t);
  const customer_name = "𠮷".repeat(128);
  const truck_model = "𠮷".repeat(64);
  const note = "𠮷".repeat(255);
  const price = { scope: "pump", price: 11, customer_name, truck_model, note };
  assert.equal((await request("/api/prices", price)).status, 201);
  assert.equal((await request("/api/prices", { ...price, note: note + "尾" })).status, 400);
  assert.equal((await store.listPrices()).find(p => p.customer_name === customer_name)?.note, note);
  await store.saveFormula({ scope: "pump", volume_formula: "方量", amount_formula: "单价 * 方量", amount_decimals: 2 });
  const valid = { ...row, customer_name, truck_model, remark: "𠮷".repeat(1000), expected_amount: 209 };
  const invalid = [
    { ...valid, customer_name: customer_name + "尾" }, { ...valid, truck_model: truck_model + "尾" },
    { ...valid, remark: valid.remark + "尾" }, { ...valid, remark: "\ud800" },
  ];
  const { data } = await request("/api/pricing/quote", { rows: [valid, ...invalid] });
  assert.equal(data.rows[0].amount, 209);
  const errors = (await batch({ rows: invalid })).data.problems;
  assert.equal(errors.length, invalid.length);
  for (const [i, { error }] of errors.entries()) {
    assert.match(error, /最多|无效字符/);
    assert.equal(data.rows[i + 1].error, error);
  }
  assert.equal((await batch({ rows: [valid] })).status, 201);
  assert.equal((await store.listRecords())[0].remark, valid.remark);
});

test("回执只按可信账号隔离，其他账号可以独立提交，只读或未登录均不能重放", async t => {
  const { store, accounts, login, batch } = await fixture(t);
  const owner = await accounts.findByUsername("admin");
  assert.ok(owner);
  const body = { request_id: token, rows: [row], account_id: owner.id };
  const created = await batch(body);
  assert.equal(created.status, 201);
  assert.equal((await batch(body, "")).status, 401);
  for (const role of ["viewer", "editor"] as const) {
    await accounts.createAccount({
      username: role, display_name: role, password_hash: owner.password_hash, disabled: false, must_change: false, role,
    });
    const cookie = await login(role);
    const result = await batch(body, cookie);
    if (role === "viewer") {
      assert.equal(result.status, 403);
    } else {
      assert.equal(result.status, 201);
      assert.notDeepEqual(result.data.ids, created.data.ids);
      assert.deepEqual((await batch(body, cookie)).data, { ...result.data, replayed: true });
    }
  }
  assert.equal((await store.listRecords()).length, 2);
});

test("校验或批量写入失败不占用编号，改正后可重新提交，未带编号的旧客户端仍能合法新增相同账单", async t => {
  const { store, batch } = await fixture(t);
  for (const invalid of ["", null, 1, "  " + token, token + "!", [token], {}]) {
    const res = await batch({ request_id: invalid, rows: [row] });
    assert.equal(res.status, 400);
    assert.equal(res.code, "invalid_request_id");
  }
  for (const bad of [{ ...row, expected_amount: 0 }, { ...row, id: 9999 }]) {
    const res = await batch({ request_id: token, rows: [row, bad] });
    assert.equal(res.status, 400);
    assert.equal((await store.listRecords()).length, 0);
  }
  assert.equal((await batch({ request_id: token, rows: [row] })).status, 201);
  assert.equal((await batch({ request_id: randomUUID(), rows: [row] })).status, 201);
  for (let i = 0; i < 2; i++) assert.equal((await batch({ rows: [row] })).status, 201);
  assert.equal((await store.listRecords()).length, 4);
});
