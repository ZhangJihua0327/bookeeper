import type { IncomingMessage, ServerResponse } from "node:http";
import type { TLSSocket } from "node:tls";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildSessionCookie,
  clearSessionCookie,
  createLoginLimiter,
  parseCookies,
  safeEqual,
  SESSION_COOKIE,
  signSession,
  verifySession,
} from "./auth.js";
import {
  validatePricingFormula,
  evaluateFormula,
  FORMULA_FUNCTIONS,
  FORMULA_VARIABLES,
  usesPrice,
  roundNumber,
} from "./formula.js";
import {
  basePlans, deriveVolume, isValidDateText, previewChange, priceWithContext, PricingError, quote, versionOn,
  type PricingContext,
} from "./pricing.js";
export { isValidDateText } from "./pricing.js";
import { buildPriceIndex } from "./prices.js";
import { lunarYearInfo } from "./lunar.js";
import { sortRecords } from "./order.js";
import { DEFAULT_OCR_MODEL, recognizeLedger } from "./ocr.js";
import { DICT_KINDS, formatDate, isDictKind, isScope, SCOPE_KEYS, SCOPES, scopeDef, toFormulaValues } from "./scopes.js";
import type {
  DashboardData, DecoratedRecord, DictPatch, EvaluationData, Formulas, GroupBy, GroupTotals, LedgerRecord,
  MetaData, OcrResult, RecordFilters, RecordInput, SessionData,
} from "../shared/types.js";
import type { BatchRecordItem, LedgerStore } from "./ledger-store.js";
import { DEFAULT_FORMULAS } from "./seed.js";

const here = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(here, "..", "public");
const STATIC_SITE = loadStaticSite();

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
};

const BODY_LIMIT = 256 * 1024;

export class HttpError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, message: string, code = "") {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
  }
}

type AppConfig = Pick<typeof import("./config.js").config, "appPassword" | "sessionSecret" | "sessionTtlMs" | "timeZone"> & {
  dashscope?: (typeof import("./config.js").config)["dashscope"];
};

type Logger = Pick<Console, "error">;

interface AppOptions {
  store: LedgerStore;
  config: AppConfig;
  logger?: Logger;
}

interface ApiOptions {
  request: IncomingMessage;
  response: ServerResponse;
  url: URL;
  path: string;
  method: string;
  store: LedgerStore;
  config: AppConfig;
  logger: Logger;
  limiter: ReturnType<typeof createLoginLimiter>;
  enqueueWrite: (task: () => Promise<void>) => Promise<void>;
}

export function createApp({ store, config, logger = console }: AppOptions) {
  const limiter = createLoginLimiter();
  // 单进程部署。串行执行账单和计价写入，避免重新核价到写库之间插入另一笔变更。
  // 请求体解析和只读试算不占用队列，单次失败不阻塞后续保存。
  let tail = Promise.resolve();
  function enqueueWrite(task: () => Promise<void>) {
    const pending = tail.then(task);
    tail = pending.catch(() => {});
    return pending;
  }

  return async function handle(request: IncomingMessage, response: ServerResponse) {
    const target = request.url || "/";
    const method = (request.method || "GET").toUpperCase();

    try {
      if (!target.startsWith("/api/")) {
        // 静态路由只接受资源表中的原始路径，不将用户提供的路径解析为文件名。
        serveStatic(response, target.split("?", 1)[0], method);
        return;
      }

      const url = new URL(target, "http://localhost");
      const path = decodeURIComponent(url.pathname);
      await handleApi({ request, response, url, path, method, store, config, logger, limiter, enqueueWrite });
    } catch (error) {
      if (error instanceof PricingError) {
        json(response, 400, { ok: false, error: error.message, code: "invalid_pricing" });
        return;
      }
      if (error instanceof HttpError) {
        json(response, error.status, { ok: false, error: error.message, code: error.code });
        return;
      }
      logger.error?.("[app] 未处理的错误", error);
      if (!response.headersSent) {
        json(response, 500, { ok: false, error: "服务器内部错误" });
      } else {
        response.end();
      }
    }
  };
}

async function handleApi({ request, response, url, path, method, store, config, logger, limiter, enqueueWrite }: ApiOptions) {
  // ---------- 公开接口 ----------
  if (method === "GET" && path === "/api/health") {
    const dbOk = await store.ping().catch(() => false);
    json(response, dbOk ? 200 : 503, {
      ok: dbOk,
      db: dbOk ? "up" : "down",
      time: new Date().toISOString(),
      version: "2.0.0",
      build: STATIC_SITE.build,
    });
    return;
  }

  if (method === "GET" && path === "/api/session") {
    const authenticated = isAuthenticated(request, config);
    json(response, 200, { ok: true, data: { authenticated, passwordRequired: Boolean(config.appPassword) } satisfies SessionData });
    return;
  }

  if (method === "POST" && path === "/api/login") {
    const body = await readJson(request);
    if (!config.appPassword) throw new HttpError(400, "服务未设置访问密码，直接打开即可");
    const key = clientKey(request);
    const limit = limiter.check(key);
    if (!limit.allowed) throw new HttpError(429, "尝试次数过多，请稍后再试");

    const password = String(body.password ?? "");
    if (!password || !safeEqual(password, config.appPassword)) {
      throw new HttpError(401, "密码不正确");
    }

    limiter.reset(key);
    const token = signSession(config.sessionSecret, config.sessionTtlMs);
    const cookie = buildSessionCookie(token, { ttlMs: config.sessionTtlMs, secure: isSecure(request) });
    response.setHeader("Set-Cookie", cookie);
    json(response, 200, { ok: true, data: { authenticated: true } });
    return;
  }

  if (method === "POST" && path === "/api/logout") {
    response.setHeader("Set-Cookie", clearSessionCookie());
    json(response, 200, { ok: true, data: { authenticated: false } });
    return;
  }

  // ---------- 以下接口需要登录 ----------
  if (!isAuthenticated(request, config)) {
    throw new HttpError(401, "请先登录", "unauthorized");
  }

  if (method === "GET" && path === "/api/meta") {
    const [dicts, formulas, prices, versions] = await Promise.all([
      store.listDicts(),
      store.getFormulas(),
      store.listPrices(),
      store.listPricingVersions(),
    ]);
    const grouped: MetaData["dicts"] = { customer: [], truck_model: [] };
    for (const item of dicts) {
      if (grouped[item.kind]) {
        grouped[item.kind].push({ id: item.id, label: item.label, scope: item.scope, sort_order: item.sort_order });
      }
    }
    const mergedFormulas = { ...DEFAULT_FORMULAS, ...formulas };
    const today = todayInZone(config.timeZone);
    const base = basePlans(mergedFormulas);
    const status = priceStatus({ base, versions, priceIndex: buildPriceIndex(prices) }, today);

    json(response, 200, {
      ok: true,
      data: {
        scopes: SCOPE_KEYS.map((key) => ({
          key,
          label: SCOPES[key].label,
          tableName: SCOPES[key].tableName,
          fields: SCOPES[key].fields,
        })),
        dictKinds: DICT_KINDS,
        dicts: grouped,
        pricing: { base, versions },
        formulas: mergedFormulas,
        formulaDefaults: DEFAULT_FORMULAS,
        usesPrice: status.usesPrice,
        prices,
        priceConfigured: status.priceConfigured,
        variables: FORMULA_VARIABLES,
        functions: FORMULA_FUNCTIONS,
        today,
        lunar: lunarYearInfo(today),
        ocr: { enabled: Boolean(config.dashscope?.apiKey), model: config.dashscope?.model || DEFAULT_OCR_MODEL },
      } satisfies MetaData,
    });
    return;
  }

  if (method === "GET" && path === "/api/records") {
    const filters = readFilters(url);
    const context = await loadContext(store, filters);
    const rows = context.records.map((row) => priceWithContext(row, context));
    json(response, 200, { ok: true, data: { rows, total: rows.length } });
    return;
  }

  if (method === "GET" && path === "/api/dashboard") {
    const filters = readFilters(url, { allByDefault: true });
    const context = await loadContext(store, filters);
    const rows = context.records.map((row) => priceWithContext(row, context));
    json(response, 200, { ok: true, data: buildDashboard(rows, context, todayInZone(config.timeZone)) });
    return;
  }

  if (method === "GET" && path === "/api/export.csv") {
    const filters = readFilters(url, { allByDefault: true });
    const context = await loadContext(store, filters);
    const rows = context.records.map((row) => priceWithContext(row, context));
    const csv = buildCsv(rows);
    response.writeHead(200, {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="bookeeper-${filters.from || "all"}-${filters.to || "now"}.csv"`,
      "Cache-Control": "no-store",
    });
    response.end("\uFEFF" + csv);
    return;
  }

  if (method === "POST" && path === "/api/ocr") {
    if (!config.dashscope?.apiKey) {
      throw new HttpError(503, "服务端没有配置 DASHSCOPE_API_KEY，无法识别图片");
    }

    const body = await readJson(request, 8 * 1024 * 1024);
    const date = body.date;
    if (date !== undefined && (typeof date !== "string" || !isValidDateText(date))) {
      throw new HttpError(400, "识别基准日期必须是有效的 YYYY-MM-DD 日期");
    }
    const image = String(body.image || "");
    const match = /^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=]+)$/i.exec(image);
    if (!match) throw new HttpError(400, "请上传 JPEG / PNG / WebP 图片");

    const bytes = Buffer.from(match[2], "base64");
    if (!bytes.length) throw new HttpError(400, "图片内容为空");
    if (bytes.length > 6 * 1024 * 1024) throw new HttpError(413, "图片过大（上限 6MB），请压缩后重试");

    const dicts = await store.listDicts();
    let result: OcrResult;
    try {
      result = await recognizeLedger({
        apiKey: config.dashscope.apiKey,
        model: config.dashscope.model,
        imageDataUrl: image,
        dicts: {
          customers: dicts.filter((item) => item.kind === "customer").map((item) => item.label),
          truckModels: dicts.filter((item) => item.kind === "truck_model").map((item) => item.label),
        },
        today: date ?? todayInZone(config.timeZone),
        timeoutMs: config.dashscope.timeoutMs,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error?.("[ocr] 识别失败", message);
      throw new HttpError(502, `识别失败：${message}`);
    }

    json(response, 200, { ok: true, data: { ...result, model: config.dashscope.model } });
    return;
  }

  if (method === "POST" && path === "/api/pricing/quote") {
    const body = await readJson(request, 1024 * 1024);
    if (!Array.isArray(body.rows) || body.rows.length < 1 || body.rows.length > 200) {
      throw new HttpError(400, "请一次试算 1 至 200 条记录");
    }
    const pricing = await loadPricing(store);
    const rows = body.rows.map(raw => {
      try {
        if (!raw || !isScope(raw.scope)) throw new PricingError("出车类型无效");
        const row = quote(raw, raw.scope, pricing);
        return {
          amount: row.amount, volume: row.volume, detail: row.amount_detail,
          error: row.amount_error || (row.amount < 0 ? "计算金额为负" : ""), missing: row.price_missing,
        };
      } catch (error) {
        return { amount: null, volume: null, error: (error as Error).message };
      }
    });
    json(response, 200, { ok: true, data: { rows } });
    return;
  }

  if (method === "POST" && path === "/api/evaluate") {
    const body = await readJson(request);
    const scope = String(body.scope || "pump");
    if (!isScope(scope)) throw new HttpError(400, "表类型不正确");
    const expression = String(body.expression ?? "").trim();
    if (!expression) throw new HttpError(400, "公式不能为空");

    const prices = await store.listPrices();
    const priceIndex = buildPriceIndex(prices);
    const values = toFormulaValues(scope, {
      entry_date: body.entry_date,
      truck_model: body.truck_model,
      customer_name: body.customer_name,
      volume: body.volume,
      remark: body.remark,
    });
    const price = priceIndex.resolve(scope, values["客户名称"], values["车型"]);
    values["单价"] = price.price;

    const result = evaluateFormula(expression, values, (customer, model) =>
      priceIndex.resolve(scope, customer, model),
    );
    json(response, 200, {
      ok: true,
      data: {
        ...result,
        values,
        unitPrice: price.price,
        priceMissing: price.missing,
      } satisfies EvaluationData,
    });
    return;
  }

  if (method === "POST" && path === "/api/dicts") {
    const body = await readJson(request);
    const kind = String(body.kind || "");
    if (!isDictKind(kind)) throw new HttpError(400, "字典类型不正确");
    const label = String(body.label ?? "").trim();
    if (!label) throw new HttpError(400, "名称不能为空");
    if (label.length > 64) throw new HttpError(400, "名称过长");
    const item = await store.addDict({ kind, scope: String(body.scope || "both"), label });
    json(response, 201, { ok: true, data: item });
    return;
  }

  const dictMatch = /^\/api\/dicts\/(\d+)$/.exec(path);
  if (dictMatch) {
    const id = Number(dictMatch[1]);
    if (method === "DELETE") {
      const deleted = await store.deleteDict(id);
      if (!deleted) throw new HttpError(404, "选项不存在");
      json(response, 200, { ok: true, data: { deleted: true } });
      return;
    }
    if (method === "PUT") {
      const body = await readJson(request);
      const patch: DictPatch = {};
      if (body.label !== undefined) {
        const label = String(body.label).trim();
        if (!label) throw new HttpError(400, "名称不能为空");
        patch.label = label;
      }
      if (body.sort_order !== undefined) patch.sort_order = Number(body.sort_order) || 0;
      if (body.active !== undefined) patch.active = Boolean(body.active);
      const updated = await store.updateDict(id, patch);
      if (!updated) throw new HttpError(404, "选项不存在");
      json(response, 200, { ok: true, data: updated });
      return;
    }
  }

  const preview = path === "/api/pricing/preview";
  if (["POST", "PUT", "DELETE"].includes(method) &&
      (preview || path === "/api/pricing/versions" || path === "/api/formulas" ||
       /^\/api\/(records|prices)(\/|$)/.test(path))) {
    const body = method === "DELETE" ? {} : await readJson(request, 1024 * 1024);
    const run = () => handleLedgerChange({ method, path, store, response }, body);
    return preview ? run() : enqueueWrite(run);
  }

  throw new HttpError(404, "接口不存在", "not_found");
}

async function handleLedgerChange(
  { method, path, store, response }: Pick<ApiOptions, "method" | "path" | "store" | "response">,
  body: Record<string, unknown>,
) {
  if (method === "POST" && path === "/api/records") {
    const pricing = await loadPricing(store);
    const data = normalizeRecordInput(body, pricing.formulas, pricing);
    const created = await store.createRecord(data);
    if (!created) throw new Error("无法读取新增记录");
    const context = await loadContext(store, { scope: created.scope, limit: 1 });
    const decorated = priceWithContext(created, context);
    json(response, 201, { ok: true, data: decorated });
    return;
  }

  /**
   * 批量录入：先把每一行都校验一遍，全部通过才在同一个事务里写库。
   * 有一行不合格 → 400 + 每行的问题，库里一条都不会多。
   */
  if (method === "POST" && path === "/api/records/batch") {
    const rows = Array.isArray(body.rows) ? body.rows : null;
    if (!rows) throw new HttpError(400, "批量保存要传 { rows: [...] }");
    if (!rows.length) throw new HttpError(400, "没有要保存的记录");
    if (rows.length > 200) throw new HttpError(400, "一次最多保存 200 条");

    const pricing = await loadPricing(store);
    const items: BatchRecordItem[] = [];
    const seenIds = new Set<number>();
    const problems: { index: number; error: string }[] = [];

    rows.forEach((raw, index) => {
      const row = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
      try {
        const empty = row.id === undefined || row.id === null || row.id === "";
        const id = empty ? null : Number(row.id);
        if (id !== null && (!Number.isInteger(id) || id <= 0)) throw new HttpError(400, "记录编号不正确");
        if (id !== null) {
          if (seenIds.has(id)) throw new HttpError(400, `同一批次不能重复修改记录 #${id}`);
          seenIds.add(id);
        }
        items.push({ id, data: normalizeRecordInput(row, pricing.formulas, pricing) });
      } catch (error) {
        problems.push({ index, error: error instanceof Error ? error.message : String(error) });
      }
    });

    if (problems.length) {
      json(response, 400, {
        ok: false,
        error: `第 ${problems[0].index + 1} 行：${problems[0].error}${
          problems.length > 1 ? `（共 ${problems.length} 行没通过）` : ""
        }`,
        code: "batch_invalid",
        data: { problems },
      });
      return;
    }

    let ids: number[];
    try {
      ids = await store.saveRecords(items);
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : String(error));
    }
    json(response, 201, { ok: true, data: { saved: ids.length, ids } });
    return;
  }

  const recordMatch = /^\/api\/records\/(\d+)$/.exec(path);
  if (recordMatch) {
    const id = Number(recordMatch[1]);
    if (method === "PUT") {
      const existing = await store.getRecord(id);
      if (!existing) throw new HttpError(404, "记录不存在");
      const pricing = await loadPricing(store);
      const data = normalizeRecordInput({ ...body, scope: body.scope || existing.scope }, pricing.formulas, pricing);
      const updated = await store.updateRecord(id, data);
      if (!updated) throw new HttpError(404, "记录不存在");
      const context = await loadContext(store, { scope: updated.scope, limit: 1 });
      json(response, 200, { ok: true, data: priceWithContext(updated, context) });
      return;
    }
    if (method === "DELETE") {
      const deleted = await store.deleteRecord(id);
      if (!deleted) throw new HttpError(404, "记录不存在");
      json(response, 200, { ok: true, data: { deleted: true } });
      return;
    }
  }

  if (method === "POST" && (path === "/api/pricing/preview" || path === "/api/pricing/versions")) {
    const input = body;
    const scope = String(input.scope ?? "");
    if (!isScope(scope)) throw new HttpError(400, "出车类型无效");
    const context = await loadContext(store, { scope, from: dateOnly(String(input.effective_from || "")), limit: null });
    const { draft, expectedId, preview } = previewChange(scope, input, context, context.records);
    if (path.endsWith("/preview")) {
      json(response, 200, { ok: true, data: preview });
      return;
    }
    if (!preview.token || input.token !== preview.token) {
      throw new HttpError(409, "规则或账单已变动，请重新预览再保存");
    }
    const saved = await store.appendPricingVersion(draft, expectedId);
    if (!saved) throw new HttpError(409, "已有新版本，请刷新配置后重新预览");
    json(response, 201, { ok: true, data: saved });
    return;
  }

  if (method === "POST" && path === "/api/prices") {
    const scope = String(body.scope || "");
    if (!isScope(scope)) throw new HttpError(400, "表类型不正确");
    const price = readPrice(body.price);
    const saved = await store.savePrice({
      scope,
      customer_name: String(body.customer_name || "*").trim() || "*",
      truck_model: String(body.truck_model || "*").trim() || "*",
      price,
      note: String(body.note || "").trim().slice(0, 255),
    });
    json(response, 201, { ok: true, data: saved });
    return;
  }

  const priceMatch = /^\/api\/prices\/(\d+)$/.exec(path);
  if (priceMatch && method === "DELETE") {
    const deleted = await store.deletePrice(Number(priceMatch[1]));
    if (!deleted) throw new HttpError(404, "单价不存在");
    json(response, 200, { ok: true, data: { deleted: true } });
    return;
  }
  if (priceMatch && method === "PUT") {
    const price = readPrice(body.price);
    const saved = await store.savePrice({
      id: Number(priceMatch[1]),
      customer_name: String(body.customer_name || "*").trim() || "*",
      truck_model: String(body.truck_model || "*").trim() || "*",
      price,
      note: String(body.note || "").trim().slice(0, 255),
    });
    if (!saved) throw new HttpError(404, "单价不存在");
    json(response, 200, { ok: true, data: saved });
    return;
  }

  if (method === "PUT" && path === "/api/formulas") {
    const scope = String(body.scope || "");
    if (!isScope(scope)) throw new HttpError(400, "表类型不正确");

    const volumeFormula = String(body.volume_formula ?? "").trim();
    const amountFormula = String(body.amount_formula ?? "").trim();
    if (!volumeFormula) throw new HttpError(400, "方量公式不能为空");
    if (!amountFormula) throw new HttpError(400, "金额公式不能为空");

    for (const [name, formula] of [
      ["方量公式", volumeFormula],
      ["金额公式", amountFormula],
    ]) {
      try {
        validatePricingFormula(formula);
      } catch (error) {
        throw new HttpError(400, `${name}语法错误：${error instanceof Error ? error.message : String(error)}`);
      }
    }

    if ((await store.listPricingVersions()).some(version => version.scope === scope)) {
      throw new HttpError(409, "已启用按日期计价，请从计价规则发布新版本");
    }
    const decimals = clampDecimals(body.amount_decimals);
    const saved = await store.saveFormula({
      scope,
      volume_formula: volumeFormula,
      amount_formula: amountFormula,
      amount_decimals: decimals,
    });
    json(response, 200, { ok: true, data: saved });
    return;
  }

  throw new HttpError(404, "接口不存在", "not_found");
}

// ---------------------------------------------------------------- 静态文件

/** 启动时只读一次。入口和其相对导入的模块使用同一个版本目录。 */
function loadStaticSite() {
  const files = new Map<string, Buffer>();
  const index = readFileSync(join(PUBLIC_DIR, "index.html"));
  const hash = createHash("sha256").update(index);
  const assets = ["app.js", "pricing.js", "styles.css", "board.css", "entry.css", "pricing.css"];
  for (const name of assets) {
    const bytes = readFileSync(join(PUBLIC_DIR, name));
    files.set("/" + name, bytes);
    hash.update(name + ":" + bytes.length + ":").update(bytes);
  }
  const build = hash.digest("hex").slice(0, 16);
  const prefix = "/assets/" + build;
  for (const name of assets) files.set(prefix + "/" + name, files.get("/" + name)!);
  const html = index.toString("utf8")
    .replace("<head>", `<head>\n    <meta name="app-build" content="${build}" />`)
    .replace(/(src|href)="(\/[^"]+)"/g, (original, attr, path) =>
      files.has(path) ? `${attr}="${prefix}${path}"` : original);
  const page = Buffer.from(html);
  files.set("/", page);
  files.set("/index.html", page);
  files.set("/favicon.svg", readFileSync(join(PUBLIC_DIR, "favicon.svg")));
  return { build, files };
}

function serveStatic(response: ServerResponse, path: string, method: string) {
  if (method !== "GET" && method !== "HEAD") {
    throw new HttpError(405, "不支持的请求方法");
  }

  const content = STATIC_SITE.files.get(path);
  if (!content) throw new HttpError(404, "页面不存在");
  const type = MIME[extname(path === "/" ? "index.html" : path)] || "application/octet-stream";
  const cache = path.startsWith("/assets/") ? "public, max-age=31536000, immutable"
    : path === "/" || path === "/index.html" ? "no-store" : "no-cache";
  response.writeHead(200, {
    "Content-Type": type,
    "Content-Length": content.length,
    "Cache-Control": cache,
    "X-Content-Type-Options": "nosniff",
  });
  if (method === "HEAD") {
    response.end();
    return;
  }
  response.end(content);
}

// ---------------------------------------------------------------- 数据组装

async function loadPricing(store: LedgerStore) {
  const [saved, prices, versions] = await Promise.all([
    store.getFormulas(), store.listPrices(), store.listPricingVersions(),
  ]);
  const formulas = { ...DEFAULT_FORMULAS, ...saved };
  return { formulas, base: basePlans(formulas), prices, priceIndex: buildPriceIndex(prices), versions };
}

async function loadContext(store: LedgerStore, filters: RecordFilters) {
  const [pricing, records] = await Promise.all([loadPricing(store), store.listRecords(filters)]);
  return { ...pricing, records: sortRecords(records) };
}

export function decorate(record: LedgerRecord, formulas: Formulas, priceIndex: ReturnType<typeof buildPriceIndex>): DecoratedRecord {
  return priceWithContext(record, { base: basePlans(formulas), priceIndex, prices: [], versions: [] });
}

type PriceStatusInput = Pick<PricingContext, "base" | "versions" | "priceIndex">;

function priceStatus(context: PriceStatusInput, today: string) {
  const indexes = SCOPE_KEYS.flatMap(scope => {
    const plan = versionOn(context.versions, scope, today)?.plan ?? context.base[scope];
    if (plan.mode !== "formula" || (!usesPrice(plan.amount_formula) && !usesPrice(plan.volume_formula))) return [];
    return [(plan.prices ? buildPriceIndex(plan.prices) : context.priceIndex).hasPositive(scope)];
  });
  return { usesPrice: indexes.length > 0, priceConfigured: indexes.every(Boolean) };
}

export function buildDashboard(
  rows: DecoratedRecord[],
  context: PriceStatusInput,
  today: string,
): DashboardData {
  const kpi = {
    count: rows.length,
    volume: 0,
    amount: 0,
    customers: new Set<string>(),
    missingPrices: 0,
    amountErrors: 0,
  };

  const byScope = {
    pump: { count: 0, volume: 0, amount: 0 },
    mixer: { count: 0, volume: 0, amount: 0 },
  };

  for (const row of rows) {
    const volume = Number(row.volume) || 0;
    const amount = Number(row.amount) || 0;

    kpi.volume += volume;
    kpi.amount += amount;
    if (row.customer_name) kpi.customers.add(row.customer_name);
    if (row.price_missing) kpi.missingPrices += 1;
    if (row.amount_error) kpi.amountErrors += 1;

    const bucket = byScope[row.scope];
    if (bucket) {
      bucket.count += 1;
      bucket.volume += volume;
      bucket.amount += amount;
    }
  }

  return {
    kpi: {
      count: kpi.count,
      volume: round3(kpi.volume),
      amount: roundNumber(kpi.amount, 4),
      customers: kpi.customers.size,
      avgPrice: kpi.volume > 0 ? round2(kpi.amount / kpi.volume) : 0,
      missingPrices: kpi.missingPrices,
      amountErrors: kpi.amountErrors,
    },
    scopes: {
      pump: {
        count: byScope.pump.count,
        volume: round3(byScope.pump.volume),
        amount: roundNumber(byScope.pump.amount, 4),
        avgPrice: byScope.pump.volume > 0 ? round2(byScope.pump.amount / byScope.pump.volume) : 0,
      },
      mixer: {
        count: byScope.mixer.count,
        volume: round3(byScope.mixer.volume),
        amount: roundNumber(byScope.mixer.amount, 4),
        avgPrice: byScope.mixer.volume > 0 ? round2(byScope.mixer.amount / byScope.mixer.volume) : 0,
      },
    },
    groups: {
      customer: groupRows(rows, (row) => row.customer_name || "未填写客户", "customer"),
      model: groupRows(rows, (row) => row.truck_model || "未填写车型", "model"),
      date: groupRows(rows, (row) => row.entry_date || "未填日期", "date").sort((a, b) => {
        if (a.key === "未填日期") return 1;
        if (b.key === "未填日期") return -1;
        return a.key < b.key ? -1 : 1;
      }),
      scope: groupRows(rows, (row) => row.scope_label || row.scope, "scope"),
    },
    rows,
    priceConfigured: priceStatus(context, today).priceConfigured,
  };
}

function groupRows(rows: DecoratedRecord[], keyFn: (row: DecoratedRecord) => string, order: GroupBy) {
  const groups = new Map<string, GroupTotals>();
  for (const row of rows) {
    const key = keyFn(row);
    const current = groups.get(key) || { key, count: 0, volume: 0, amount: 0 };
    current.count += 1;
    current.volume += Number(row.volume) || 0;
    current.amount += Number(row.amount) || 0;
    groups.set(key, current);
  }
  const list = [...groups.values()].map((item) => ({
    ...item,
    volume: round3(item.volume),
    amount: roundNumber(item.amount, 4),
  }));
  if (order === "date") return list;
  return list.sort((a, b) => b.amount - a.amount || b.volume - a.volume);
}

// ---------------------------------------------------------------- 输入处理

export function normalizeRecordInput(body: Record<string, unknown>, formulas: Formulas, pricing?: PricingContext): RecordInput {
  const scope = String(body.scope ?? "");
  if (!isScope(scope)) throw new HttpError(400, "表类型不正确");

  const data: RecordInput = {
    scope,
    volume: 0,
    entry_date: String(body.entry_date ?? "").trim(),
    truck_model: String(body.truck_model ?? "").trim().slice(0, 64),
    customer_name: String(body.customer_name ?? "").trim().slice(0, 128),
    remark: String(body.remark ?? "").trim().slice(0, 1000),
    amount_override: null,
  };

  const errors = [];
  if (!isValidDateText(data.entry_date)) {
    errors.push("日期格式应为 YYYY-MM-DD（例如 2026-11-18）");
  }

  // 金额留空 → 用公式算；填了 → 以手填值为准
  if (body.amount_override !== undefined && body.amount_override !== null && body.amount_override !== "") {
    const override = Number(body.amount_override);
    if (!Number.isFinite(override) || override < 0) errors.push("金额必须是不小于 0 的数字");
    else data.amount_override = round2(override);
  }

  let volume = body.volume === "" || body.volume === null || body.volume === undefined ? NaN : Number(body.volume);
  if (body.volume == null || body.volume === "") {
    const version = versionOn(pricing?.versions || [], scope, data.entry_date);
    try {
      volume = deriveVolume(data, version?.plan ?? (pricing?.base ?? basePlans(formulas))[scope],
        pricing?.priceIndex ?? buildPriceIndex([]));
    } catch (error) {
      const reason = (error as Error).message;
      errors.push(reason.includes("方量必须大于 0") ? reason : "方量必须大于 0，" + reason);
    }
  }
  if (Number.isFinite(volume) && round3(volume) > 0) data.volume = round3(volume);
  else if (!errors.length) errors.push("方量必须大于 0");

  for (const field of scopeDef(scope).fields) {
    if (!field.required) continue;
    if (field.key === "volume") continue;
    if (!data[field.key]) errors.push(`${field.label}不能为空`);
  }

  if (errors.length) throw new HttpError(400, errors.join("；"));
  if (pricing) {
    const actual = priceWithContext({ ...data, id: 0 }, pricing);
    if (actual.amount_error || actual.price_missing || actual.amount < 0) {
      throw new HttpError(400, actual.amount_error || (actual.price_missing ? "未匹配到单价，请补充单价或手填金额" : "计算金额为负"));
    }
    if ((body.expected_amount != null && actual.amount !== body.expected_amount) ||
        (body.expected_volume != null && data.volume !== body.expected_volume)) {
      throw new HttpError(409, "计价或方量已变动，请重新核对");
    }
  }
  return data;
}

function readPrice(value: unknown) {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) {
    throw new HttpError(400, "请填写单价，零元请填写 0");
  }
  const price = Number(value);
  if (!Number.isFinite(price) || price < 0) throw new HttpError(400, "单价必须是不小于 0 的数字");
  return price;
}

function readFilters(url: URL, { allByDefault = false } = {}): RecordFilters {
  const params = url.searchParams;
  const scope = params.get("scope");
  return {
    scope: scope && isScope(scope) ? scope : "all",
    from: dateOnly(params.get("from")),
    to: dateOnly(params.get("to")),
    customer: (params.get("customer") || "").trim(),
    model: (params.get("model") || "").trim(),
    q: (params.get("q") || "").trim(),
    limit: allByDefault && !params.has("limit")
      ? null
      : Math.min(Math.max(Math.trunc(Number(params.get("limit")) || 5000), 1), 20000),
  };
}

function buildCsv(rows: DecoratedRecord[]) {
  const header = ["表", "日期", "车型", "客户名称", "方量", "单价", "金额", "备注", "计价方式"];
  const lines = [header.join(",")];
  for (const row of rows) {
    lines.push(
      [
        row.scope_label,
        formatDate(row.entry_date),
        row.truck_model,
        row.customer_name,
        row.volume,
        row.unit_price,
        row.amount,
        row.remark,
        row.amount_source === "manual" ? "手动" : "公式",
      ]
        .map(csvCell)
        .join(","),
    );
  }
  return lines.join("\r\n");
}

function csvCell(value: unknown) {
  const text = value === null || value === undefined ? "" : String(value);
  if (/[",\r\n]/.test(text)) return `"${text.replaceAll('"', '""')}"`;
  return text;
}

// ---------------------------------------------------------------- 基础设施

function isAuthenticated(request: IncomingMessage, config: AppConfig) {
  if (!config.appPassword) return true;
  const cookies = parseCookies(request.headers.cookie);
  return verifySession(config.sessionSecret, cookies[SESSION_COOKIE]);
}

function isSecure(request: IncomingMessage) {
  const proto = String(request.headers["x-forwarded-proto"] || "").split(",")[0].trim();
  return proto === "https" || Boolean((request.socket as TLSSocket)?.encrypted);
}

function clientKey(request: IncomingMessage) {
  return (
    String(request.headers["x-forwarded-for"] || "").split(",")[0].trim() ||
    request.socket?.remoteAddress ||
    "unknown"
  );
}

async function readJson(request: IncomingMessage, limit = BODY_LIMIT): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;

  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, "请求体过大");
    chunks.push(chunk);
  }

  if (!chunks.length) return {};
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, "请求体不是合法 JSON");
  }
}

function json(response: ServerResponse, status: number, payload: unknown) {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(body);
}

function dateOnly(value: string | null) {
  const text = String(value || "").trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : "";
}

function clampDecimals(value: unknown) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 2;
  return Math.min(Math.max(Math.trunc(number), 0), 4);
}

export function todayInZone(timeZone: string) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function round2(value: number) {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function round3(value: number) {
  return Math.round((value + Number.EPSILON) * 1000) / 1000;
}
