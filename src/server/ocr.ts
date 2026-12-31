/**
 * 手写台账识别：调用阿里云百炼（DashScope）的视觉模型，把照片转成结构化草稿。
 * 只负责“识别 + 归一化”，写库由前端确认后调 /api/records 完成。
 */

import type { OcrEntry, OcrResult } from "../shared/types.js";
import { isScope } from "./scopes.js";
import { evaluateRemarkExpression } from "./formula.js";

const ENDPOINT = "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions";

export const DEFAULT_OCR_MODEL = "qwen3-vl-plus";

interface OcrDicts {
  customers?: string[];
  truckModels?: string[];
}

function calendarDate(year: number, month: number, day: number) {
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return "";
  return date.toISOString().slice(0, 10);
}

function referenceYear(today: string) {
  if (/^\d{4}-\d{2}-\d{2}$/.test(today)) {
    const [year, month, day] = today.split("-").map(Number);
    if (calendarDate(year, month, day)) return year;
  }
  return new Date().getFullYear();
}

/** 只补年份。缺少月、日任一项时留空，让前端保留已选日期。 */
function photoDate(value: unknown, today: string) {
  if (typeof value !== "string") return "";
  const text = value.trim();
  if (!/^(?:\d{4}年)?\d{1,2}月\d{1,2}[日号]?$/.test(text) &&
      !/^(?:\d{4}([./-])\d{1,2}\1|\d{1,2}[./-])\d{1,2}$/.test(text)) return "";
  const parts = text.replace(/[日号]$/, "").split(/[年月./-]/).map(Number);
  const [year, month, day] = parts.length === 2 ? [referenceYear(today), ...parts] : parts;
  return calendarDate(year, month, day);
}

export function buildOcrPrompt({ customers = [], truckModels = [] }: OcrDicts = {}, today = "") {
  const customerHint = customers.length ? `客户：${customers.join("、")}` : "客户：（暂无名单）";
  const modelHint = truckModels.length ? `车型：${truckModels.join("、")}` : "车型：（暂无名单）";

  return `你是混凝土运输记账的录入员。用户会给你一张手写台账照片，你只负责把内容转成结构化 JSON，不要解释、不要寒暄。

台账的样子：
- 顶部可能写年月日、月日，或没有日期。
- 上半部分：泵车作业，每行带编号 ①②③ 不一定按照顺序，格式是「圈数字->汉字的几号泵 客户 施工地点 方量」，例如「一号 亿德鑫 板墙 8方」。
- 下半部分：搅拌车运输，没有编号，格式是「客户 每车方量×车数 司机姓氏」，例如「朱水波 12×3 姜」。

参考名单（只在字迹形近、拿不准时用来校正，不要强行套用；明显不匹配就当新客户）：
${customerHint}
${modelHint}

只输出严格 JSON，不要 markdown 代码块：
{
  "date": "照片写了年月日就填 YYYY-MM-DD，只有月日就填 MM-DD，没有日期就填空字符串，不要猜",
  "entries": [
    {
      "table": "pump" 或 "mixer",
      "customer": "客户名称",
      "truck_model": "车型：泵车按圈号填（①→一号、②→二号、③→三号、④→四号）；搅拌车没写就留空字符串",
      "volume": 数字,
      "note": "泵车填施工地点；搅拌车填原始算式，例如 12×3 姜",
      "raw": "该行原文的抄录",
      "confidence": 0 到 1,
      "uncertain": ["不确定的字段名"]
    }
  ]
}

识别要点：
1. 有编号 ①②③④ 的行 → pump，**圈号就是车型**：① = 一号、② = 二号、③ = 三号、④ = 四号，把对应车号填进 truck_model；没有编号且形如「客户 12×3 姜」的行 → mixer，truck_model 留空。
2. mixer 一行只对应一个「数字×数字」加一个司机姓氏，volume = 相乘结果；同一客户连续多行则拆成多条，不要合并成一行。
3. 「8+3」是加法，不要改写成「8×3」或「8×3 姜」；「8×2」才是乘法。
4. 数字照实读，不要把 3.5 读成 35、也不要反过来；看不清就写进 uncertain 并给出最可能的值。
5. 客户名优先用参考名单里字形最接近的那个；认不出的字用「?」代替并写进 uncertain。
6. 日期只有「月日」时，只输出 MM-DD，系统会按 ${referenceYear(today)} 年补全年份。照片明确写了年份则保留原年。
7. 被划掉的内容不要输出；不要臆造不存在的行。
8. **手写会换行**：一条记录常因写不下而折到下一行，要把它并回同一条，不要拆成新行。
   - 典型情况：上一行行尾只写了「8」、下一行单独写「5方」，应读成 **85 方**，并把 raw 写成两行拼起来；
   - 8 和 5、3 和 5 最容易混，逐位核对。
9. **搅拌车部分同一客户常有 2～3 行**（不同司机）。只读到一行就结束是最常见的漏识别，请把该客户名下的每一行都读出来、逐行输出。
10. **日期只抄照片上的**：照片上没有日期、日期被裁掉、看不清或无效，date 一律填空字符串 ""，不要拿今天凑数。
11. 不确定就降低 confidence，不要为了凑数而猜。`;
}

/** 模型偶尔会套 ```json 代码块或前后加话，这里做健壮提取。 */
export function extractJson(text: unknown): unknown {
  let value = String(text ?? "").trim();
  value = value.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();

  try {
    return JSON.parse(value);
  } catch {
    const start = value.indexOf("{");
    const end = value.lastIndexOf("}");
    if (start >= 0 && end > start) {
      return JSON.parse(value.slice(start, end + 1));
    }
    throw new Error("模型没有返回合法的 JSON");
  }
}

/** 把模型输出归一化成前端可直接渲染的草稿。 */
export function normalizeOcrResult(raw: unknown, { today = "" } = {}): OcrResult {
  if (!raw || typeof raw !== "object") throw new Error("识别结果为空");

  const ledger = raw as { date?: unknown; entries?: unknown };
  const date = photoDate(ledger.date, today);

  const entries: OcrEntry[] = [];
  const rows: unknown[] = Array.isArray(ledger.entries) ? ledger.entries : [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const item = row as Partial<Record<keyof OcrEntry, unknown>>;
    const table = String(item?.table || "").toLowerCase();
    if (!isScope(table)) continue;

    const customer = String(item?.customer ?? "").trim().slice(0, 128);
    const volume = Number(item?.volume);
    if (!customer && !(volume > 0)) continue;

    const note = String(item?.note ?? "").trim().slice(0, 255);
    const volumeValue = Number.isFinite(volume) ? Math.round(volume * 1000) / 1000 : 0;
    const uncertain = Array.isArray(item?.uncertain) ? item.uncertain.map((value: unknown) => String(value)).slice(0, 6) : [];
    const rawConfidence = Number(item?.confidence);
    let confidence = Number.isFinite(rawConfidence) ? Math.min(Math.max(rawConfidence, 0), 1) : null;

    // 搅拌车：用备注里的算式反算方量，对不上就标出来并压低置信度
    if (table === "mixer") {
      const expected = arithmeticFromNote(note);
      if (expected !== null && Math.abs(expected - volumeValue) > 0.001) {
        if (!uncertain.includes("volume")) uncertain.push("volume");
        confidence = confidence === null ? 0.5 : Math.min(confidence, 0.5);
      }
    }

    entries.push({
      table,
      customer,
      truck_model: String(item?.truck_model ?? "").trim().slice(0, 64),
      volume: volumeValue,
      note,
      raw: String(item?.raw ?? "").trim().slice(0, 255),
      confidence,
      uncertain,
    });
  }

  return { date, entries: mergeMixerEntries(entries) };
}

/**
 * 从搅拌车备注里抠出算式求和（去掉中文司机名），用于反算校验。
 * 例如「12×3 姜」→ 36；「8+3 子姜」→ 11；无法解析时返回 null。
 */
export function arithmeticFromNote(note: unknown) {
  const cleaned = String(note ?? "")
    .replace(/[\u4e00-\u9fa5]+/g, " ")
    .replace(/[，,；;、]/g, "+")
    .trim();
  if (!/\d/.test(cleaned)) return null;

  const result = evaluateRemarkExpression(cleaned);
  return result.error ? null : result.value;
}

const round3 = (value: number) => Math.round(value * 1000) / 1000;

/**
 * 搅拌车按「同一客户当天一条」合并：方量相加，司机明细用换行连接。
 * 与历史台账的写法保持一致（一条记录里多行司机明细）。
 */
export function mergeMixerEntries(entries: OcrEntry[]) {
  const merged: OcrEntry[] = [];
  const indexByCustomer = new Map<string, number>();

  for (const entry of entries) {
    if (entry.table !== "mixer" || !entry.customer) {
      merged.push(entry);
      continue;
    }

    const existingIndex = indexByCustomer.get(entry.customer);
    if (existingIndex === undefined) {
      indexByCustomer.set(entry.customer, merged.length);
      merged.push({ ...entry, uncertain: [...entry.uncertain] });
      continue;
    }

    const target = merged[existingIndex];
    target.volume = round3(target.volume + entry.volume);
    target.note = [target.note, entry.note].filter(Boolean).join("\n");
    target.raw = [target.raw, entry.raw].filter(Boolean).join(" / ");
    if (entry.confidence !== null) {
      target.confidence =
        target.confidence === null ? entry.confidence : Math.min(target.confidence, entry.confidence);
    }
    target.uncertain = [...new Set([...target.uncertain, ...entry.uncertain])];
  }

  return merged;
}

interface RecognitionOptions {
  apiKey: string;
  model?: string;
  imageDataUrl: string;
  dicts?: OcrDicts;
  today?: string;
  timeoutMs?: number;
  fetchImpl?: (url: string, init: RequestInit) => Promise<Pick<Response, "ok" | "status" | "text">>;
}

/** 调用视觉模型识别一张图。 */
export async function recognizeLedger({
  apiKey,
  model = DEFAULT_OCR_MODEL,
  imageDataUrl,
  dicts = {},
  today = "",
  timeoutMs = 120000,
  fetchImpl = fetch,
}: RecognitionOptions) {
  if (!apiKey) throw new Error("未配置 DASHSCOPE_API_KEY");

  const payload = {
    model,
    messages: [
      { role: "system", content: buildOcrPrompt(dicts, today) },
      {
        role: "user",
        content: [
          { type: "image_url", image_url: { url: imageDataUrl } },
          { type: "text", text: "识别这张台账，严格按 JSON 输出。" },
        ],
      },
    ],
    temperature: 0.1,
  };

  const response = await fetchImpl(ENDPOINT, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  });

  const text = await response.text();
  if (!response.ok) {
    throw new Error(`识别服务返回 ${response.status}：${text.slice(0, 200)}`);
  }

  let body: { choices?: { message?: { content?: unknown } }[] } | null;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error("识别服务返回的不是 JSON");
  }

  const message = body?.choices?.[0]?.message?.content;
  const content = Array.isArray(message)
    ? message.map((part: { text?: unknown } | null) => part?.text || "").join("")
    : String(message || "");

  if (!content) throw new Error("识别服务没有返回内容");

  const parsed = extractJson(content);
  return normalizeOcrResult(parsed, { today });
}
