import assert from "node:assert/strict";
import test from "node:test";
import type { Pool } from "mysql2/promise";

import { MemoryStore } from "../src/server/memory-store.js";
import { MysqlStore } from "../src/server/store.js";
import type { PricingPlan, PricingVersion } from "../src/shared/types.js";

function pumpPlan(): Extract<PricingPlan, { mode: "standard" }> {
  return {
    mode: "standard", rate: 20.25, minimum: 800, amount_decimals: 2, volume_formula: "方量",
    exceptions: [{ customer: "蒲发混凝土", from: "2026-09-01", rate: null, minimum: 600 }],
  };
}

const pump = { scope: "pump", effective_from: "2026-09-01" } as const;
const mixer: Omit<PricingVersion, "id"> = {
  scope: "mixer",
  effective_from: "2026-11-01",
  plan: {
    mode: "formula", volume_formula: "算式(备注)", amount_formula: "单价 * 方量", amount_decimals: 0,
    prices: [{ id: 9, scope: "mixer", customer_name: "甲", truck_model: "*", price: 0, note: "首日免收\n复查“零价”" }],
  },
};

test("价格版本按发布顺序列出，车种独立，可同日修订和补发更早日期", async () => {
  const store = new MemoryStore();
  assert.deepEqual(await store.listPricingVersions(), []);
  const first = await store.appendPricingVersion({ ...pump, plan: pumpPlan() }, 0);
  assert.ok(first);
  assert.equal(await store.appendPricingVersion(mixer, first.id), null);
  const other = await store.appendPricingVersion(mixer, 0);
  assert.ok(other);
  const revision = await store.appendPricingVersion({ ...pump, plan: { ...pumpPlan(), rate: 21 } }, first.id);
  assert.ok(revision);
  const earlier = await store.appendPricingVersion({ ...pump, effective_from: "2026-08-01", plan: pumpPlan() }, revision.id);
  assert.ok(earlier);
  assert.equal(await store.appendPricingVersion({ ...pump, plan: pumpPlan() }, revision.id), null);
  assert.deepEqual(await store.listPricingVersions(), [first, other, revision, earlier]);
  assert.ok(first.id < other.id && other.id < revision.id && revision.id < earlier.id);
});

test("传入、返回、查询所得的嵌套数据都与已保存版本独立", async () => {
  const store = new MemoryStore();
  const plan = pumpPlan();
  const saved = await store.appendPricingVersion({ ...pump, plan }, 0);
  assert.ok(saved?.plan.mode === "standard");
  plan.exceptions[0].customer = "修改输入";
  saved.plan.exceptions[0].minimum = 0;
  const [read] = await store.listPricingVersions();
  assert.deepEqual(read.plan, pumpPlan());
  assert.ok(read.plan.mode === "standard");
  read.plan.exceptions.length = 0;
  assert.deepEqual((await store.listPricingVersions())[0].plan, pumpPlan());
});

test("并发首次发布及后续修订各只追加一版", async () => {
  const store = new MemoryStore();
  let expected = 0;
  for (let i = 1; i <= 2; i++) {
    const result = await Promise.all([1, 2, 3].map(() => store.appendPricingVersion(mixer, expected)));
    assert.equal(result.filter(item => item === null).length, 2);
    const winner = result.find(item => item !== null);
    assert.ok(winner);
    assert.equal((await store.listPricingVersions()).length, i);
    expected = winner.id;
  }
});

// 仅模拟 mysql2 连接，不访问数据库。模拟两个事务读到同一上一版后插入时的唯一键冲突。
function transaction(latest: number, failure?: Error) {
  const calls: string[] = [];
  const connection = {
    async beginTransaction() { calls.push("begin"); },
    async query(sql: string, params: unknown[]) {
      if (sql.startsWith("SELECT")) {
        calls.push("read");
        assert.match(sql, /WHERE scope = \? ORDER BY id DESC LIMIT 1/);
        assert.deepEqual(params, [mixer.scope]);
        return [latest ? [{ id: latest }] : []];
      }
      calls.push("insert");
      assert.match(sql, /^INSERT INTO pricing_versions /);
      assert.deepEqual(params, [mixer.scope, latest, mixer.effective_from, JSON.stringify(mixer.plan)]);
      if (failure) throw failure;
      return [{ insertId: 15 }];
    },
    async commit() { calls.push("commit"); },
    async rollback() { calls.push("rollback"); },
    release() { calls.push("release"); },
  };
  const pool = { async getConnection() { return connection; } } as unknown as Pool;
  return { store: new MysqlStore(pool), calls };
}

test("MySQL 发布时比对同类型最新 id，正确提交或回滚并释放连接", async () => {
  const ok = transaction(12);
  assert.deepEqual(await ok.store.appendPricingVersion(mixer, 12), { ...mixer, id: 15 });
  assert.deepEqual(ok.calls, ["begin", "read", "insert", "commit", "release"]);
  const stale = transaction(12);
  assert.equal(await stale.store.appendPricingVersion(mixer, 0), null);
  assert.deepEqual(stale.calls, ["begin", "read", "rollback", "release"]);
  const race = transaction(0, Object.assign(new Error("重复"), { code: "ER_DUP_ENTRY" }));
  assert.equal(await race.store.appendPricingVersion(mixer, 0), null);
  assert.deepEqual(race.calls, ["begin", "read", "insert", "rollback", "release"]);
  const failure = transaction(12, new Error("写入失败"));
  await assert.rejects(failure.store.appendPricingVersion(mixer, 12), /写入失败/);
  assert.deepEqual(failure.calls, ["begin", "read", "insert", "rollback", "release"]);
});

test("MySQL 读取按 id 升序，保留日期、价格快照、换行和零值", async () => {
  const pool = {
    async query(sql: string) {
      assert.match(sql, /FROM pricing_versions ORDER BY id ASC/);
      return [[{ id: 15, scope: mixer.scope, effective_from: mixer.effective_from, plan_json: JSON.stringify(mixer.plan) }]];
    },
  } as unknown as Pool;
  assert.deepEqual(await new MysqlStore(pool).listPricingVersions(), [{ ...mixer, id: 15 }]);
});
