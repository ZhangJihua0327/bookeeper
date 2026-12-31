import type {
  DictInput, DictItem, DictPatch, FormulaInput, Formulas, LedgerRecord, PriceInput, PricingVersion,
  RecordFilters, RecordInput, UnitPrice,
} from "../shared/types.js";

export interface BatchRecordItem {
  /** 有 id 就是改，没有就是新增 */
  id: number | null;
  data: RecordInput;
  /** 编辑开始时看到的账面值。仅比较原始字段，避免把调价当成他人改账。 */
  expectedRecord?: unknown;
}

export class ChangedRecordError extends Error {
  constructor(readonly index: number, id: number) {
    super(`记录 #${id} 已被修改。请先记下你的改动，取消编辑并重新打开最新记录。`);
  }
}

export function checkOriginal(record: LedgerRecord, expected: unknown, index: number) {
  if (expected === undefined) return;
  const fields: (keyof RecordInput)[] = [
    "entry_date", "scope", "customer_name", "truck_model", "volume", "remark", "amount_override",
  ];
  if (!expected || typeof expected !== "object" ||
    fields.some(key => record[key] !== (expected as Partial<RecordInput>)[key])) {
    throw new ChangedRecordError(index, record.id);
  }
}

export interface BatchKey {
  accountId: number;
  requestId: string;
  rowsHash: string;
}

export class BatchConflictError extends Error {}
export class MissingBatchRecordError extends Error {}

export interface LedgerStore {
  ping(): Promise<boolean>;
  migrate(schemaSql: string): Promise<unknown>;
  seedDicts(items: DictInput[]): Promise<void>;
  listDicts(): Promise<DictItem[]>;
  addDict(input: DictInput): Promise<Omit<DictItem, "active" | "id"> & { id: number | null }>;
  updateDict(id: number, patch: DictPatch): Promise<DictItem | null>;
  deleteDict(id: number): Promise<boolean>;
  listPrices(): Promise<UnitPrice[]>;
  savePrice(input: PriceInput): Promise<Pick<UnitPrice, "id"> | null>;
  deletePrice(id: number): Promise<boolean>;
  listPricingVersions(): Promise<PricingVersion[]>;
  /** 比对同类型最新发布的 id（首版为 0）。有其他人先发布则返回 null。 */
  appendPricingVersion(input: Omit<PricingVersion, "id">, expectedId: number): Promise<PricingVersion | null>;
  getFormulas(): Promise<Partial<Formulas>>;
  saveFormula(input: FormulaInput): Promise<unknown>;
  listRecords(filter?: RecordFilters): Promise<LedgerRecord[]>;
  getRecord(id: number): Promise<LedgerRecord | null>;
  createRecord(input: RecordInput): Promise<LedgerRecord | null>;
  /** 一批记录要么全部写进去，要么一条都不写。返回写入后的 id。 */
  saveRecords(items: BatchRecordItem[]): Promise<number[]>;
  /** 重试先查已提交的结果。并发穿过这一步时，写入事务会再次仲裁。 */
  getBatchReceipt(key: BatchKey): Promise<number[] | null>;
  saveRecordsOnce(items: BatchRecordItem[], key: BatchKey): Promise<{ ids: number[]; replayed: boolean }>;
  updateRecord(id: number, input: RecordInput, expectedRecord?: unknown): Promise<LedgerRecord | null>;
  deleteRecord(id: number, expectedRecord?: unknown): Promise<boolean>;
}
