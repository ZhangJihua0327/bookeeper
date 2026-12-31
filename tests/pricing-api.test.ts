import assert from "node:assert/strict";
import http from "node:http";
import test, { type TestContext } from "node:test";

import { createApp } from "../src/server/app.js";
import { MemoryStore } from "../src/server/memory-store.js";
import { migrateAndSeed } from "../src/server/seed.js";
import type {
  DashboardData, DecoratedRecord, MetaData, PricingPlan, PricingPreview, PricingVersion, RecordInput, RecordsData,
} from "../src/shared/types.js";

type Draft = Omit<PricingVersion, "id"> & {
  sample?: Omit<RecordInput, "scope" | "volume" | "amount_override"> & {
    volume?: number | null;
    amount_override?: number | null;
  };
};

const previewPath = "/api/pricing/preview";
const versionsPath = "/api/pricing/versions";

async function fixture(t: TestContext) {
  const store = new MemoryStore();
  const logger = { info() {}, error() {} };
  await migrateAndSeed(store, logger);
  // 不依赖默认泵车公式中的特定客户和起步价。
  await store.saveFormula({ scope: "pump", volume_formula: "方量", amount_formula: "10 * 方量", amount_decimals: 2 });
  await store.saveFormula({ scope: "mixer", volume_formula: "算式(备注)", amount_formula: "30 * 方量", amount_decimals: 2 });
  const config = { appPassword: "pricing-test-only", sessionSecret: "pricing-test", sessionTtlMs: 60000, timeZone: "Asia/Shanghai" };
  const server = http.createServer(createApp({ store, config, logger }));
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const base = "http://127.0.0.1:" + address.port;

  const login = await fetch(base + "/api/login", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: config.appPassword }),
  });
  assert.equal(login.status, 200);
  await login.json();
  const cookie = login.headers.get("set-cookie")!.split(";")[0];

  async function request<T = unknown>(path: string, body?: unknown, expectedStatus = 200): Promise<T> {
    const response = await fetch(base + path, body === undefined ? { headers: { cookie } } : {
      method: "POST", headers: { cookie, "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    const result = await response.json() as { ok: boolean; data: T; error?: string };
    assert.equal(response.status, expectedStatus, path + " " + (result.error ?? ""));
    assert.equal(result.ok, expectedStatus < 400);
    return result.data;
  }

  const preview = (draft: Draft) => request<PricingPreview>(previewPath, draft);
  const publish = (draft: Draft, token: string) => request<PricingVersion>(versionsPath, { ...draft, token }, 201);
  return { store, base, request, preview, publish, cookie };
}

function standard(rate = 20, minimum = 0): Extract<PricingPlan, { mode: "standard" }> {
  return { mode: "standard", volume_formula: "方量", amount_decimals: 2, rate, minimum, exceptions: [] };
}

function pump(entry_date: string, volume: number, customer_name = "甲厂", amount_override: number | null = null): RecordInput {
  return { scope: "pump", entry_date, volume, truck_model: "一号", customer_name, remark: "", amount_override };
}

test("核价状态随 CSV 明细导出，缺单价仍按保底计费，手填零元正常", async t => {
  const { store, base, cookie } = await fixture(t);
  await onlyCustomerPrice(store);
  await store.saveFormula({ scope: "pump", volume_formula: "方量", amount_formula: "max(800, 单价 * 方量)", amount_decimals: 2 });
  const missing = await store.createRecord(pump("2026-12-01", 8, "乙厂"));
  const manual = await store.createRecord(pump("2026-12-01", 8, "丙厂", 0));
  const response = await fetch(base + "/api/export.csv?scope=pump", { headers: { cookie } });
  assert.equal(response.status, 200);
  const [titles, ...lines] = (await response.text()).trimEnd().split(/\r?\n/);
  assert.ok(titles.endsWith("计价方式,记录编号,核价状态"));
  assert.ok(lines.some(line => line.endsWith(`,800,,公式,${missing.id},缺单价`)));
  assert.ok(lines.some(line => line.endsWith(`,0,,手动,${manual.id},正常`)));
});

test("超长备注阻止整批写入，不静默截掉结尾", async t => {
  const { request, store } = await fixture(t);
  const row = pump("2026-12-01", 12);
  await request("/api/records/batch", { rows: [row, { ...row, remark: "字".repeat(1001) }] }, 400);
  assert.equal((await store.listRecords()).length, 0);
});

test("补发和同日修订只影响指定车种到下一生效日前的记录，保留手填金额和旧版本", async t => {
  const { store, request, preview, publish, base, cookie } = await fixture(t);
  const initial = await request<MetaData>("/api/meta");
  assert.ok(initial.pricing.base.pump && initial.pricing.base.mixer);
  assert.deepEqual(initial.pricing.versions, []);

  const rows = [
    pump("2026-08-31", 12), pump("2026-09-01", 12), pump("2026-09-04", 35),
    pump("2026-09-05", 31), pump("2026-09-06", 25), pump("2026-09-06", 25, "乙厂"),
    pump("2026-09-07", 25, "甲厂", 999), pump("2026-09-08", 0, "甲厂", 0),
    pump("2026-10-01", 10),
  ];
  // 通过内存库模拟存量的零方量记录，正常录入仍要求方量大于零。
  for (const row of rows) await store.createRecord(row);
  await store.createRecord({ ...pump("2026-09-05", 12), scope: "mixer", remark: "12" });

  const october: Draft = { scope: "pump", effective_from: "2026-10-01", plan: standard(30) };
  const future = await preview(october);
  assert.equal(future.end_before, null);
  assert.equal(future.affected, 1);
  const first = await publish(october, future.token);

  const plan = standard(20, 800);
  plan.exceptions.push({ customer: "甲厂", from: "2026-09-05", rate: 22, minimum: 600 });
  const september: Draft = { scope: "pump", effective_from: "2026-09-01", plan };
  const impact = await preview(september);
  assert.ok(impact.token);
  assert.equal(impact.end_before, "2026-10-01");
  assert.equal(impact.affected, 7);
  assert.equal(impact.manual, 2);
  assert.equal(impact.zero_volume, 1);
  assert.equal(impact.changed, 5);
  assert.equal(impact.before, 2279);
  assert.equal(impact.after, 4681);
  assert.equal(impact.delta, 2402);
  assert.deepEqual(await store.listPricingVersions(), [first], "预览不能写入版本");
  const second = await publish(september, impact.token);
  const septemberQuery = "?scope=pump&from=2026-09-01&to=2026-09-30";
  const board = await request<DashboardData>("/api/dashboard" + septemberQuery);
  assert.equal(board.kpi.amount, impact.after);
  assert.equal(board.kpi.count, impact.affected);
  const byId = [...board.rows].sort((a, b) => a.id - b.id);
  assert.deepEqual(byId.map(row => row.amount), [800, 800, 682, 600, 800, 999, 0]);
  assert.deepEqual(byId.slice(-2).map(row => row.amount_source), ["manual", "manual"]);

  const csv = await fetch(base + "/api/export.csv" + septemberQuery, { headers: { cookie } });
  assert.equal(csv.status, 200);
  // 此组样本均不含逗号、引号和换行，可按列直接与看板核对。
  const lines = (await csv.text()).trimEnd().split(/\r?\n/).slice(1);
  assert.deepEqual(lines.map(line => {
    const cells = line.split(",");
    return [cells[1], cells[3], Number(cells[6]), cells[8]];
  }), board.rows.map(row => [
    row.entry_date, row.customer_name, row.amount, row.amount_source === "manual" ? "手动" : "公式",
  ]));

  const revision = { ...september, plan: { ...plan, minimum: 900 } };
  const amended = await preview(revision);
  assert.equal(amended.end_before, "2026-10-01");
  assert.equal(amended.before, impact.after);
  assert.equal(amended.changed, 3);
  assert.equal(amended.delta, 300);
  const third = await publish(revision, amended.token);
  assert.ok(third.id > second.id && second.id > first.id);
  const meta = await request<MetaData>("/api/meta");
  assert.deepEqual(meta.pricing.versions, [first, second, third]);
  assert.deepEqual(meta.pricing.base, initial.pricing.base);
  const all = await request<RecordsData>("/api/records");
  assert.deepEqual(all.rows.sort((a, b) => a.id - b.id).map(row => row.amount),
    [120, 900, 900, 682, 600, 900, 999, 0, 300, 360]);
});

test("自定义公式按备注推算方量，试算和入账使用相同精度，发布时冻结单价", async t => {
  const { store, request, preview, publish } = await fixture(t);
  const price = { scope: "mixer" as const, customer_name: "甲厂", truck_model: "*", note: "" };
  await store.savePrice({ ...price, price: 25 });
  const sample = {
    entry_date: "2026-11-02", customer_name: "甲厂", truck_model: "三号", volume: null, remark: "3*2+2",
  };
  const draft: Draft = {
    scope: "mixer", effective_from: "2026-11-01", sample,
    plan: { mode: "formula", volume_formula: "算式(备注)", amount_formula: "单价 * 方量 + 2 / 3", amount_decimals: 0 },
  };
  const impact = await preview(draft);
  assert.equal(impact.affected, 0);
  assert.equal(impact.sample?.volume, 8);
  assert.equal(impact.sample?.before, 240);
  assert.equal(impact.sample?.after, 201);
  const version = await publish(draft, impact.token);
  assert.ok(version.plan.mode === "formula");
  assert.ok(version.plan.prices?.some(row => row.customer_name === "甲厂" && row.price === 25));

  const row = await request<DecoratedRecord>("/api/records", { ...sample, scope: "mixer" }, 201);
  assert.equal(row.volume, 8);
  assert.equal(row.amount, impact.sample.after);
  await store.savePrice({ ...price, price: 99 });
  const board = await request<DashboardData>("/api/dashboard?scope=mixer");
  assert.equal(board.rows[0].amount, 201);
  assert.equal(board.rows[0].unit_price, 25);
  assert.equal(board.kpi.amount, 201);
  assert.deepEqual((await request<MetaData>("/api/meta")).pricing.versions, [version]);
});

test("旧预览不能覆盖已发布的修订，也不能重复提交", async t => {
  const { request, store, preview, publish } = await fixture(t);
  await store.createRecord(pump("2026-11-05", 10));
  const a: Draft = { scope: "pump", effective_from: "2026-11-01", plan: standard(20) };
  const b = { ...a, plan: standard(25) };
  const [left, right] = await Promise.all([preview(a), preview(b)]);
  const version = await publish(a, left.token);
  await request(versionsPath, { ...b, token: right.token }, 409);
  await request(versionsPath, { ...a, token: left.token }, 409);
  assert.deepEqual(await store.listPricingVersions(), [version]);
  const refreshed = await preview(b);
  assert.equal(refreshed.before, 200);
  assert.equal(refreshed.after, 250);
  const revision = await publish(b, refreshed.token);
  assert.ok(revision.id > version.id);
});

test("无效日期、公式、重复或无效的客户例外在预览时被拒绝", async t => {
  const { request, store } = await fixture(t);
  const draft = { scope: "pump", effective_from: "2026-09-01" };
  const rule = { customer: "甲厂", from: "2026-09-01", rate: 22, minimum: null };
  const formula = { mode: "formula", volume_formula: "方量", amount_formula: "20 * 方量", amount_decimals: 2 };
  const invalid = [
    { ...draft, effective_from: "2026-02-30", plan: standard() },
    { ...draft, plan: { ...formula, amount_formula: "20 * (" } },
    { ...draft, plan: { ...formula, volume_formula: "算式(" } },
    { ...draft, plan: { ...standard(), exceptions: [rule, { ...rule, rate: 23 }] } },
    { ...draft, plan: { ...standard(), exceptions: [{ ...rule, customer: "" }] } },
    { ...draft, plan: { ...standard(), exceptions: [{ ...rule, from: "2026-11-31" }] } },
    { ...draft, plan: { ...standard(), exceptions: [{ ...rule, rate: -1 }] } },
  ];
  for (const body of invalid) await request(previewPath, body, 400);
  assert.deepEqual(await store.listPricingVersions(), []);
});

test("全角括号的 price（）也冻结发布时单价，改单价表不影响旧账", async t => {
  const { store, preview, publish, request } = await fixture(t);
  const price = { scope: "pump" as const, customer_name: "甲厂", truck_model: "*", note: "" };
  await store.savePrice({ ...price, price: 25 });
  await store.createRecord(pump("2026-11-02", 8));
  const draft: Draft = {
    scope: "pump", effective_from: "2026-11-01",
    plan: { mode: "formula", volume_formula: "方量", amount_formula: "price（） * 方量", amount_decimals: 2 },
  };
  const impact = await preview(draft);
  assert.equal(impact.after, 200);
  const version = await publish(draft, impact.token);
  assert.ok(version.plan.mode === "formula");
  assert.ok(version.plan.prices?.some(row => row.customer_name === "甲厂" && row.price === 25));
  await store.savePrice({ ...price, price: 99 });
  const board = await request<DashboardData>("/api/dashboard?scope=pump");
  assert.equal(board.rows[0].unit_price, 25);
  assert.equal(board.kpi.amount, 200);
});

test("示例未填方量时，调价前后分别按各自的方量公式推算", async t => {
  const { preview, publish, request } = await fixture(t);
  const sample = {
    entry_date: "2026-11-02", customer_name: "甲厂", truck_model: "三号", volume: null, remark: "3*2+2",
  };
  const draft: Draft = {
    scope: "mixer", effective_from: "2026-11-01", sample,
    plan: { mode: "formula", volume_formula: "算式(备注) * 2", amount_formula: "30 * 方量", amount_decimals: 2 },
  };
  const impact = await preview(draft);
  assert.equal(impact.sample?.before, 240, "原规则推算 8 方");
  assert.equal(impact.sample?.volume, 16);
  assert.equal(impact.sample?.after, 480);
  await publish(draft, impact.token);
  const saved = await request<DecoratedRecord>("/api/records", { ...sample, scope: "mixer" }, 201);
  assert.equal(saved.volume, 16);
  assert.equal(saved.amount, 480);
});

test("没有存量记录且未提供示例时，也拒绝负金额公式", async t => {
  const { request, store } = await fixture(t);
  await request(previewPath, {
    scope: "pump", effective_from: "2026-11-01",
    plan: { mode: "formula", volume_formula: "方量", amount_formula: "-1", amount_decimals: 2 },
  }, 400);
  assert.deepEqual(await store.listPricingVersions(), []);
});

async function onlyCustomerPrice(store: MemoryStore) {
  // 初始泵车价目表含一条全局零元单价，先移除，才能模拟真正的缺价。
  for (const row of await store.listPrices()) {
    if (row.scope === "pump") await store.deletePrice(row.id);
  }
  await store.savePrice({ scope: "pump", customer_name: "甲厂", truck_model: "*", price: 25 });
}

test("不传 expected_amount 也拒绝负金额与缺价，保留手填零元和明确的零单价", async t => {
  const { request, store } = await fixture(t);
  const row = pump("2026-11-02", 8, "乙厂");
  const settings = { scope: "pump" as const, volume_formula: "方量", amount_decimals: 2 };
  await store.saveFormula({ ...settings, amount_formula: "-1" });
  await request("/api/records", row, 400);
  await onlyCustomerPrice(store);
  await store.saveFormula({ ...settings, amount_formula: "单价 * 方量" });
  await request("/api/records", row, 400);
  await request("/api/records/batch", { rows: [{ ...row, customer_name: "甲厂" }, row] }, 400);
  assert.deepEqual(await store.listRecords(), [], "有一条缺价就整批不入账");

  const manual = await request<DecoratedRecord>("/api/records", { ...row, amount_override: 0 }, 201);
  assert.equal(manual.amount, 0);
  assert.equal(manual.amount_source, "manual");
  await store.savePrice({ scope: "pump", customer_name: "乙厂", truck_model: "*", price: 0 });
  const free = await request<DecoratedRecord>("/api/records", row, 201);
  assert.equal(free.amount, 0);
  assert.equal(free.price_missing, false);
  assert.equal(free.amount_source, "formula");
});

test("乙厂引用甲厂的单价时，按公式实际查价结果判断是否缺价", async t => {
  const { store, request, preview, publish } = await fixture(t);
  await onlyCustomerPrice(store);
  await store.createRecord(pump("2026-11-02", 8, "乙厂"));
  const draft: Draft = {
    scope: "pump", effective_from: "2026-11-01",
    plan: { mode: "formula", volume_formula: "方量", amount_formula: '单价("甲厂") * 方量', amount_decimals: 2 },
  };
  const impact = await preview(draft);
  assert.equal(impact.after, 200);
  await publish(draft, impact.token);
  const board = await request<DashboardData>("/api/dashboard?scope=pump");
  assert.equal(board.kpi.missingPrices, 0);
  assert.equal(board.rows[0].price_missing, false);
  assert.equal(board.rows[0].amount, 200);
});

test("混合车型整批试算逐行返回并保留备注换行，金额或方量变动时拒绝整个批次", async t => {
  const { request, store, preview, publish } = await fixture(t);
  const first = pump("2026-11-02", 8);
  const second = { ...first, scope: "mixer", remark: "8×2 甲\n8×2 乙", volume: null };
  const path = "/api/pricing/quote";
  const { rows } = await request<{ rows: { amount: number | null; volume: number | null; error: string }[] }>(path, {
    rows: [first, second, { ...first, amount_override: 0 }, { ...second, remark: "8×2 甲 8×2 乙" }, { scope: "no" }],
  });
  assert.deepEqual(rows.map(r => [r.volume, r.amount]), [[8, 80], [32, 960], [8, 0], [null, null], [null, null]]);
  assert.match(rows[3].error, /歧义/);
  assert.match(rows[4].error, /类型/);
  await request(path, { rows: Array(201).fill(first) }, 400);
  assert.deepEqual(await store.listRecords(), []);
  const draft: Draft = { scope: "pump", effective_from: "2026-11-01", plan: standard(11) };
  await publish(draft, (await preview(draft)).token);
  const stale = { ...first, expected_volume: 8, expected_amount: 80 };
  await request("/api/records/batch", { rows: [second, stale] }, 400);
  await request("/api/records", stale, 409);
  await request("/api/records", { ...second, expected_volume: 16, expected_amount: 960 }, 409);
  assert.deepEqual(await store.listRecords(), []);
  await request("/api/records/batch", { rows: [second, { ...stale, expected_amount: 88 }] }, 201);
  assert.equal((await store.listRecords()).length, 2);
});

test("预览之后新增账单会让旧预览失效，金额差额与看板均保留到配置的四位", async t => {
  const { request, preview, publish } = await fixture(t);
  const draft: Draft = {
    scope: "pump", effective_from: "2026-11-01", plan: { ...standard(10.01), amount_decimals: 4 },
  };
  const initial = await preview(draft);
  await request("/api/records", pump("2026-11-02", 1.01), 201);
  await request(versionsPath, { ...draft, token: initial.token }, 409);
  const fresh = await preview(draft);
  assert.equal(fresh.delta, 0.0101);
  await publish(draft, fresh.token);
  const board = await request<DashboardData>("/api/dashboard");
  assert.equal(board.kpi.amount, 10.1101);
  assert.equal(board.groups.customer[0].amount, fresh.after);
});

test("调价与录入同时到达时，后到的请求必须看到前一笔写入", async t => {
  const { store, request, preview, publish } = await fixture(t);
  const draft: Draft = { scope: "pump", effective_from: "2026-11-01", plan: standard(20) };
  const impact = await preview(draft);
  const append = store.appendPricingVersion.bind(store);
  let started!: () => void, resume!: () => void;
  const publishing = new Promise<void>(resolve => { started = resolve; });
  const wait = new Promise<void>(resolve => { resume = resolve; });
  store.appendPricingVersion = async (plan, id) => {
    started();
    await wait;
    return append(plan, id);
  };
  const updating = publish(draft, impact.token);
  await publishing;
  const saving = request("/api/records", { ...pump("2026-11-02", 8), expected_amount: 80, expected_volume: 8 }, 409);
  try {
    // 试算不阻塞，发布完成前读到的仍是旧价。
    const quote = await request<{ rows: { amount: number }[] }>("/api/pricing/quote", { rows: [pump("2026-11-02", 8)] });
    assert.equal(quote.rows[0].amount, 80);
  } finally {
    resume();
  }
  await Promise.all([updating, saving]);
  assert.deepEqual(await store.listRecords(), []);
});
