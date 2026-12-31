/**
 * 内存版 store，接口与 MysqlStore 一致，仅用于测试。
 */

import { buildPriceIndex } from "./prices.js";

import type {
  DictInput, DictItem, DictPatch, FormulaInput, Formulas, LedgerRecord, PriceInput, PricingVersion,
  RecordFilters, RecordInput, Scope, UnitPrice,
} from "../shared/types.js";
import { BatchConflictError, checkOriginal, MissingBatchRecordError, type BatchKey, type LedgerStore, type BatchRecordItem } from "./ledger-store.js";

export class MemoryStore implements LedgerStore {
  private dicts: DictItem[] = [];
  private prices: UnitPrice[] = [];
  private pricingVersions: PricingVersion[] = [];
  private formulas: Partial<Formulas> = {};
  private records: LedgerRecord[] = [];
  private receipts = new Map<string, { hash: string; ids: number[] }>();
  private dictId = 1;
  private priceId = 1;
  private recordId = 1;

  async ping() {
    return true;
  }

  async migrate() {
    return true;
  }

  async seedDicts(items: DictInput[]) {
    for (const item of items) {
      const exists = this.dicts.some(
        (entry) => entry.kind === item.kind && entry.scope === (item.scope || "both") && entry.label === item.label,
      );
      if (!exists) {
        this.dicts.push({
          id: this.dictId++,
          kind: item.kind,
          scope: item.scope || "both",
          label: item.label,
          sort_order: item.sort_order || 0,
          active: 1,
        });
      }
    }
  }

  async listDicts() {
    return this.dicts.filter((item) => item.active === 1);
  }

  async addDict({ kind, scope = "both", label, sort_order = 0 }: DictInput) {
    const existing = this.dicts.find(
      (item) => item.kind === kind && item.scope === scope && item.label === label,
    );
    if (existing) {
      existing.active = 1;
      return { ...existing };
    }
    const item = { id: this.dictId++, kind, scope, label, sort_order, active: 1 };
    this.dicts.push(item);
    return { ...item };
  }

  async updateDict(id: number, patch: DictPatch) {
    const item = this.dicts.find((entry) => entry.id === id);
    if (!item) return null;
    Object.assign(item, patch);
    return { ...item };
  }

  async deleteDict(id: number) {
    const index = this.dicts.findIndex((entry) => entry.id === id);
    if (index < 0) return false;
    this.dicts.splice(index, 1);
    return true;
  }

  async listPrices() {
    return this.prices.map((item) => ({ ...item }));
  }

  async savePrice({ id, scope, customer_name = "*", truck_model = "*", price = 0, note = "" }: PriceInput) {
    const numeric = Number(price) || 0;
    if (id !== undefined) {
      const item = this.prices.find((entry) => entry.id === id);
      if (!item) return null;
      Object.assign(item, { customer_name, truck_model, price: numeric, note });
      return { ...item };
    }
    const existing = this.prices.find(
      (entry) =>
        entry.scope === scope && entry.customer_name === customer_name && entry.truck_model === truck_model,
    );
    if (existing) {
      existing.price = numeric;
      existing.note = note;
      return { ...existing };
    }
    const item = { id: this.priceId++, scope, customer_name, truck_model, price: numeric, note };
    this.prices.push(item);
    return { ...item };
  }

  async deletePrice(id: number) {
    const index = this.prices.findIndex((entry) => entry.id === id);
    if (index < 0) return false;
    this.prices.splice(index, 1);
    return true;
  }

  async listPricingVersions(): Promise<PricingVersion[]> {
    return structuredClone(this.pricingVersions);
  }

  async appendPricingVersion({ scope, effective_from, plan }: Omit<PricingVersion, "id">, expectedId: number) {
    // 检查和追加之间不让出执行权，避免两个请求都通过同一次版本检查。
    let latest = 0;
    for (const version of this.pricingVersions) {
      if (version.scope === scope) latest = version.id;
    }
    if (latest !== expectedId) return null;
    const version = { id: this.pricingVersions.length + 1, scope, effective_from, plan: structuredClone(plan) };
    this.pricingVersions.push(version);
    return structuredClone(version);
  }

  async getFormulas(): Promise<Partial<Formulas>> {
    return JSON.parse(JSON.stringify(this.formulas));
  }

  async saveFormula({ scope, volume_formula, amount_formula, amount_decimals = 2 }: FormulaInput) {
    this.formulas[scope] = { volume_formula, amount_formula, amount_decimals: Number(amount_decimals) };
    return { scope, ...this.formulas[scope] };
  }

  async listRecords(filter: RecordFilters = {}) {
    let rows = [...this.records];
    if (filter.scope && filter.scope !== "all") rows = rows.filter((row) => row.scope === filter.scope);
    const { from, to } = filter;
    if (from) rows = rows.filter((row) => row.entry_date >= from);
    if (to) rows = rows.filter((row) => row.entry_date <= to);
    if (filter.customer) rows = rows.filter((row) => row.customer_name === filter.customer);
    if (filter.model) rows = rows.filter((row) => row.truck_model === filter.model);
    if (filter.q) {
      const q = filter.q;
      rows = rows.filter((row) =>
        [row.customer_name, row.truck_model, row.remark].some((value) => String(value).includes(q)),
      );
    }
    rows.sort((a, b) => (a.entry_date < b.entry_date ? 1 : a.entry_date > b.entry_date ? -1 : b.id - a.id));
    // 和 MysqlStore 一样支持 limit，避免本地预览一次返回全表
    if (Number(filter.limit) > 0) rows = rows.slice(0, Number(filter.limit));
    return rows.map((row) => ({ ...row }));
  }

  async getRecord(id: number) {
    const row = this.records.find((entry) => entry.id === Number(id));
    return row ? { ...row } : null;
  }

  async createRecord(input: RecordInput) {
    const row = {
      id: this.recordId++,
      scope: input.scope,
      entry_date: input.entry_date || "",
      truck_model: input.truck_model || "",
      customer_name: input.customer_name,
      volume: Number(input.volume),
      remark: input.remark || "",
      amount_override: input.amount_override ?? null,
    };
    this.records.push(row);
    return { ...row };
  }

  private readReceipt(key: BatchKey) {
    const receipt = this.receipts.get(key.accountId + ":" + key.requestId);
    if (!receipt) return null;
    if (receipt.hash !== key.rowsHash) throw new BatchConflictError();
    return [...receipt.ids];
  }

  async getBatchReceipt(key: BatchKey) {
    return this.readReceipt(key);
  }

  async saveRecords(items: BatchRecordItem[]) {
    return (await this.saveRecordsOnce(items)).ids;
  }

  /** 查回执、校验和写入之间不让出执行权，和 MySQL 的同一事务保持一致。 */
  async saveRecordsOnce(items: BatchRecordItem[], key?: BatchKey) {
    const previous = key && this.readReceipt(key);
    if (previous) return { ids: previous, replayed: true };
    const ids: number[] = [];
    let nextId = this.recordId;
    for (const [index, item] of items.entries()) {
      if (item.id != null) {
        const current = this.records.find(row => row.id === item.id);
        if (!current) throw new MissingBatchRecordError(`第 ${index + 1} 行：记录 #${item.id} 已经不存在了`);
        checkOriginal(current, item.expectedRecord, index);
      }
      ids.push(item.id ? Number(item.id) : nextId++);
    }

    for (const [index, item] of items.entries()) {
      const input = item.data;
      const patch = {
        scope: input.scope,
        entry_date: input.entry_date || "",
        truck_model: input.truck_model || "",
        customer_name: input.customer_name,
        volume: Number(input.volume),
        remark: input.remark || "",
        amount_override: input.amount_override ?? null,
      };
      const existing = item.id ? this.records.find((row) => row.id === Number(item.id)) : null;
      if (existing) Object.assign(existing, patch);
      else this.records.push({ id: ids[index], ...patch });
    }
    this.recordId = nextId;
    if (key) this.receipts.set(key.accountId + ":" + key.requestId, { hash: key.rowsHash, ids: [...ids] });
    return { ids, replayed: false };
  }

  async updateRecord(id: number, input: RecordInput, expectedRecord?: unknown) {
    const row = this.records.find((entry) => entry.id === Number(id));
    if (!row) return null;
    checkOriginal(row, expectedRecord, 0);
    Object.assign(row, {
      scope: input.scope,
      entry_date: input.entry_date || "",
      truck_model: input.truck_model || "",
      customer_name: input.customer_name,
      volume: Number(input.volume),
      remark: input.remark || "",
      amount_override: input.amount_override ?? null,
    });
    return { ...row };
  }

  async deleteRecord(id: number, expectedRecord?: unknown) {
    const index = this.records.findIndex((entry) => entry.id === Number(id));
    if (index < 0) return false;
    checkOriginal(this.records[index], expectedRecord, 0);
    this.records.splice(index, 1);
    return true;
  }

  async resolvePrice(scope: Scope, customerName: string, truckModel: string) {
    const index = buildPriceIndex(this.prices);
    return index.resolve(scope, customerName, truckModel);
  }
}
