import assert from "node:assert/strict";
import test from "node:test";

import {
  arithmeticFromNote,
  buildOcrPrompt,
  extractJson,
  mergeMixerEntries,
  normalizeOcrResult,
  recognizeLedger,
} from "../src/server/ocr.js";

test("提示词带上客户与车型名单", () => {
  const prompt = buildOcrPrompt({ customers: ["朱水波", "贾建"], truckModels: ["一号", "二号"] });
  assert.match(prompt, /客户：朱水波、贾建/);
  assert.match(prompt, /车型：一号、二号/);
  assert.match(prompt, /只输出严格 JSON/);
  assert.match(prompt, /8\+3/);
  assert.match(prompt, /手写会换行/);
});

test("提示词在没有名单时也能用", () => {
  const prompt = buildOcrPrompt({});
  assert.match(prompt, /暂无名单/);
});

test("提示词不写死示例日期，并要求读不到日期就留空", () => {
  const prompt = buildOcrPrompt({});
  // 之前提示词里拿「11月18日」当例子，模型读不清日期时直接照抄，导致识别后日期全变成 11-18
  assert.doesNotMatch(prompt, /11月18日|11-18|11\.18/);
  assert.match(prompt, /空字符串/);
  assert.match(prompt, /不要猜/);
});

test("照片缺日期时保持空字符串，即使传入了今天", () => {
  const options = { today: "2032-01-02" };
  assert.equal(normalizeOcrResult({ entries: [] }, options).date, "");
  for (const date of ["", "   ", null, ["2032-01-01"]]) {
    assert.equal(normalizeOcrResult({ date }, options).date, "");
  }
});

test("extractJson 容忍代码块与前后废话", () => {
  assert.deepEqual(extractJson('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(extractJson('好的，结果如下：{"a":2} 希望有帮助'), { a: 2 });
  assert.throws(() => extractJson("没有 JSON"), /不是合法|合法的 JSON/);
});

test("normalizeOcrResult 归一化字段并过滤脏数据", () => {
  const result = normalizeOcrResult(
    {
      date: "2026-11-18",
      entries: [
        { table: "pump", customer: " 贾建 ", truck_model: "二号", volume: "35", note: "垫层", confidence: 0.9 },
        { table: "mixer", customer: "朱水波", volume: 52, note: "12×3 姜，8×2 薛" },
        { table: "unknown", customer: "x", volume: 1 },
        { table: "pump", customer: "", volume: 0 },
        { table: "pump", customer: "亿德鑫", volume: 8, confidence: 1.7 },
      ],
    },
    { today: "2026-11-20" },
  );

  assert.equal(result.date, "2026-11-18");
  assert.equal(result.entries.length, 3);
  assert.equal(result.entries[0].customer, "贾建");
  assert.equal(result.entries[0].truck_model, "二号");
  assert.equal(result.entries[0].volume, 35);
  assert.equal(result.entries[0].confidence, 0.9);
  assert.equal(result.entries[1].confidence, null);
  assert.equal(result.entries[2].confidence, 1);
});

test("只写月日时补基准年，照片明写年份则保留", () => {
  const options = { today: "2032-01-02" };
  for (const date of ["2月29日", "02-29", "2.29", "2/29"]) {
    assert.equal(normalizeOcrResult({ date }, options).date, "2032-02-29");
  }
  for (const date of ["2028-02-29", "2028年2月29日", "2028/2/29"]) {
    assert.equal(normalizeOcrResult({ date }, options).date, "2028-02-29");
  }
  const serverYear = new Date().getFullYear();
  assert.equal(normalizeOcrResult({ date: "1月8日" }).date, `${serverYear}-01-08`);
  assert.equal(normalizeOcrResult({ date: "1月8日" }, { today: "2032-13-05" }).date, `${serverYear}-01-08`);
});

test("无效、残缺和歧义日期留空，避免自动进位到下个月", () => {
  for (const date of ["2031-02-29", "2月29日", "4/31", "2032-00-15", "2030-12-00", "13.1", "2月", "2030-01/02", "昨天"]) {
    assert.equal(normalizeOcrResult({ date }, { today: "2031-02-01" }).date, "", date);
  }
});

test("recognizeLedger 提示词和月日归一化使用相同的基准年", async () => {
  const result = await recognizeLedger({
    apiKey: "test-key",
    imageDataUrl: "data:image/jpeg;base64,AAAA",
    today: "2032-01-02",
    fetchImpl: async (_url, init) => {
      const prompt = JSON.parse(String(init.body)).messages[0].content;
      assert.match(prompt, /2032 年/);
      assert.doesNotMatch(prompt, /2032-01-02/);
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ choices: [{ message: { content: '{"date":"02-29","entries":[]}' } }] }),
      };
    },
  });
  assert.equal(result.date, "2032-02-29");
});

test("arithmeticFromNote 能从备注里抠出算式", () => {
  assert.equal(arithmeticFromNote("12×3 姜"), 36);
  assert.equal(arithmeticFromNote("8+3 子姜"), 11);
  assert.equal(arithmeticFromNote("8×2 薛"), 16);
  assert.equal(arithmeticFromNote("12×2 8×2 薛"), 40);
  assert.equal(arithmeticFromNote(""), null);
});

test("搅拌车方量与备注算式对不上时自动标出来并降置信度", () => {
  const result = normalizeOcrResult({
    date: "2026-11-18",
    entries: [
      { table: "mixer", customer: "朱水波", volume: 36, note: "12×3 姜", confidence: 0.95 },
      { table: "mixer", customer: "贾建", volume: 11, note: "12×3 姜", confidence: 0.95 },
    ],
  });

  assert.equal(result.entries[0].uncertain.includes("volume"), false);
  assert.equal(result.entries[1].uncertain.includes("volume"), true);
  const confidence = result.entries[1].confidence;
  assert.ok(confidence !== null && confidence <= 0.5);
});

test("同一客户的搅拌车多行合并成一条（方量相加、明细换行）", () => {
  const result = normalizeOcrResult({
    date: "2026-11-18",
    entries: [
      { table: "mixer", customer: "朱水波", volume: 36, note: "12×3 姜", raw: "朱水波 12×3 姜", confidence: 0.95 },
      { table: "mixer", customer: "朱水波", volume: 16, note: "8×2 薛", raw: "8×2 薛", confidence: 0.8, uncertain: ["customer"] },
      { table: "pump", customer: "朱水波", volume: 5, note: "地坪" },
    ],
  });

  assert.equal(result.entries.length, 2, "朱水波的泵车记录不应被合并进来");
  const merged = result.entries[0];
  assert.equal(merged.table, "mixer");
  assert.equal(merged.volume, 52);
  assert.equal(merged.note, "12×3 姜\n8×2 薛");
  assert.equal(merged.raw, "朱水波 12×3 姜 / 8×2 薛");
  assert.equal(merged.confidence, 0.8);
  assert.deepEqual(merged.uncertain, ["customer"]);
});

test("合并只作用于搅拌车，泵车同客户多条保持独立", () => {
  const merged = mergeMixerEntries([
    { table: "pump", customer: "贾建", truck_model: "", volume: 11, note: "圈梁", raw: "", confidence: null, uncertain: [] },
    { table: "pump", customer: "贾建", truck_model: "", volume: 8, note: "板坪", raw: "", confidence: null, uncertain: [] },
  ]);
  assert.equal(merged.length, 2);
  assert.equal(merged[1].volume, 8);
});

test("recognizeLedger 解析模型返回内容", async () => {
  const fakeFetch = async () => ({
    ok: true,
    status: 200,
    text: async () =>
      JSON.stringify({
        choices: [
          {
            message: {
              content: '```json\n{"date":"2026-11-18","entries":[{"table":"pump","customer":"贾建","volume":35,"note":"垫层"}]}\n```',
            },
          },
        ],
      }),
  });

  const result = await recognizeLedger({
    apiKey: "test-key",
    imageDataUrl: "data:image/jpeg;base64,AAAA",
    dicts: { customers: ["贾建"] },
    today: "2026-11-20",
    fetchImpl: fakeFetch,
  });

  assert.equal(result.date, "2026-11-18");
  assert.equal(result.entries[0].customer, "贾建");
  assert.equal(result.entries[0].volume, 35);
});

test("recognizeLedger 在接口报错时抛出可读信息", async () => {
  const fakeFetch = async () => ({ ok: false, status: 401, text: async () => '{"message":"Invalid API-key"}' });
  await assert.rejects(
    () => recognizeLedger({ apiKey: "bad", imageDataUrl: "data:image/jpeg;base64,AAAA", fetchImpl: fakeFetch }),
    /401.*Invalid API-key/,
  );
});

test("recognizeLedger 没有 key 时直接报错", async () => {
  await assert.rejects(() => recognizeLedger({ apiKey: "", imageDataUrl: "data:image/jpeg;base64,AAAA" }), /DASHSCOPE_API_KEY/);
});
