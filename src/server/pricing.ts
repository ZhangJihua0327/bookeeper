import { createHash } from "node:crypto";
import type {
  DecoratedRecord, Formulas, LedgerRecord, PricingException, PricingPlan, PricingPreview, PricingVersion,
  RecordInput, Scope, UnitPrice,
} from "../shared/types.js";
import { computeAmount, evaluateFormula, roundNumber, usesPrice, validatePricingFormula } from "./formula.js";
import { buildPriceIndex } from "./prices.js";
import { SCOPES, toFormulaValues } from "./scopes.js";
import { DEFAULT_FORMULAS } from "./seed.js";

type PriceIndex = ReturnType<typeof buildPriceIndex>;
type Candidate = Omit<PricingVersion, "id">;
export class PricingError extends Error {}

// 与 MySQL 的 DECIMAL(12,3)、DECIMAL(12,2) 一致，按实际入库精度检查。
const MAX_VOLUME = 999_999_999.999;
export const MAX_STORED_MONEY = 9_999_999_999.99;

export function pricingTextErrors(customer: string, truck: string, text: string, note = false) {
  const errors: string[] = [];
  const fields = [
    ["客户名称", customer, 128], ["车型", truck, 64], ["备注", text, note ? 255 : 1000],
  ] as const;
  for (const [label, value, limit] of fields) {
    // utf8mb4 的 VARCHAR 按字符计数。拒绝残缺的代理对，避免入库后变成替代字符。
    if (/[\ud800-\udfff]/u.test(value)) errors.push(label + "中含有无效字符");
    else if (Array.from(value).length > limit) errors.push(`${label}最多 ${limit} 个字符`);
  }
  return errors;
}

export function recordLimitErrors(row: RecordInput) {
  const errors = pricingTextErrors(row.customer_name, row.truck_model, row.remark);
  if (row.volume > MAX_VOLUME) errors.push(`方量不能超过 ${MAX_VOLUME}`);
  if (row.amount_override != null && row.amount_override > MAX_STORED_MONEY) {
    errors.push(`手填金额不能超过 ${MAX_STORED_MONEY} 元`);
  }
  return errors;
}

export function isValidDateText(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return year >= 1000 && date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

export function basePlans(formulas: Formulas): Record<Scope, PricingPlan> {
  function forScope(scope: Scope): PricingPlan {
    const formula = formulas[scope];
    if (formula.amount_formula !== DEFAULT_FORMULAS[scope].amount_formula || usesPrice(formula.volume_formula)) {
      return { ...formula, mode: "formula" };
    }
    return {
      mode: "standard", volume_formula: formula.volume_formula, amount_decimals: formula.amount_decimals,
      rate: scope === "pump" ? 20 : 30, minimum: scope === "pump" ? 800 : 0,
      exceptions: scope === "pump" ? [{ customer: "蒲发混凝土", from: "2026-09-01", minimum: 600, rate: null }] : [],
    };
  }
  return { pump: forScope("pump"), mixer: forScope("mixer") };
}

export function versionOn(versions: PricingVersion[], scope: Scope, date: string) {
  let best: PricingVersion | undefined;
  for (const v of versions) {
    if (v.scope !== scope || !date || v.effective_from > date) continue;
    if (!best || v.effective_from > best.effective_from ||
        (v.effective_from === best.effective_from && v.id > best.id)) best = v;
  }
  return best;
}

function chooseException(exceptions: PricingException[], row: RecordInput) {
  let rule: PricingException | undefined;
  for (const item of exceptions) {
    if (item.customer === row.customer_name && row.entry_date && row.entry_date >= item.from &&
        (!rule || rule.from < item.from)) rule = item;
  }
  return rule;
}

function checkedMoney(value: unknown) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 99999999 ||
      Math.abs(value - roundNumber(value, 2)) > 1e-8) {
    throw new PricingError("单价和最低收费须为非负数字，最多两位小数");
  }
  return roundNumber(value, 2);
}

function checkedExpression(raw: unknown, label: string) {
  if (typeof raw !== "string" || !raw.trim() || raw.length > 500) throw new PricingError(label + "长度应为 1 到 500 字");
  try {
    validatePricingFormula(raw.trim());
  } catch (error) {
    throw new PricingError(label + "无效，" + (error instanceof Error ? error.message : String(error)));
  }
  return raw.trim();
}

function checkedDate(raw: unknown, label: string): string {
  if (typeof raw !== "string" || !isValidDateText(raw)) throw new PricingError("请填写有效的" + label);
  return raw;
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new PricingError("计价参数格式错误");
  return value as Record<string, unknown>;
}

export function checkedPlan(raw: unknown, scope: Scope, prices: UnitPrice[], versions: PricingVersion[]): PricingPlan {
  const input = object(raw);
  const volume_formula = checkedExpression(input.volume_formula, "方量公式");
  const amount_decimals = input.amount_decimals;
  if (typeof amount_decimals !== "number" || !Number.isInteger(amount_decimals) || amount_decimals < 0 || amount_decimals > 4) {
    throw new PricingError("金额小数位须为 0 至 4 的整数");
  }
  if (input.mode === "formula") {
    const amount_formula = checkedExpression(input.amount_formula, "金额公式");
    const plan: PricingPlan = { mode: "formula", amount_formula, amount_decimals, volume_formula };
    if (usesPrice(amount_formula) || usesPrice(volume_formula)) {
      // 沿用旧版单价须取自已发布的快照，否则使用当前价格表。
      const live = prices.filter(price => price.scope === scope);
      let snapshot = live;
      if (input.prices !== undefined && JSON.stringify(input.prices) !== JSON.stringify(live)) {
        const source = versions.find(v => v.scope === scope && v.plan.mode === "formula" &&
          v.plan.prices && JSON.stringify(v.plan.prices) === JSON.stringify(input.prices));
        if (source?.plan.mode !== "formula" || !source.plan.prices) throw new PricingError("单价快照已变化，请刷新后重新试算");
        snapshot = source.plan.prices;
      }
      plan.prices = snapshot;
    }
    return plan;
  }
  if (input.mode !== "standard") throw new PricingError("请选择计价方式");
  if (usesPrice(volume_formula)) throw new PricingError("方量公式使用了单价，请改用自定义公式模式");
  if (!Array.isArray(input.exceptions) || input.exceptions.length > 200) throw new PricingError("每个版本最多设置 200 条客户例外");
  const seen = new Set<string>();
  const exceptions = input.exceptions.map((item) => {
    const x = object(item);
    const customer = typeof x.customer === "string" ? x.customer.trim() : "";
    if (!customer || customer === "*" || Array.from(customer).length > 128) throw new PricingError("请填写客户例外的具体客户名称");
    const from = checkedDate(x.from, "例外起始日期");
    const key = from + customer;
    if (seen.has(key)) throw new PricingError("同一客户的例外起始日期不能重复");
    seen.add(key);
    const rate = x.rate == null ? null : checkedMoney(x.rate);
    const minimum = x.minimum == null ? null : checkedMoney(x.minimum);
    if (rate === null && minimum === null) throw new PricingError("客户例外须填单价或最低收费");
    return { customer, from, rate, minimum };
  });
  return {
    mode: "standard", volume_formula, amount_decimals,
    rate: checkedMoney(input.rate), minimum: checkedMoney(input.minimum), exceptions,
  };
}

const frozenIndexes = new WeakMap<UnitPrice[], PriceIndex>();
function indexFor(plan: PricingPlan, live: PriceIndex) {
  if (plan.mode !== "formula" || !plan.prices) return live;
  let index = frozenIndexes.get(plan.prices);
  if (!index) {
    index = buildPriceIndex(plan.prices);
    frozenIndexes.set(plan.prices, index);
  }
  return index;
}

function formulaInputs(row: RecordInput, prices: PriceIndex) {
  const values = toFormulaValues(row.scope, row);
  const matches = new Map<string, number>();
  let missing = false;
  const lookup = (customer: string, model: string) => {
    const match = prices.resolve(row.scope, customer, model);
    if (match.missing) missing = true;
    else matches.set(match.source ?? customer + "/" + model, match.price);
    return match;
  };
  // 变量与显式单价(客户, 车型)都按实际访问记录命中情况。
  Object.defineProperty(values, "单价", { enumerable: true, get: () => lookup(row.customer_name, row.truck_model).price });
  return { values, lookup, matches, get missing() { return missing; } };
}

export function deriveVolume(row: RecordInput, plan: PricingPlan, index: PriceIndex) {
  const inputs = formulaInputs({ ...row, volume: 0 }, indexFor(plan, index));
  const result = evaluateFormula(plan.volume_formula, inputs.values, inputs.lookup);
  if (!result.ok) throw new PricingError(result.error || "方量公式无法计算");
  if (inputs.missing) throw new PricingError("方量公式未匹配到单价");
  const volume = roundNumber(Number(result.value), 3);
  if (volume <= 0) throw new PricingError("方量必须大于 0（也可以在备注里写算式，如 12*2+11）");
  return volume;
}

export function priceRecord(record: LedgerRecord, plan: PricingPlan, live: PriceIndex, start?: string): DecoratedRecord {
  const { scope, volume } = record;
  const prices = indexFor(plan, live);
  const lookup = prices.resolve(scope, record.customer_name, record.truck_model);
  let unit = lookup.price, missing = false, calculated = 0, error = "";
  const notes = [start ? `自 ${start} 生效` : "原始规则"];
  if (plan.mode === "standard") {
    const special = chooseException(plan.exceptions, record);
    const minimum = special?.minimum ?? plan.minimum;
    unit = special?.rate ?? plan.rate;
    const subtotal = unit * volume;
    calculated = roundNumber(Math.max(minimum, subtotal), plan.amount_decimals);
    if (special) notes.push(`${special.customer}专属价（${special.from} 起）`);
    notes.push(`${volume} 方 × ${unit} 元/方 = ${roundNumber(subtotal, 5)} 元`);
    if (minimum) notes.push(`最低收费 ${minimum} 元，${subtotal < minimum ? "按保底" : "按方量"}计费`);
  } else {
    const inputs = formulaInputs(record, prices);
    const result = computeAmount(plan.amount_formula, inputs.values, inputs.lookup, plan.amount_decimals);
    calculated = result.amount;
    error = result.error;
    missing = inputs.missing;
    notes.push(`方量 ${volume} 方，公式 ${plan.amount_formula}`);
    if (inputs.matches.size === 1) unit = [...inputs.matches.values()][0];
    for (const [source, rate] of inputs.matches) {
      notes.push(`${plan.prices ? "版本单价" : "单价表"} ${source}，${rate} 元/方`);
    }
    if (missing) notes.push("未匹配到单价");
  }
  if (!Number.isFinite(calculated)) { error = "金额超出有效范围"; calculated = 0; }
  const manual = record.amount_override != null;
  const amount = manual ? roundNumber(Number(record.amount_override), 2) : calculated;
  notes.push(error ? `试算失败，${error}` : `试算 ${calculated} 元（保留 ${plan.amount_decimals} 位）`);
  if (manual) notes.push(`以手填金额 ${amount} 元为准`);
  return {
    ...record, scope_label: SCOPES[scope].label, amount, amount_formula_value: calculated,
    amount_source: manual ? "manual" : "formula", unit_price: unit, price_missing: !manual && missing,
    amount_error: manual ? "" : error, amount_detail: notes.join("。"),
  };
}

export interface PricingContext {
  base: Record<Scope, PricingPlan>;
  versions: PricingVersion[];
  prices: UnitPrice[];
  priceIndex: PriceIndex;
}

export function priceWithContext(row: LedgerRecord, context: PricingContext) {
  const version = versionOn(context.versions, row.scope, row.entry_date);
  return priceRecord(row, version?.plan ?? context.base[row.scope], context.priceIndex, version?.effective_from);
}

export function quote(raw: unknown, scope: Scope, context: PricingContext, draft?: Candidate) {
  const input = object(raw);
  const date = checkedDate(input.entry_date, "出车日期");
  const version = draft || versionOn(context.versions, scope, date);
  const plan = version?.plan ?? context.base[scope];
  const row: LedgerRecord = {
    scope, id: 0, entry_date: date,
    customer_name: String(input.customer_name ?? "").trim(),
    truck_model: String(input.truck_model ?? "").trim(),
    remark: String(input.remark ?? "").trim(),
    amount_override: null, volume: 0,
  };
  if (input.amount_override != null && input.amount_override !== "") {
    const manual = Number(input.amount_override);
    if (!Number.isFinite(manual) || manual < 0) throw new PricingError("手填金额无效");
    row.amount_override = roundNumber(manual, 2);
  }
  if (input.volume == null || input.volume === "") row.volume = deriveVolume(row, plan, context.priceIndex);
  else {
    row.volume = roundNumber(Number(input.volume), 3);
    if (row.volume < 0 || !Number.isFinite(Number(input.volume))) throw new PricingError("试算方量无效");
  }
  const errors = recordLimitErrors(row);
  if (errors.length) throw new PricingError(errors.join("；"));
  return priceRecord(row, plan, context.priceIndex, version?.effective_from);
}

export function previewChange(
  scope: Scope, input: Record<string, unknown>, context: PricingContext, records: LedgerRecord[],
) {
  const effective_from = checkedDate(input.effective_from, "调价生效日");
  const plan = checkedPlan(input.plan, scope, context.prices, context.versions);
  const draft: Candidate = { scope, effective_from, plan };
  const history = context.versions.filter(v => v.scope === scope);
  const expectedId = history.at(-1)?.id ?? 0;
  const end_before = history.map(v => v.effective_from).filter(d => d > effective_from).sort()[0] ?? null;
  const applies = (date: string) => date >= effective_from && (!end_before || date < end_before);
  const preview: PricingPreview = {
    token: "", end_before, affected: 0, changed: 0, manual: 0, zero_volume: 0,
    before: 0, after: 0, delta: 0, examples: [],
  };
  const revision = createHash("sha256").update(JSON.stringify([draft, expectedId, context.base[scope]]));
  for (const row of records) {
    if (row.scope !== scope || !row.entry_date || !applies(row.entry_date)) continue;
    const old = priceWithContext(row, context);
    const next = priceRecord(row, plan, context.priceIndex, effective_from);
    if (next.amount_error || next.price_missing || next.amount < 0) {
      throw new PricingError(`记录 #${row.id} 无法按新规则计价，${next.amount_error || (next.price_missing ? "缺少单价" : "金额为负")}`);
    }
    ++preview.affected;
    if (old.amount_source === "manual") ++preview.manual;
    if (!row.volume) ++preview.zero_volume;
    preview.before += old.amount;
    preview.after += next.amount;
    revision.update(JSON.stringify([row.id, row.entry_date, row.customer_name, row.truck_model, row.volume,
      old.amount_source, old.amount, next.amount]));
    if (old.amount === next.amount) continue;
    ++preview.changed;
    if (preview.examples.length < 8) {
      preview.examples.push({ id: row.id, date: row.entry_date, customer: row.customer_name,
        volume: row.volume, before: old.amount, after: next.amount });
    }
  }
  preview.before = roundNumber(preview.before, 4);
  preview.after = roundNumber(preview.after, 4);
  preview.delta = roundNumber(preview.after - preview.before, 4);

  if (input.sample != null) {
    try {
      const sample = object(input.sample);
      const date = checkedDate(sample.entry_date, "示例日期");
      const inRange = applies(date);
      const next = quote(sample, scope, context, inRange ? draft : undefined);
      let old: DecoratedRecord | undefined;
      try {
        const previous = quote(sample, scope, context);
        if (!previous.amount_error && !previous.price_missing) old = previous;
      } catch { /* 原规则可能无法根据样例备注推算方量。 */ }
      preview.sample = {
        before: old?.amount ?? null, before_volume: old?.volume, after: next.amount, volume: next.volume,
        detail: (inRange ? "" : "示例日期不在本次调价范围，仍按原规则。") + next.amount_detail,
        error: next.amount_error || (next.price_missing ? "未匹配到单价" : next.amount < 0 ? "金额为负" : ""),
      };
    } catch (error) {
      preview.sample = { before: 0, after: 0, volume: 0, detail: "", error: (error as Error).message };
    }
  }
  if (plan.mode === "formula" && !preview.changed) {
    const probe = priceRecord({
      scope, entry_date: effective_from, id: 0, customer_name: "试算", truck_model: "一号",
      volume: 8, remark: "8", amount_override: null,
    }, plan, context.priceIndex);
    if (probe.amount < 0 || (probe.amount_error && !probe.price_missing)) {
      throw new PricingError("新规则试算失败，" + (probe.amount_error || "金额为负"));
    }
    if (probe.price_missing && !preview.affected && !input.sample) throw new PricingError("请提供可匹配单价的试算样例");
  }
  if (!preview.sample?.error) preview.token = revision.digest("hex");
  return { draft, expectedId, preview };
}
