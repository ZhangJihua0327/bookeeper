export type Scope = "pump" | "mixer";
export type DictKind = "customer" | "truck_model";

export interface RecordInput {
  scope: Scope;
  entry_date: string;
  truck_model: string;
  customer_name: string;
  volume: number;
  remark: string;
  amount_override: number | null;
}

export interface LedgerRecord extends RecordInput {
  id: number;
}

export interface RecordFilters {
  scope?: Scope | "all";
  from?: string;
  to?: string;
  customer?: string;
  model?: string;
  q?: string;
  /** 仅看板和 CSV 在未指定条数时传 null，读取筛选范围内的全部记录。 */
  limit?: number | null;
}

export interface DecoratedRecord extends LedgerRecord {
  scope_label: string;
  amount: number;
  amount_formula_value: number;
  amount_source: "formula" | "manual";
  unit_price: number;
  price_missing: boolean;
  amount_error: string;
  amount_detail?: string;
}

export type RecordField = Exclude<keyof RecordInput, "scope" | "amount_override">;

export interface ScopeDefinition {
  key: Scope;
  label: string;
  tableName: string;
  fields: ScopeField[];
}

export type ScopeField = {
  label: string;
  required: boolean;
  placeholder?: string;
  hint?: string;
} & (
  | { key: "entry_date"; type: "date" }
  | { key: "truck_model" | "customer_name"; type: "dict"; dict: DictKind }
  | { key: "volume"; type: "number" }
  | { key: "remark"; type: "text" }
);

export interface DictInput {
  kind: DictKind;
  scope?: string;
  label: string;
  sort_order?: number;
}

export interface DictOption {
  id: number;
  scope: string;
  label: string;
  sort_order: number;
}

export interface DictItem extends DictOption {
  kind: DictKind;
  active: number | boolean;
}

export type DictPatch = Partial<Pick<DictItem, "label" | "sort_order" | "active">>;

export interface UnitPrice {
  id: number;
  scope: Scope;
  customer_name: string;
  truck_model: string;
  price: number;
  note: string;
}

type PriceFields = Partial<Omit<UnitPrice, "id" | "scope">>;
export type PriceInput = PriceFields & ({ id?: undefined; scope: Scope } | { id: number; scope?: Scope });

export interface PriceMatch {
  price: number;
  missing: boolean;
  source?: string;
}

export type PriceLookup = (customer: string, model: string) => PriceMatch;

export interface FormulaSettings {
  volume_formula: string;
  amount_formula: string;
  amount_decimals: number;
}

export interface PricingException {
  customer: string;
  from: string;
  rate: number | null;
  minimum: number | null;
}

export type PricingPlan = {
  mode: "standard";
  rate: number;
  minimum: number;
  exceptions: PricingException[];
  amount_decimals: number;
  volume_formula: string;
} | ({ mode: "formula"; prices?: UnitPrice[] } & FormulaSettings);

export interface PricingVersion {
  id: number;
  scope: Scope;
  effective_from: string;
  plan: PricingPlan;
}

export interface PricingPreview {
  token: string;
  end_before: string | null;
  affected: number;
  changed: number;
  manual: number;
  zero_volume: number;
  before: number;
  after: number;
  delta: number;
  examples: { id: number; date: string; customer: string; volume: number; before: number; after: number }[];
  sample?: { before: number | null; before_volume?: number; after: number; detail: string; volume: number; error: string };
}

export type FormulaInput = Omit<FormulaSettings, "amount_decimals"> & { scope: Scope; amount_decimals?: number };
export type Formulas = Record<Scope, FormulaSettings>;
export type FormulaValue = number | string | boolean | null | undefined;
export type FormulaValues = Record<string, FormulaValue>;

export interface OcrEntry {
  table: Scope;
  customer: string;
  truck_model: string;
  volume: number;
  note: string;
  raw: string;
  confidence: number | null;
  uncertain: string[];
}

export interface OcrResult {
  date: string;
  entries: OcrEntry[];
}

export type Role = "admin" | "editor" | "viewer";

export interface AccountInfo {
  id: number;
  username: string;
  display_name: string;
  role: Role;
  disabled: boolean;
  must_change: boolean;
  revision: number;
}

export interface SessionData {
  authenticated: boolean;
  passwordRequired: boolean;
  user: AccountInfo | null;
  expires_at: number | null;
}

export interface LunarYear {
  year: number;
  start: string;
  ganzhi: string;
  zodiac: string;
  label: string;
}

export interface MetaData {
  pricing: { base: Record<Scope, PricingPlan>; versions: PricingVersion[] };
  scopes: ScopeDefinition[];
  dictKinds: Record<DictKind, { label: string; scopes: Scope[] }>;
  dicts: Record<DictKind, DictOption[]>;
  formulas: Formulas;
  formulaDefaults: Formulas;
  usesPrice: boolean;
  prices: UnitPrice[];
  priceConfigured: boolean;
  variables: string[];
  functions: { name: string; syntax: string; description: string }[];
  today: string;
  lunar: LunarYear | null;
  ocr: { enabled: boolean; model: string };
}

export interface EvaluationData {
  ok: boolean;
  value: FormulaValue;
  error: string;
  missingPrices: string[];
  values: FormulaValues;
  unitPrice: number;
  priceMissing: boolean;
}

export interface RecordsData {
  rows: DecoratedRecord[];
  total: number;
}

interface Totals {
  count: number;
  volume: number;
  amount: number;
}

export interface GroupTotals extends Totals {
  key: string;
}

export type GroupBy = "customer" | "model" | "date" | "scope";

export interface DashboardData {
  kpi: Totals & { customers: number; avgPrice: number; missingPrices: number; amountErrors: number };
  scopes: Record<Scope, Totals & { avgPrice: number }>;
  groups: Record<GroupBy, GroupTotals[]>;
  rows: DecoratedRecord[];
  priceConfigured: boolean;
}
