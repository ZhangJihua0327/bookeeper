import type {
  DictInput, DictItem, DictPatch, FormulaInput, Formulas, LedgerRecord, PriceInput, PricingVersion,
  RecordFilters, RecordInput, UnitPrice,
} from "../shared/types.js";

export interface BatchRecordItem {
  /** 有 id 就是改，没有就是新增 */
  id: number | null;
  data: RecordInput;
}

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
  updateRecord(id: number, input: RecordInput): Promise<LedgerRecord | null>;
  deleteRecord(id: number): Promise<boolean>;
}
