/* Bookeeper 前端：原生 DOM，无第三方运行时依赖。 */

import type {
  DashboardData, DecoratedRecord, DictKind, DictOption, EvaluationData, GroupBy, GroupTotals, MetaData,
  OcrResult, RecordFilters, RecordsData, Scope, ScopeDefinition, SessionData,
} from "../shared/types.js";

const TABS = ["board", "entry", "config"] as const;
type Tab = (typeof TABS)[number];
const BOARD_GROUPS: [GroupBy, string][] = [
  ["customer", "按客户"],
  ["model", "按车型"],
  ["date", "按日期"],
  ["scope", "按表"],
];

type ChartMetric = "volume" | "amount";
type Filters = Required<Omit<RecordFilters, "limit">> & { quick: string };
type PreviewSample = { customer: string; model: string; date: string };

interface EntryRow {
  uid: string;
  id: number | null;
  scope: Scope;
  customer_name: string;
  truck_model: string;
  volume: string;
  remark: string;
  amount_override: string;
  auto: number | null;
  autoError: string;
  autoVolume: number | null;
  confidence: number | null;
  uncertain: string[];
  raw: string;
  fromOcr: boolean;
  /** 保存前检查出来的问题；有值就标红，且整批都不会入库 */
  error: string;
}

interface AppState {
  meta: MetaData | null;
  tab: Tab;
  filters: Filters;
  dashboard: DashboardData | null;
  boardInitialized: boolean;
  page: number;
  groupBy: GroupBy;
  chartMetric: ChartMetric;
  recent: DecoratedRecord[];
  entry: {
    date: string;
    scope: Scope;
    editingId: number | null;
    rows: EntryRow[];
    photo: { dataUrl: string; status: string; busy: boolean };
  };
  preview: Partial<Record<Scope, PreviewSample>>;
}

const state: AppState = {
  meta: null,
  tab: "board",
  filters: { scope: "all", from: "", to: "", customer: "", model: "", q: "", quick: "month" },
  dashboard: null,
  boardInitialized: false,
  page: 1,
  groupBy: "customer",
  chartMetric: "volume",
  recent: [],
  entry: {
    date: "",
    scope: "pump",
    editingId: null,
    rows: [],
    photo: { dataUrl: "", status: "", busy: false },
  },
  preview: {},
};

const $ = <T extends HTMLElement = HTMLElement>(selector: string, root: ParentNode = document) =>
  root.querySelector<T>(selector);
const $$ = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)];

function requiredElement<T extends HTMLElement = HTMLElement>(selector: string, root: ParentNode = document): T {
  const element = $<T>(selector, root);
  if (!element) throw new Error(`页面缺少元素：${selector}`);
  return element;
}

function closest<T extends HTMLElement = HTMLElement>(target: EventTarget | null, selector: string) {
  return target instanceof Element ? target.closest<T>(selector) : null;
}

function isScope(value: string | undefined): value is Scope {
  return value === "pump" || value === "mixer";
}

function isDictKind(value: string | undefined): value is DictKind {
  return value === "customer" || value === "truck_model";
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error ?? "");
}

function esc(value: unknown) {
  const entities: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  return String(value ?? "").replace(/[&<>"']/g, (ch) => entities[ch]);
}

function fmt(value: unknown, digits = 2) {
  const number = Number(value);
  if (!Number.isFinite(number)) return "0";
  return number.toLocaleString("zh-CN", { minimumFractionDigits: 0, maximumFractionDigits: digits });
}

function ymd(date: Date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function shiftDate(dateString: string, days: number) {
  const date = new Date(`${dateString}T12:00:00`);
  date.setDate(date.getDate() + days);
  return ymd(date);
}

/** 接口报错时把 data 一起带出来，批量保存要靠它知道是哪几行没过 */
class ApiError extends Error {
  readonly status: number;
  readonly data: unknown;

  constructor(message: string, status: number, data: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.data = data;
  }
}

async function api<T = unknown>(path: string, { method = "GET", body }: { method?: string; body?: unknown } = {}) {
  const headers = new Headers();
  const init: RequestInit = { method, credentials: "same-origin", headers, cache: "no-store" };
  if (body !== undefined) {
    headers.set("Content-Type", "application/json");
    init.body = JSON.stringify(body);
  }

  const response = await fetch(path, init);
  let payload: { data?: T; ok?: boolean; error?: string } = {};
  try {
    payload = await response.json();
  } catch {
    payload = {};
  }

  if (response.status === 401) {
    showLogin();
    throw new ApiError(payload.error || "请先登录", 401, payload.data);
  }
  if (!response.ok || payload.ok !== true) {
    throw new ApiError(payload.error || `请求失败（${response.status}）`, response.status, payload.data);
  }
  return payload.data as T;
}

let toastTimer: number | undefined;
function toast(message: string, isError = false) {
  const node = requiredElement("#toast");
  node.textContent = message;
  node.classList.toggle("is-error", Boolean(isError));
  node.classList.add("is-visible");
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => node.classList.remove("is-visible"), 2600);
}

function scopeDef(key: Scope) {
  return state.meta?.scopes.find((scope) => scope.key === key) || state.meta?.scopes[0] || { key, label: key, fields: [] };
}

/* ---------------------------------------------------------------- 登录 */

function showLogin() {
  requiredElement("#app").classList.add("hidden");
  requiredElement("#login").classList.remove("hidden");
  $("#login-password")?.focus();
}

function showApp() {
  requiredElement("#login").classList.add("hidden");
  requiredElement("#app").classList.remove("hidden");
}

requiredElement("#login-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const password = requiredElement<HTMLInputElement>("#login-password").value;
  try {
    await api("/api/login", { method: "POST", body: { password } });
    requiredElement("#login-error").textContent = "";
    requiredElement<HTMLInputElement>("#login-password").value = "";
    await afterLogin();
  } catch (error) {
    requiredElement("#login-error").textContent = errorMessage(error);
  }
});

requiredElement("#logout-btn").addEventListener("click", async () => {
  if (savingRows) return toast("正在保存，请稍候");
  if (hasEntryDraft() && !window.confirm("退出会清除未保存的草稿，确定退出？")) return;
  try {
    await api("/api/logout", { method: "POST", body: {} });
  } catch (error) {
    return toast(errorMessage(error), true);
  }
  resetEntrySession();
  ++boardRequest;
  state.dashboard = null;
  state.boardInitialized = false;
  state.filters = { scope: "all", from: "", to: "", customer: "", model: "", q: "", quick: "month" };
  state.preview = {};
  selectedDay = "";
  editOrigin = null;
  restoreScroll = null;
  for (const tab of TABS) requiredElement("#view-" + tab).replaceChildren();
  state.meta = null;
  showLogin();
});

window.addEventListener("beforeunload", (event) => {
  if (state.meta && (savingRows || hasEntryDraft())) {
    event.preventDefault();
    event.returnValue = true;
  }
});

async function boot() {
  let session: SessionData | null = null;
  try {
    session = await api<SessionData>("/api/session");
  } catch {
    session = null;
  }

  if (!session || (session.passwordRequired && !session.authenticated)) {
    showLogin();
    return;
  }
  await afterLogin();
}

async function afterLogin() {
  state.meta = await api<MetaData>("/api/meta");
  if (!state.entry.date) state.entry.date = state.meta.today;
  showApp();
  requiredElement("#today-label").textContent = state.meta.today;
  switchTab(tabFromHash());
}

/* ---------------------------------------------------------------- 标签页 */

function tabFromHash() {
  const key = location.hash.replace(/^#/, "");
  return TABS.find((tab) => tab === key) ?? "board";
}

window.addEventListener("hashchange", () => {
  const tab = tabFromHash();
  if (tab !== state.tab) switchTab(tab, { syncHash: false });
});

requiredElement("#tabs").addEventListener("click", (event) => {
  const tab = closest(event.target, ".tab")?.dataset.tab;
  if (tab) switchTab(tab);
});

function switchTab(key: string, { syncHash = true } = {}) {
  const tab = TABS.find((item) => item === key) ?? "board";
  if (savingRows && state.tab === "entry") {
    if (!syncHash) history.replaceState(null, "", "#entry");
    return toast("正在保存，请稍候");
  }
  if (state.tab !== tab) {
    closeSuggest();
    window.scrollTo(0, 0);
  }
  state.tab = tab;

  $$(".tab").forEach((node) => {
    node.classList.toggle("is-active", node.dataset.tab === tab);
    if (node.dataset.tab === tab) node.setAttribute("aria-current", "page");
    else node.removeAttribute("aria-current");
  });
  for (const key of TABS) $(`#view-${key}`)?.classList.toggle("hidden", key !== tab);

  if (syncHash && location.hash !== `#${tab}`) history.pushState(null, "", `#${tab}`);
  if (tab !== "board") document.body.classList.remove("health-bad", "health-warn");

  if (tab === "board") renderBoard();
  if (tab === "entry") renderEntry();
  if (tab === "config") renderConfig();
}

/* ---------------------------------------------------------------- 录入页 */

let rowSeq = 0;
let savingRows = false;
let suspendedDraft: AppState["entry"] | null = null;
let entryScroll = 0;
let recentRequest = 0;
const photoDrafts = new WeakMap<AppState["entry"]["photo"], OcrResult>();
const photoDates = new WeakMap<AppState["entry"]["photo"], string>();

function hasEntryDraft() {
  return [state.entry, suspendedDraft].some((entry) => entry && (
    entry.photo.busy || entry.photo.dataUrl || entry.rows.some((row) => !rowIsEmpty(row))
  ));
}

function resetEntrySession() {
  window.clearTimeout(amountTimer);
  ++amountToken;
  ++recentRequest;
  suspendedDraft = null;
  savingRows = false;
  closeSuggest();
  state.recent = [];
  state.entry = {
    date: "", scope: "pump", editingId: null, rows: [],
    photo: { dataUrl: "", status: "", busy: false },
  };
  viewEntry.inert = false;
  viewEntry.replaceChildren();
}

function makeRow(patch: Partial<EntryRow> = {}): EntryRow {
  return {
    uid: `r${++rowSeq}`,
    id: null,
    scope: state.entry.scope,
    customer_name: "",
    truck_model: "",
    volume: "",
    remark: "",
    amount_override: "",
    auto: null,
    autoError: "",
    autoVolume: null,
    confidence: null,
    uncertain: [],
    raw: "",
    fromOcr: false,
    error: "",
    ...patch,
  };
}

function rowIsEmpty(row: EntryRow) {
  return !row.id && !row.customer_name.trim() && !row.truck_model.trim() && !String(row.volume).trim()
    && !row.remark.trim() && !String(row.amount_override).trim() && !row.fromOcr;
}

function renderEntry(restoreScroll?: number) {
  const meta = state.meta;
  if (!meta) return;
  if (!state.entry.rows.length) state.entry.rows = [makeRow()];

  const editing = state.entry.editingId;
  const scope = scopeDef(state.entry.scope);

  requiredElement("#view-entry").innerHTML = `
    <div class="stack">
      <div class="card">
        <div class="card-head">
          <div>
            <h2 class="card-title">${editing ? `编辑记录 #${editing}` : "录入"}</h2>
            <p class="card-desc">${
              editing
                ? "只修改这条记录。保存或取消后会恢复之前的录入草稿。"
                : "一天一批。顶部选择新增行的默认表，每行都能单独切换。核对后点保存。"
            }</p>
          </div>
          <div class="spacer"></div>
          <div class="entry-tools">
            <div class="segmented" id="scope-switch" aria-label="新增行默认表" ${editing ? "hidden" : ""}>
              ${meta.scopes
                .map(
                  (item) =>
                    `<button type="button" data-scope="${item.key}" class="${
                      item.key === state.entry.scope ? "is-active" : ""
                    }">${esc(item.label)}</button>`,
                )
                .join("")}
            </div>
            <label class="date-pill${state.entry.date && state.entry.date !== meta.today ? " is-off" : ""}" title="${
              state.entry.date && state.entry.date !== meta.today ? "不是今天，注意别记到别的日期" : "记录日期"
            }">
              <span>日期</span>
              <input type="date" id="entry-date" required value="${esc(state.entry.date)}" />
            </label>
          </div>
        </div>

        ${editing ? "" : photoStripHtml(meta.ocr)}

        <div id="rows-wrap"></div>

        <div class="entry-foot">
          ${editing ? '<button class="btn btn-sm" type="button" id="cancel-edit">取消编辑</button>'
            : '<button class="btn btn-sm" type="button" id="add-row">＋ 添加一行</button>'}
          <span class="spacer"></span>
          <span class="totals" id="entry-totals"></span>
          ${editing ? "" : '<button class="btn btn-sm btn-ghost" type="button" id="clear-rows">清空</button>'}
          <button class="btn btn-primary" type="button" id="save-rows">${editing ? "保存修改" : "保存"}</button>
        </div>
      </div>

      <div class="card card-tight" ${editing ? "hidden" : ""}>
        <div class="card-head">
          <div>
            <h2 class="card-title">最近记录</h2>
            <p class="card-desc">${esc(scope.label)}最近 10 条，点“编辑”会载入上面的表格</p>
          </div>
          <div class="spacer"></div>
          <button class="btn btn-sm" type="button" id="refresh-recent">刷新</button>
        </div>
        <div id="recent-wrap"><div class="empty">加载中…</div></div>
      </div>
    </div>
  `;

  renderRows();
  if (!savingRows) scheduleAmounts(0);
  if (!editing) {
    const draft = state.entry;
    void refreshRecent().then(() => {
      if (restoreScroll !== undefined && state.tab === "entry" && draft === state.entry) window.scrollTo(0, restoreScroll);
    });
  }
}

function photoStripHtml(ocr: MetaData["ocr"]) {
  const photo = state.entry.photo;
  const result = photoDrafts.get(photo);
  const date = result?.date || "";
  const dated = dateIsValid(date);
  const selected = photoDates.get(photo) ?? (dated ? date : "");

  return `
    <div class="photo-strip ${photo.dataUrl ? "has-image" : ""}" id="photo-strip" ${photo.busy ? 'aria-busy="true"' : ""}>
      <input type="file" id="photo-file" accept="image/*" hidden />
      <input type="file" id="photo-camera" accept="image/*" capture="environment" hidden />
      ${
        photo.dataUrl
          ? `<img class="photo-thumb" src="${photo.dataUrl}" alt="台账照片" />`
          : `<span class="photo-mark">＋</span>`
      }
      <div class="photo-text">
        <b>${photo.dataUrl ? "图片已就绪" : "拍照 / 粘贴台账"}</b>
        <span class="hint">${
          photo.dataUrl
            ? "确认日期后可追加到草稿，保留已填内容。"
            : "也可粘贴截图。点「开始识别」才会发送照片。"
        }</span>
      </div>
      <div class="photo-actions">
        ${
          photo.dataUrl || photo.busy
            ? `<button class="btn btn-sm btn-primary" type="button" data-photo-action="run" ${result ? "hidden" : ""} ${
                ocr.enabled && !photo.busy ? "" : "disabled"
              }>${photo.busy ? "识别中…" : "开始识别"}</button>
               <button class="btn btn-sm" type="button" data-photo-action="clear">${photo.busy ? "取消处理" : "移除照片"}</button>`
            : ocr.enabled ? `<button class="btn btn-sm" type="button" data-photo-action="camera">拍照</button>
               <button class="btn btn-sm" type="button" data-photo-action="pick">选择照片</button>` : ""
        }
      </div>
      <span class="photo-status" id="photo-status" role="status">${esc(photo.status)}</span>
    </div>
    ${result ? `<section class="ocr-review">
      <strong>待加入草稿 · ${result.entries.length} 条</strong>
      <p class="ocr-warning">${dated ? `照片日期 ${esc(date)}。`
        : "没有识别到有效日期，请核对原图并选择日期。"}不同日期请分批保存。</p>
      <details>
        <summary>查看原图和识别明细</summary>
        <div class="ocr-review-body"><img src="${photo.dataUrl}" alt="待核对的台账照片" style="width:100%;height:auto" />
          ${result.entries.map((item, i) => `<p>${i + 1}. ${esc(scopeDef(item.table).label)} · ${esc(item.customer || "客户待核对")} ${esc(item.truck_model)}
            · ${Number(item.volume) > 0 ? `${fmt(item.volume, 3)} 方` : "方量待核对"} ${esc(item.note)}</p>`).join("")}
        </div>
      </details>
      <div class="ocr-review-actions">
        <label class="field">本张日期<input type="date" id="photo-date" value="${esc(selected)}" required /></label>
        <button type="button" class="btn btn-primary" data-photo-action="append">确认日期并加入草稿</button>
      </div>
    </section>` : ""}
    ${
      ocr.enabled
        ? ""
        : `<div class="notice" style="margin-top:10px"><div class="notice-body">
             照片识别暂未配置，可以手工录入。
           </div></div>`
    }
  `;
}

function rowHtml(row: EntryRow, scopes: ScopeDefinition[], index: number) {
  const scope = scopeDef(row.scope);
  const modelRequired = scope.fields.find((field) => field.key === "truck_model")?.required;
  const flag =
    row.uncertain.length || (row.confidence !== null && row.confidence < 0.9)
      ? `<span class="row-flag" title="识别待核对${
          row.uncertain?.length ? `；不确定：${esc(row.uncertain.join("、"))}` : ""
        }${row.raw ? `\n原文：${esc(row.raw)}` : ""}">?</span>`
      : "";

  return `
    <tr data-row="${row.uid}" class="${row.id ? "is-editing" : ""}${row.error ? " is-invalid" : ""}">
      <td data-label="表">
        <select class="scope-select" data-uid="${row.uid}" data-field="scope">
          ${scopes
            .map(
              (item) =>
                `<option value="${item.key}"${item.key === row.scope ? " selected" : ""}>${esc(item.label)}</option>`,
            )
            .join("")}
        </select>
      </td>
      <td class="cell-customer" data-label="客户">
        <input type="text" data-dict="customer" data-uid="${row.uid}" data-field="customer_name" value="${esc(
          row.customer_name,
        )}" placeholder="客户名称" />${flag}
      </td>
      <td data-label="车型">
        <input type="text" data-dict="truck_model" data-uid="${row.uid}" data-field="truck_model" value="${esc(
          row.truck_model,
        )}" placeholder="${modelRequired ? "必填，如 二号" : "选填"}" />
      </td>
      <td class="num" data-label="方量">
        <input class="num-input" type="number" step="0.001" min="0" data-uid="${row.uid}" data-field="volume" value="${esc(
          row.volume,
        )}" placeholder="0" />
      </td>
      <td data-label="备注">
        <input type="text" data-uid="${row.uid}" data-field="remark" value="${esc(
          String(row.remark).replace(/\r?\n/g, " / "),
        )}" placeholder="${row.scope === "mixer" ? "算式或说明，如 12×3" : "选填"}" />
      </td>
      <td class="num" data-label="金额">
        <div class="amount-cell">
          <span class="amount-auto" data-auto="${row.uid}">—</span>
          <input class="amount-manual" type="number" step="0.01" min="0" data-uid="${row.uid}" data-field="amount_override" value="${esc(
            row.amount_override,
          )}" placeholder="改写" title="留空按公式计算；填了就以此为准" />
        </div>
      </td>
      <td class="num" data-label="">
        ${row.id ? "" : `<button class="btn btn-sm btn-ghost row-del" type="button" data-remove="${row.uid}" aria-label="移除第 ${index + 1} 行草稿" title="移除这一行">✕</button>`}
      </td>
    </tr>
    ${
      row.fromOcr && (row.raw || flag)
        ? `<tr class="ocr-source"><td colspan="7">
             ${flag ? `<strong class="ocr-warning">请核对${row.uncertain.length ? " · " + esc(row.uncertain.join("、")) : "识别内容"}</strong> ` : ""}
             ${esc(row.raw)}
           </td></tr>` : ""
    }
    ${
      row.error
        ? `<tr class="row-error" data-error-for="${row.uid}"><td colspan="7"><b>第 ${index + 1} 行</b> ${esc(
            row.error,
          )}</td></tr>`
        : ""
    }
  `;
}

function renderRows() {
  const wrap = $("#rows-wrap");
  const scopes = state.meta?.scopes;
  if (!wrap || !scopes) return;

  wrap.innerHTML = `
    <div class="table-wrap entry-table-wrap stack-wrap">
      <table class="table entry-table stack-mobile">
        <colgroup>
          <col style="width:96px" />
          <col style="width:230px" />
          <col style="width:150px" />
          <col style="width:112px" />
          <col />
          <col style="width:134px" />
          <col style="width:44px" />
        </colgroup>
        <thead>
          <tr>
            <th class="col-scope">表</th>
            <th>客户名称</th>
            <th>车型</th>
            <th class="num">方量</th>
            <th>备注</th>
            <th class="num">金额</th>
            <th></th>
          </tr>
        </thead>
        <tbody>${state.entry.rows.map((row, index) => rowHtml(row, scopes, index)).join("")}</tbody>
      </table>
    </div>
  `;

  updateAmountCells();
  updateTotals();
}

function findRow(uid: string | undefined) {
  return state.entry.rows.find((row) => row.uid === uid);
}

function updateAmountCells() {
  for (const row of state.entry.rows) {
    const auto = $(`[data-auto="${row.uid}"]`);
    if (auto) {
      auto.textContent = row.autoError ? "公式错误" : row.auto === null ? "—" : fmt(row.auto);
      auto.classList.toggle("is-error", Boolean(row.autoError));
      if (row.autoError) auto.title = row.autoError;
      else auto.removeAttribute("title");
    }
    const manual = $(`[data-field="amount_override"][data-uid="${row.uid}"]`);
    if (manual) {
      // 手改金额的输入框始终可见可填，不随这一行有没有字而隐藏
      manual.classList.toggle("is-manual", String(row.amount_override).trim() !== "");
    }
  }
}

function sumRows(rows: EntryRow[]) {
  let volume = 0;
  let amount = 0;
  for (const row of rows) {
    const raw = String(row.volume).trim();
    const value = raw === "" ? Number(row.autoVolume) : Number(raw);
    if (Number.isFinite(value)) volume += value;
    const override = String(row.amount_override).trim();
    const effective = override === "" ? row.auto : Number(override);
    if (Number.isFinite(Number(effective))) amount += Number(effective);
  }
  return { count: rows.length, volume, amount };
}

function updateTotals() {
  const rows = state.entry.rows.filter((row) => !rowIsEmpty(row));
  const { count, volume, amount } = sumRows(rows);

  const node = $("#entry-totals");
  if (node) {
    node.innerHTML = count
      ? `合计 <b>${count}</b> 条 · <b>${fmt(volume, 3)}</b> 方 · <b>${fmt(amount)}</b> 元`
      : "";
  }

  const button = $<HTMLButtonElement>("#save-rows");
  if (button && !button.disabled) {
    button.textContent = state.entry.editingId ? "保存修改" : rows.length > 1 ? `保存 ${rows.length} 条` : "保存";
  }
}

function formatDateZh(value: string) {
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  const weekday = "日一二三四五六"[date.getUTCDay()] || "";
  return `${year} 年 ${month} 月 ${day} 日 · 周${weekday}`;
}

/** 入库前最后一步：把日期摆到最显眼的位置，点「确认录入」才真的写 */
function confirmSave(summary: { date: string; count: number; volume: number; amount: number; editing: boolean }) {
  const dialog = requiredElement("#save-dialog");
  const today = state.meta?.today || "";
  const isToday = summary.date === today;

  closeSuggest();
  requiredElement("#save-dialog-date").textContent = formatDateZh(summary.date);
  const tag = requiredElement("#save-dialog-tag");
  requiredElement("#save-dialog-title").textContent = summary.editing ? "确认修改这条记录" : "确认日期和这批记录";
  tag.textContent = isToday ? "今天" : "不是今天，确认一下";
  dialog.querySelector(".dialog-date")?.classList.toggle("is-off", !isToday);
  requiredElement("#save-dialog-summary").textContent = summary.editing
    ? `修改 #${state.entry.editingId} · ${state.entry.rows[0].customer_name} · ${fmt(summary.volume, 3)} 方 · ${fmt(summary.amount)} 元`
    : `${summary.count} 条 · ${fmt(summary.volume, 3)} 方 · ${fmt(summary.amount)} 元${state.entry.photo.dataUrl ? "（未加入草稿的照片不在本批）" : ""}`;

  const ok = requiredElement<HTMLButtonElement>("#save-dialog-ok");
  const cancel = requiredElement<HTMLButtonElement>("#save-dialog-cancel");
  ok.textContent = summary.editing ? "确认保存" : `确认录入 ${summary.count} 条`;
  dialog.classList.remove("hidden");
  ok.focus();

  return new Promise<boolean>((resolve) => {
    const finish = (value: boolean) => {
      dialog.classList.add("hidden");
      ok.removeEventListener("click", onOk);
      cancel.removeEventListener("click", onCancel);
      dialog.removeEventListener("click", onBackdrop);
      document.removeEventListener("keydown", onKey);
      resolve(value);
    };
    const onOk = () => finish(true);
    const onCancel = () => finish(false);
    const onBackdrop = (event: Event) => {
      if (event.target === dialog) finish(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        finish(false);
        return;
      }
      if (event.key === "Tab") {
        event.preventDefault();
        (document.activeElement === ok ? cancel : ok).focus();
      }
    };
    ok.addEventListener("click", onOk);
    cancel.addEventListener("click", onCancel);
    dialog.addEventListener("click", onBackdrop);
    document.addEventListener("keydown", onKey);
  });
}

let amountTimer: number | undefined;
let amountToken = 0;

function scheduleAmounts(delay = 320) {
  window.clearTimeout(amountTimer);
  if (savingRows) return;
  ++amountToken;
  amountTimer = window.setTimeout(() => void computeAmounts(), delay);
}

async function computeAmounts() {
  window.clearTimeout(amountTimer);
  const meta = state.meta;
  if (!meta) return;
  const token = ++amountToken;

  for (const row of state.entry.rows) {
    if (rowIsEmpty(row)) {
      row.auto = null;
      row.autoError = "";
      row.autoVolume = null;
      continue;
    }

    const formula = meta.formulas[row.scope];
    const values = {
      entry_date: state.entry.date || meta.today,
      customer_name: row.customer_name,
      truck_model: row.truck_model,
      remark: row.remark,
    };

    try {
      let volume = String(row.volume).trim() === "" ? null : Number(row.volume);
      if (!Number.isFinite(volume)) volume = null;

      if (volume === null) {
        const derived = await api<EvaluationData>("/api/evaluate", {
          method: "POST",
          body: { scope: row.scope, expression: formula.volume_formula, ...values },
        });
        if (token !== amountToken) return;
        volume = derived.ok && Number(derived.value) > 0 ? Number(derived.value) : null;
      }

      const result = await api<EvaluationData>("/api/evaluate", {
        method: "POST",
        body: { scope: row.scope, expression: formula.amount_formula, ...values, volume: volume ?? 0 },
      });
      if (token !== amountToken) return;

      row.autoVolume = volume;
      row.auto = result.ok ? Number(result.value) : null;
      row.autoError = result.ok ? "" : result.error;
    } catch (error) {
      if (token !== amountToken) return;
      row.autoVolume = null;
      row.auto = null;
      row.autoError = errorMessage(error);
    }
  }

  if (token !== amountToken) return;
  updateAmountCells();
  updateTotals();
  return true;
}

async function rememberDicts(row: EntryRow) {
  const meta = state.meta;
  if (!meta) return;
  const scope = scopeDef(row.scope);
  for (const field of scope.fields) {
    if (field.type !== "dict") continue;
    const value = String(row[field.key] || "").trim();
    if (!value) continue;
    const list = meta.dicts[field.dict] || [];
    if (list.some((item) => item.label === value)) continue;
    try {
      const item = await api<DictOption>("/api/dicts", { method: "POST", body: { kind: field.dict, scope: scope.key, label: value } });
      list.push(item);
      meta.dicts[field.dict] = list;
    } catch {
      /* 自动补字典失败不影响主流程 */
    }
  }
}

function dateIsValid(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/** 保存前的逐行检查：只要有一行不过，整批都不入库。 */
function entryRowChecks(row: EntryRow, date: string) {
  const problems: string[] = [];
  const scope = scopeDef(row.scope);

  if (!dateIsValid(date)) problems.push("日期不对（应形如 2026-11-18）");

  const required: [keyof EntryRow & ("customer_name" | "truck_model" | "remark"), string][] = [
    ["customer_name", "客户名称"],
    ["truck_model", "车型"],
    ["remark", "备注"],
  ];
  for (const [key, label] of required) {
    if (!scope.fields.some((field) => field.key === key && field.required)) continue;
    if (!String(row[key] ?? "").trim()) problems.push(`${label}没填`);
  }

  const volumeText = String(row.volume).trim();
  if (volumeText === "") {
    if (!(Number(row.autoVolume) > 0)) problems.push("方量没填，备注里也没算式可用");
  } else {
    const volume = Number(volumeText);
    if (!Number.isFinite(volume) || volume <= 0) problems.push("方量要大于 0");
  }

  const override = String(row.amount_override).trim();
  if (override !== "") {
    const amount = Number(override);
    if (!Number.isFinite(amount) || amount < 0) problems.push("手填金额要是不小于 0 的数字");
  } else if (row.autoError || row.auto === null || !Number.isFinite(row.auto)) {
    problems.push("金额算不出来，先检查公式和单价");
  }

  return problems;
}

function markRowProblems(problems: { index: number; error: string }[], rows: EntryRow[]) {
  for (const row of state.entry.rows) row.error = "";
  for (const problem of problems) {
    const row = rows[problem.index];
    if (row) row.error = problem.error;
  }
  renderRows();
  scheduleAmounts(0);

  const first = rows.find((row) => row.error);
  if (!first) return;
  const tr = $(`tr[data-row="${first.uid}"]`);
  tr?.scrollIntoView({ behavior: "smooth", block: "center" });
}

/** 一动这一行就把红条撤掉，改完保存时会重新按最新内容检查 */
function clearRowError(row: EntryRow) {
  if (!row.error) return;
  row.error = "";
  $(`tr[data-row="${row.uid}"]`)?.classList.remove("is-invalid");
  $(`tr[data-error-for="${row.uid}"]`)?.remove();
}

async function saveRows() {
  const meta = state.meta;
  if (!meta || savingRows || state.tab !== "entry") return;
  const entry = state.entry;
  if (entry.photo.busy) return toast("照片处理中，请稍候或先移除照片", true);
  if (!dateIsValid(entry.date)) {
    $("#entry-date")?.focus();
    return toast("请选择有效的录入日期", true);
  }
  const incomplete = $$("#rows-wrap input[type=number]").find(
    (el) => el instanceof HTMLInputElement && el.validity.badInput,
  );
  if (incomplete) {
    incomplete.focus();
    return toast("方量或手填金额还不是有效数字，请检查", true);
  }
  const rows = state.entry.rows.filter((row) => !rowIsEmpty(row));
  const editingId = entry.editingId;
  if (editingId ? rows.length !== 1 || rows[0].id !== editingId : rows.some((row) => row.id)) {
    return toast("编辑记录与新增草稿不能一起保存，请检查", true);
  }
  if (!rows.length) {
    if (photoDrafts.has(entry.photo)) {
      $("#photo-date")?.focus();
      return toast("请先确认照片日期并加入草稿", true);
    }
    toast("先填一行再保存", true);
    return;
  }

  const button = $<HTMLButtonElement>("#save-rows");
  const label = button?.textContent || "保存";
  savingRows = true;
  closeSuggest();
  viewEntry.inert = true;
  if (button) {
    button.disabled = true;
    button.textContent = "检查中…";
  }

  try {
    // 先把方量 / 金额算完，检查时用的才是最新的数字
    if (!(await computeAmounts()) || entry !== state.entry || !state.meta || state.tab !== "entry") return;

    const date = entry.date;
    const problems: { index: number; error: string }[] = [];
    rows.forEach((row, index) => {
      const found = entryRowChecks(row, date);
      if (found.length) problems.push({ index, error: found.join("；") });
    });

    if (problems.length) {
      markRowProblems(problems, rows);
      toast(`有 ${problems.length} 行没通过检查，已标红；全部改好才能录入`, true);
      return;
    }

    // 检查都过了，再把日期摆出来让人确认一眼
    const confirmed = await confirmSave({ ...sumRows(rows), date, editing: Boolean(editingId) });
    if (entry !== state.entry || !state.meta || state.tab !== "entry") return;
    if (!confirmed) {
      toast("已取消，没有写入");
      return;
    }

    if (button) {
      button.disabled = true;
      button.textContent = editingId ? "保存中…" : `保存 ${rows.length} 条…`;
    }
    const payload = rows.map((row) => {
      const item: Record<string, unknown> = {
        scope: row.scope,
        entry_date: date,
        customer_name: row.customer_name.trim(),
        truck_model: row.truck_model.trim(),
        remark: row.remark.trim(),
      };
      if (row.id) item.id = row.id;
      if (String(row.volume).trim() !== "") item.volume = Number(row.volume);
      if (String(row.amount_override).trim() !== "") item.amount_override = Number(row.amount_override);
      return item;
    });

    const result = await api<{ saved: number }>("/api/records/batch", { method: "POST", body: { rows: payload } });
    if (entry !== state.entry || !state.meta) return;
    for (const row of rows) void rememberDicts(row);

    savingRows = false;
    viewEntry.inert = false;
    if (editingId) {
      finishEditing();
    } else {
      entry.rows = [makeRow()];
      if (!entry.photo.dataUrl) entry.photo.status = "";
      renderEntry();
    }
    toast(
      editingId
        ? `已保存修改 #${editingId}`
        : `已录入 ${result?.saved ?? rows.length} 条${date !== meta.today ? ` · 日期 ${date}` : ""}`,
    );
  } catch (error) {
    if (entry !== state.entry || !state.meta) return;
    const data = error instanceof ApiError ? (error.data as { problems?: { index: number; error: string }[] }) : null;
    const found = Array.isArray(data?.problems) ? data.problems : [];
    if (found.length) {
      markRowProblems(found, rows);
      toast(`第 ${found[0].index + 1} 行没通过：${found[0].error}（这一批都没入库）`, true);
    } else {
      toast(errorMessage(error), true);
    }
  } finally {
    if (state.entry === entry) {
      savingRows = false;
      viewEntry.inert = false;
    }
    if (button?.isConnected) {
      button.disabled = false;
      button.textContent = label;
      updateTotals();
    }
  }
}

function loadRecordIntoEntry(record: DecoratedRecord) {
  const meta = state.meta;
  if (!meta) return;
  if (savingRows || state.entry.photo.busy) return toast("请等保存或照片处理完成", true);
  if (state.entry.editingId) {
    switchTab("entry");
    return toast("请先保存或取消正在编辑的记录", true);
  }
  captureEditOrigin();
  entryScroll = window.scrollY;
  suspendedDraft = state.entry;
  state.entry = {
    scope: record.scope,
    date: record.entry_date || "",
    editingId: record.id,
    photo: { dataUrl: "", status: "", busy: false },
    rows: [makeRow({
      id: record.id,
      scope: record.scope,
      customer_name: record.customer_name || "",
      truck_model: record.truck_model || "",
      volume: record.volume === null || record.volume === undefined ? "" : String(record.volume),
      remark: record.remark || "",
      amount_override:
        record.amount_override === null || record.amount_override === undefined ? "" : String(record.amount_override),
    })],
  };
  switchTab("entry");
  setTimeout(() => {
    if (state.tab !== "entry" || state.entry.editingId !== record.id) return;
    $("#rows-wrap")?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, 60);
}

function finishEditing() {
  if (!suspendedDraft || savingRows) return;
  ++amountToken;
  window.clearTimeout(amountTimer);
  state.entry = suspendedDraft;
  suspendedDraft = null;
  if (restoreBoardAfterEdit()) return;
  renderEntry(entryScroll);
}

async function refreshRecent() {
  const wrap = $("#recent-wrap");
  if (!wrap || state.entry.editingId) return;
  const request = ++recentRequest;

  try {
    const data = await api<RecordsData>(`/api/records?scope=${encodeURIComponent(state.entry.scope)}&limit=10`);
    if (request !== recentRequest || !wrap.isConnected) return;
    state.recent = data.rows;
    if (!data.rows.length) {
      wrap.innerHTML = `<div class="empty">还没有记录，先在上方填一条吧</div>`;
      return;
    }
    wrap.innerHTML = `
      <div class="table-wrap list-table-wrap">
        <table class="table">
          <thead><tr>
            <th>日期</th><th>客户名称</th><th>车型</th><th class="num">方量</th>
            <th class="num">金额</th><th>备注</th><th class="num col-actions">操作</th>
          </tr></thead>
          <tbody>
            ${data.rows
              .map(
                (row) => `
              <tr>
                <td data-label="日期">${esc(row.entry_date)}</td>
                <td class="strong" data-label="客户">${esc(row.customer_name)}</td>
                <td data-label="车型">${esc(row.truck_model) || "—"}</td>
                <td class="num" data-label="方量">${fmt(row.volume, 3)}</td>
                <td class="num strong" data-label="金额">${fmt(row.amount)}${
                  row.amount_source === "manual" ? ' <span class="badge badge-warn">手动</span>' : ""
                }</td>
                <td class="wrap muted" data-label="备注">${esc(row.remark) || "—"}</td>
                <td data-label="" class="col-actions">
                  <div class="row-actions">
                    <button class="btn btn-sm" type="button" data-edit="${row.id}">编辑</button>
                    <button class="btn btn-sm btn-danger" type="button" data-delete="${row.id}">删除</button>
                  </div>
                </td>
              </tr>`,
              )
              .join("")}
          </tbody>
        </table>
      </div>
      <div class="mob-list">
        ${data.rows
          .map(
            (row) => `
          <div class="mob-row">
            <div class="mob-title"><b>${esc(row.customer_name)}</b>${
              row.truck_model ? `<span class="badge">${esc(row.truck_model)}</span>` : ""
            }</div>
            <div class="mob-side"><span class="mob-amount">${fmt(row.amount)}<small>元</small></span></div>
            <div class="mob-sub">${esc(row.entry_date)} · ${fmt(row.volume, 3)} 方${
              row.remark ? ` · ${esc(row.remark)}` : ""
            }${row.amount_source === "manual" ? ' · <span class="badge badge-warn">手动</span>' : ""}</div>
            <div class="mob-actions">
              <button class="btn btn-sm" type="button" data-edit="${row.id}">编辑</button>
              <button class="btn btn-sm btn-danger" type="button" data-delete="${row.id}">删除</button>
            </div>
          </div>`,
          )
          .join("")}
      </div>
    `;
  } catch (error) {
    if (request === recentRequest) wrap.innerHTML = `<div class="empty">加载失败：${esc(errorMessage(error))}</div>`;
  }
}

async function deleteRecord(id: number, after: () => Promise<void>) {
  if (savingRows || state.entry.editingId === id) return toast("请先完成当前保存或编辑", true);
  const row = (state.tab === "entry" ? state.recent : state.dashboard?.rows)?.find((item) => item.id === id);
  if (!row) return toast("记录已变化，请刷新后再试", true);
  const summary = [row.entry_date, row.customer_name, row.scope_label, row.truck_model,
    row.volume == null ? "未填方量" : `${fmt(row.volume, 3)} 方`, `${fmt(row.amount)} 元`].filter(Boolean).join(" · ");
  if (!window.confirm(`确定删除记录 #${id}？\n${summary}\n${row.remark || ""}\n删除后不可恢复。`)) return;
  try {
    await api(`/api/records/${id}`, { method: "DELETE" });
    toast("已删除");
    await after();
  } catch (error) {
    toast(errorMessage(error), true);
  }
}

/* ---------------------------------------------------------------- 名称候选 */

/**
 * 客户 / 车型的候选列表（替代原生 datalist）：
 * - 刚聚焦时列出**全部**候选，不管框里已经有什么字；
 * - 一旦开始输入，就按框里的内容筛选；
 * - 清空内容回到全部；也可以不选，直接打新的名字。
 */

let suggestNode: HTMLDivElement | null = null;
let suggestInput: HTMLInputElement | null = null;
let suggestItems: string[] = [];
let suggestIndex = -1;
let suggestQuery = "";
let suggestApplying = false;

function suggestOptions(kind: string | undefined) {
  if (!isDictKind(kind)) return [];
  return (state.meta?.dicts?.[kind] || []).map((item) => item.label);
}

function ensureSuggestNode() {
  if (suggestNode) return suggestNode;

  suggestNode = document.createElement("div");
  suggestNode.className = "suggest hidden";
  // mousedown 先兜住，点候选时输入框不会失焦
  suggestNode.addEventListener("mousedown", (event) => event.preventDefault());
  suggestNode.addEventListener("click", (event) => {
    const item = closest(event.target, ".suggest-item");
    if (item) applySuggest(item.dataset.value);
  });
  document.body.appendChild(suggestNode);
  return suggestNode;
}

function positionSuggest() {
  const node = suggestNode;
  const input = suggestInput;
  if (!node || !input || !input.isConnected || node.classList.contains("hidden")) return;

  const rect = input.getBoundingClientRect();
  const margin = 8;
  const width = Math.min(Math.max(rect.width, 180), window.innerWidth - margin * 2);
  node.style.width = `${width}px`;
  node.style.left = `${Math.max(margin, Math.min(rect.left, window.innerWidth - width - margin))}px`;

  const below = window.innerHeight - rect.bottom - margin;
  const above = rect.top - margin;
  node.style.maxHeight = `${Math.max(120, Math.min(260, Math.max(below, above) - 4))}px`;

  if (below < 150 && above > below) {
    node.style.top = "auto";
    node.style.bottom = `${window.innerHeight - rect.top + 4}px`;
  } else {
    node.style.bottom = "auto";
    node.style.top = `${rect.bottom + 4}px`;
  }
}

function renderSuggest(query = suggestQuery) {
  const node = ensureSuggestNode();
  const input = suggestInput;

  if (!input || !input.isConnected || !state.meta) {
    closeSuggest();
    return;
  }

  suggestQuery = String(query ?? "");
  const keyword = suggestQuery.trim().toLowerCase();
  const all = suggestOptions(input.dataset.dict);
  suggestItems = keyword ? all.filter((label) => label.toLowerCase().includes(keyword)) : all;
  if (suggestIndex >= suggestItems.length) suggestIndex = -1;

  node.innerHTML = suggestItems.length
    ? suggestItems
        .map(
          (label, index) =>
            `<button type="button" class="suggest-item${
              index === suggestIndex ? " is-active" : ""
            }" data-value="${esc(label)}">${esc(label)}</button>`,
        )
        .join("")
    : `<div class="suggest-empty">${
        keyword ? "没有匹配的，直接输入新名称即可" : "还没有候选项，直接输入即可"
      }</div>`;

  node.classList.remove("hidden");
  positionSuggest();
  node.querySelector(".suggest-item.is-active")?.scrollIntoView({ block: "nearest" });
}

function openSuggest(input: HTMLInputElement) {
  if (!input?.dataset?.dict || !state.meta) return;
  suggestInput = input;
  suggestIndex = -1;
  suggestQuery = "";
  renderSuggest(""); // 聚焦先给全部
}

function closeSuggest() {
  if (suggestNode) suggestNode.classList.add("hidden");
  suggestIndex = -1;
  suggestItems = [];
  suggestQuery = "";
}

function moveSuggest(step: number) {
  if (!suggestItems.length) return;
  suggestIndex = (suggestIndex + step + suggestItems.length) % suggestItems.length;
  renderSuggest(suggestQuery);
}

function applySuggest(value: string | undefined) {
  const input = suggestInput;
  if (!input || value === undefined) return;

  suggestApplying = true;
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
  suggestApplying = false;

  closeSuggest();
  input.focus();
  input.setSelectionRange?.(value.length, value.length);
}

document.addEventListener("focusin", (event) => {
  const input = closest<HTMLInputElement>(event.target, "input[data-dict]");
  if (input) openSuggest(input);
});

document.addEventListener("focusout", (event) => {
  if (!closest<HTMLInputElement>(event.target, "input[data-dict]")) return;
  setTimeout(() => {
    if (document.activeElement !== suggestInput) closeSuggest();
  }, 120);
});

document.addEventListener("input", (event) => {
  const input = closest<HTMLInputElement>(event.target, "input[data-dict]");
  if (!input || suggestApplying) return;
  if (input !== suggestInput) suggestInput = input;
  suggestIndex = -1;
  renderSuggest(input.value);
});

document.addEventListener("keydown", (event) => {
  if (event.isComposing) return;
  const input = closest<HTMLInputElement>(event.target, "input[data-dict]");
  if (!input || input !== suggestInput) return;

  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    moveSuggest(event.key === "ArrowDown" ? 1 : -1);
  } else if (event.key === "Enter" && suggestIndex >= 0) {
    event.preventDefault();
    applySuggest(suggestItems[suggestIndex]);
  } else if (event.key === "Escape") {
    event.preventDefault();
    closeSuggest();
  } else if (event.key === "Tab") {
    closeSuggest();
  }
});

document.addEventListener("pointerdown", (event) => {
  if (!suggestNode || suggestNode.classList.contains("hidden")) return;
  if (closest(event.target, ".suggest") || closest<HTMLInputElement>(event.target, "input[data-dict]")) return;
  closeSuggest();
});

window.addEventListener("resize", positionSuggest);
window.addEventListener("scroll", (event) => {
  if (event.target instanceof Node && suggestNode?.contains(event.target)) return;
  closeSuggest();
}, true);

/* ---------------------------------------------------------------- 拍照识别 */

async function loadPhotoFile(file: File) {
  if (savingRows || state.entry.editingId || state.entry.photo.busy || state.tab !== "entry") return;
  if (!state.meta?.ocr.enabled) return toast("照片识别暂未配置", true);
  if (!String(file?.type || "").startsWith("image/")) {
    toast("请上传图片文件", true);
    return;
  }

  const previous = state.entry.photo;
  if (previous.dataUrl && !window.confirm("替换当前尚未加入草稿的照片？已填的草稿会保留。")) return;

  const photo = { dataUrl: "", status: "正在处理图片…", busy: true };
  state.entry.photo = photo;
  renderEntry();
  try {
    const dataUrl = await compressImage(file);
    if (state.entry.photo !== photo) return;
    photo.dataUrl = dataUrl;
    photo.busy = false;
    photo.status = "图片已就绪，点「开始识别」";
  } catch (error) {
    if (state.entry.photo !== photo) return;
    state.entry.photo = previous;
    toast(errorMessage(error) || "图片处理失败", true);
  }
  if (state.tab === "entry") renderEntry();
}

async function compressImage(file: File, maxSide = 2600, quality = 0.88) {
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error("读取图片失败"));
    reader.readAsDataURL(file);
  });

  const image = await new Promise<HTMLImageElement>((resolve, reject) => {
    const element = new window.Image();
    element.onload = () => resolve(element);
    element.onerror = () => reject(new Error("无法解析这张图片"));
    element.src = dataUrl;
  });

  const scale = Math.min(1, maxSide / Math.max(image.width, image.height));
  if (scale === 1 && dataUrl.length < 1_500_000) return dataUrl;

  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(image.width * scale));
  canvas.height = Math.max(1, Math.round(image.height * scale));
  const context = canvas.getContext("2d");
  if (!context) throw new Error("无法压缩这张图片");
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL("image/jpeg", quality);
}

/** 粘贴（Ctrl+V）和拖拽都走这里 */
function imageFromClipboard(data: DataTransfer | null) {
  if (!data) return null;
  for (const item of data.items || []) {
    if (item.kind === "file" && String(item.type).startsWith("image/")) {
      return item.getAsFile?.() || null;
    }
  }
  return null;
}

document.addEventListener("paste", async (event) => {
  if (!state.meta || state.tab !== "entry") return;
  const file = imageFromClipboard(event.clipboardData);
  if (!file) return;
  event.preventDefault();
  await loadPhotoFile(file);
});

async function runOcr() {
  const photo = state.entry.photo;
  if (savingRows || !photo.dataUrl || photo.busy || state.entry.editingId || photoDrafts.has(photo)) return;
  if (!state.meta?.ocr.enabled || state.tab !== "entry") return;

  photo.busy = true;
  photo.status = "识别中，通常 15–40 秒…";
  renderEntry();

  try {
    const result = await api<OcrResult>("/api/ocr", {
      method: "POST", body: { image: photo.dataUrl, date: state.entry.date || state.meta.today },
    });
    if (state.entry.photo !== photo) return;
    if (result.entries?.length) {
      photoDrafts.set(photo, result);
      photo.status = "识别完成，尚未加入草稿";
    } else {
      photo.status = "没有识别到明细，请重试或手工填写";
    }
  } catch (error) {
    if (state.entry.photo !== photo) return;
    photo.status = errorMessage(error) || "识别失败，请重试";
  } finally {
    if (state.entry.photo === photo) {
      photo.busy = false;
      if (state.tab === "entry" && state.meta) renderEntry();
    }
  }
}

function appendPhotoDrafts() {
  const entry = state.entry;
  const result = photoDrafts.get(entry.photo);
  if (savingRows || entry.editingId || !result?.entries?.length || entry.photo.busy) return;
  const field = requiredElement<HTMLInputElement>("#photo-date");
  const date = field.value;
  if (!dateIsValid(date)) {
    field.focus();
    return toast("请先对照原图选择本张日期", true);
  }
  const kept = entry.rows.filter((row) => !rowIsEmpty(row));
  if (date !== entry.date && kept.length) {
    return toast("草稿日期不同，请先保存已有草稿。照片会保留。", true);
  }
  if (dateIsValid(result.date || "") && date !== result.date &&
      !window.confirm(`识别日期为 ${result.date}，确认按 ${date} 加入草稿？`)) return;

  const mapped = result.entries.map((draft) =>
    makeRow({
      scope: draft.table,
      customer_name: draft.customer || "",
      truck_model: draft.truck_model || "",
      volume: Number(draft.volume) > 0 ? String(draft.volume) : "",
      remark: draft.note || "",
      confidence: draft.confidence ?? null,
      uncertain: draft.uncertain || [],
      raw: draft.raw || "",
      fromOcr: true,
    }),
  );

  entry.rows = [...kept, ...mapped];
  entry.date = date;
  entry.photo = { dataUrl: "", status: `已追加 ${mapped.length} 条，请逐行核对后保存`, busy: false };
  renderEntry();
  $(`tr[data-row="${mapped[0].uid}"]`)?.scrollIntoView({ behavior: "smooth", block: "center" });
}

/* ---------------------------------------------------------------- 录入页事件 */

const viewEntry = requiredElement("#view-entry");

viewEntry.addEventListener("click", async (event) => {
  if (savingRows) return;
  const photoAction = closest(event.target, "[data-photo-action]")?.dataset.photoAction;
  if (photoAction && state.entry.editingId) return;
  if (photoAction === "append") return appendPhotoDrafts();
  if (photoAction === "camera") return $("#photo-camera")?.click();
  if (photoAction === "pick") return $("#photo-file")?.click();
  if (photoAction === "run") return runOcr();
  if (photoAction === "clear") {
    if (photoDrafts.has(state.entry.photo) && !window.confirm("放弃这张照片尚未加入草稿的识别结果？")) return;
    state.entry.photo = { dataUrl: "", status: "", busy: false };
    return renderEntry();
  }

  if (closest(event.target, "#photo-strip") && !closest(event.target, "input") && state.meta?.ocr.enabled &&
      !state.entry.photo.dataUrl && !state.entry.photo.busy) {
    $("#photo-file")?.click();
    return;
  }

  const scopeButton = closest(event.target, "#scope-switch button");
  if (scopeButton && !state.entry.editingId) {
    const scope = scopeButton.dataset.scope;
    if (!isScope(scope) || scope === state.entry.scope) return;
    state.entry.scope = scope;
    for (const row of state.entry.rows) if (rowIsEmpty(row)) row.scope = scope;
    renderEntry();
    return;
  }

  if (closest(event.target, "#add-row")) {
    if (state.entry.editingId) return;
    state.entry.rows.push(makeRow());
    renderRows();
    const last = $$("#rows-wrap tbody tr").at(-1);
    last?.querySelector<HTMLInputElement>('[data-field="customer_name"]')?.focus();
    return;
  }

  if (closest(event.target, "#clear-rows")) {
    if (state.entry.editingId) return;
    if (state.entry.rows.some((row) => !rowIsEmpty(row)) && !window.confirm("清空所有未保存的录入行？")) return;
    state.entry.rows = [makeRow()];
    if (!state.entry.photo.dataUrl && !state.entry.photo.busy) state.entry.photo.status = "";
    renderEntry();
    return;
  }

  if (closest(event.target, "#cancel-edit")) return finishEditing();
  if (closest(event.target, "#save-rows")) return saveRows();
  if (closest(event.target, "#refresh-recent")) return refreshRecent();

  const remove = closest(event.target, "[data-remove]")?.dataset.remove;
  if (remove) {
    const removing = findRow(remove);
    if (state.entry.editingId || !removing) return;
    if (!rowIsEmpty(removing) && !window.confirm(`移除未保存的草稿「${removing.customer_name || "未填客户"}」？`)) return;
    state.entry.rows = state.entry.rows.filter((row) => row.uid !== remove);
    if (!state.entry.rows.length) state.entry.rows = [makeRow()];
    renderRows();
    scheduleAmounts(0);
    return;
  }

  const editId = closest(event.target, "[data-edit]")?.dataset.edit;
  if (editId) {
    const record = state.recent.find((row) => row.id === Number(editId));
    if (record) loadRecordIntoEntry(record);
    return;
  }

  const deleteId = closest(event.target, "[data-delete]")?.dataset.delete;
  if (deleteId) await deleteRecord(Number(deleteId), refreshRecent);
});

const rowFields = ["customer_name", "truck_model", "volume", "remark", "amount_override"] as const;

function applyRowInput(row: EntryRow, field: string | undefined, value: string) {
  if (field === "scope" && isScope(value)) row.scope = value;
  const key = rowFields.find((item) => item === field);
  if (key) row[key] = value;
}

viewEntry.addEventListener("input", (event) => {
  if (savingRows) return;
  const input = closest<HTMLInputElement | HTMLSelectElement>(event.target, "[data-uid]");
  if (!input) return;
  const row = findRow(input.dataset.uid);
  if (!row) return;

  const field = input.dataset.field;
  applyRowInput(row, field, input.value);
  clearRowError(row);

  if (field === "amount_override") {
    updateAmountCells();
    updateTotals();
  } else {
    scheduleAmounts();
  }
});

viewEntry.addEventListener("change", (event) => {
  if (savingRows) return;
  const photoDate = closest<HTMLInputElement>(event.target, "#photo-date");
  if (photoDate) {
    photoDates.set(state.entry.photo, photoDate.value);
    return;
  }
  const dateInput = closest<HTMLInputElement>(event.target, "#entry-date");
  if (dateInput) {
    state.entry.date = dateInput.value;
    // 手改日期也立刻给提示：不是今天就标琥珀色
    const pill = dateInput.closest(".date-pill");
    const off = Boolean(dateInput.value) && dateInput.value !== state.meta!.today;
    pill?.classList.toggle("is-off", off);
    pill?.setAttribute("title", off ? "不是今天，注意别记到别的日期" : "记录日期");
    scheduleAmounts(0);
    return;
  }

  const fileInput = closest<HTMLInputElement>(event.target, "#photo-file, #photo-camera");
  if (fileInput) {
    const file = fileInput.files?.[0];
    if (file) void loadPhotoFile(file);
    fileInput.value = "";
    return;
  }

  const input = closest<HTMLInputElement | HTMLSelectElement>(event.target, "[data-uid]");
  if (!input) return;
  const row = findRow(input.dataset.uid);
  if (!row) return;

  applyRowInput(row, input.dataset.field, input.value);
  clearRowError(row);
  if (input.dataset.field === "scope") renderRows();
  scheduleAmounts(0);
});

viewEntry.addEventListener("dragover", (event) => {
  if (!state.meta) return;
  event.preventDefault();
  $("#photo-strip")?.classList.add("is-over");
});

viewEntry.addEventListener("dragleave", (event) => {
  if (closest(event.target, "#photo-strip")) $("#photo-strip")?.classList.remove("is-over");
});

viewEntry.addEventListener("drop", async (event) => {
  if (!state.meta) return;
  const file = event.dataTransfer?.files?.[0];
  if (!file) return;
  event.preventDefault();
  $("#photo-strip")?.classList.remove("is-over");
  await loadPhotoFile(file);
});

/* ---------------------------------------------------------------- 看板 */

let boardRequest = 0;
let selectedDay = "";
let editOrigin: { day: string; filters: Filters; scroll: number } | null = null;
let restoreScroll: number | null = null;

function captureEditOrigin(): void {
  editOrigin = state.tab === "board"
    ? { day: selectedDay, filters: { ...state.filters }, scroll: window.scrollY }
    : null;
}

function restoreBoardAfterEdit(): boolean {
  if (!editOrigin) return false;
  selectedDay = editOrigin.day;
  state.filters = editOrigin.filters;
  restoreScroll = editOrigin.scroll;
  editOrigin = null;
  switchTab("board");
  return true;
}

/** 当前农历年正月初一（由服务端按 ICU 中国历算出），拿不到就退回今年 1 月 1 日 */
function lunarStartDate() {
  return state.meta?.lunar?.start || "";
}

function applyQuick(quick: string) {
  const today = state.meta?.today;
  if (!today) return;
  const set = (from: string, to: string) => {
    state.filters.from = from;
    state.filters.to = to;
  };

  if (quick === "lunarYear") set(lunarStartDate() || `${today.slice(0, 4)}-01-01`, today);
  else if (quick === "today") set(today, today);
  else if (quick === "yesterday") {
    const yesterday = shiftDate(today, -1);
    set(yesterday, yesterday);
  } else if (quick === "week") set(shiftDate(today, -6), today);
  else if (quick === "month") set(`${today.slice(0, 8)}01`, today);
  else if (quick === "lastMonth") {
    const date = new Date(`${today}T12:00:00`);
    const first = new Date(date.getFullYear(), date.getMonth() - 1, 1);
    const last = new Date(date.getFullYear(), date.getMonth(), 0);
    set(ymd(first), ymd(last));
  } else set("", "");

  state.filters.quick = quick;
}

function renderBoard() {
  const meta = state.meta;
  if (!meta) return;
  if (!state.boardInitialized) {
    applyQuick("lunarYear");
    state.boardInitialized = true;
  }

  const options = (kind: DictKind, selected: string) => {
    const items = (meta.dicts[kind] || []).map((item) => item.label);
    // 字典删项后，历史记录仍可按原名称查询。不能让已生效的条件显示为“全部”。
    if (selected && !items.includes(selected)) items.unshift(selected);
    return '<option value="">全部</option>' + items.map((label) =>
      `<option value="${esc(label)}"${label === selected ? " selected" : ""}>${esc(label)}</option>`,
    ).join("");
  };

  requiredElement("#view-board").innerHTML = `
    <div class="stack">
      <div class="card card-tight">
        <form id="filter-form">
          <div class="filter-row">
            <div class="quick-dates" id="quick-dates">
              ${[
                ["lunarYear", meta.lunar ? "农历年" : "今年"],
                ["month", "本月"],
                ["lastMonth", "上月"],
                ["week", "近7天"],
                ["today", "今天"],
                ["yesterday", "昨天"],
                ["all", "全部"],
              ]
                .map(
                  ([key, label]) =>
                    `<button type="button" data-quick="${key}" class="${
                      state.filters.quick === key ? "is-active" : ""
                    }">${label}</button>`,
                )
                .join("")}
            </div>
            <label class="field"><span>开始</span><input type="date" id="f-from" value="${esc(state.filters.from)}" /></label>
            <label class="field"><span>结束</span><input type="date" id="f-to" value="${esc(state.filters.to)}" /></label>
          </div>
          <div class="filter-row filter-row-bottom">
            <label class="field"><span>表</span>
              <select id="f-scope">
                <option value="all"${state.filters.scope === "all" ? " selected" : ""}>全部</option>
                ${meta.scopes
                  .map(
                    (scope) =>
                      `<option value="${scope.key}"${state.filters.scope === scope.key ? " selected" : ""}>${esc(
                        scope.label,
                      )}</option>`,
                  )
                  .join("")}
              </select>
            </label>
            <label class="field"><span>客户</span><select id="f-customer">${options("customer", state.filters.customer)}</select></label>
            <label class="field"><span>车型</span><select id="f-model">${options("truck_model", state.filters.model)}</select></label>
            <label class="field grow"><span>搜索</span><input type="search" id="f-q" value="${esc(
              state.filters.q,
            )}" placeholder="客户 / 备注" /></label>
            <div class="btn-row">
              <button class="btn btn-primary" type="submit">查询</button>
              <button class="btn" type="button" id="export-btn" disabled>导出 CSV</button>
            </div>
          </div>
          <p id="filter-status" class="filter-status" role="status" hidden>筛选条件已修改，请查询后再操作或导出。</p>
        </form>
      </div>

      <div class="kpi-grid" id="kpi-grid"></div>
      <div id="board-body" class="stack"></div>
    </div>
  `;

  loadDashboard();
}

function readFilters(): Filters {
  const from = $<HTMLInputElement>("#f-from")?.value || "";
  const to = $<HTMLInputElement>("#f-to")?.value || "";
  const scope = $<HTMLSelectElement>("#f-scope")?.value;
  return {
    from, to, scope: isScope(scope) ? scope : "all",
    customer: $<HTMLSelectElement>("#f-customer")?.value || "",
    model: $<HTMLSelectElement>("#f-model")?.value || "",
    q: ($<HTMLInputElement>("#f-q")?.value || "").trim(),
    quick: from === state.filters.from && to === state.filters.to ? state.filters.quick : "",
  };
}

function filterParams(filters = state.filters) {
  const params = new URLSearchParams();
  for (const key of ["scope", "from", "to", "customer", "model", "q"] as const) {
    if (filters[key]) params.set(key, filters[key]);
  }
  return params.toString();
}

// 表单是待查询的条件，导出、编辑、删除只针对当前已展示的查询结果。
function syncBoardActions() {
  const draft = readFilters();
  const dirty = filterParams(draft) !== filterParams() || !requiredElement<HTMLFormElement>("#filter-form").checkValidity();
  requiredElement("#filter-status").hidden = !dirty;
  const disabled = dirty || !state.dashboard;
  requiredElement<HTMLButtonElement>("#export-btn").disabled = disabled;
  for (const button of $$("#detail-table button")) {
    if (button instanceof HTMLButtonElement) button.disabled = disabled;
  }
  for (const button of $$("#quick-dates button")) {
    button.classList.toggle("is-active", button.dataset.quick === draft.quick);
  }
  return !disabled;
}

async function loadDashboard() {
  if (state.tab !== "board" || !state.meta) return;
  const request = ++boardRequest;
  const scroll = restoreScroll;
  restoreScroll = null;
  const active = () => request === boardRequest && state.tab === "board" && state.meta;
  const grid = requiredElement("#kpi-grid");
  const body = requiredElement("#board-body");
  document.body.classList.remove("health-bad", "health-warn");
  state.dashboard = null;
  grid.innerHTML = `<div class="kpi-group"><div class="kpi-skeleton"></div></div>`.repeat(3);
  body.innerHTML = '<div class="empty" role="status">正在查询…</div>';
  syncBoardActions();

  try {
    const data = await api<DashboardData>(`/api/dashboard?${filterParams()}`);
    if (!active()) return;
    state.dashboard = data;
    const index = dayGroups(data.rows).findIndex((day) => day.key === selectedDay);
    state.page = index >= 0 ? index + 1 : 1;
    renderBoardBody();
    if (scroll !== null) requestAnimationFrame(() => {
      if (active()) window.scrollTo(0, scroll);
    });
  } catch (error) {
    if (!active()) return;
    state.dashboard = null;
    grid.innerHTML = "";
    body.innerHTML = `<div class="card"><div class="empty">查询失败，${esc(errorMessage(error))}。请重新查询。</div></div>`;
    syncBoardActions();
  }
}

function renderBoardBody() {
  const data = state.dashboard;
  if (!data) return;

  const kpi = data.kpi;
  const pump = data.scopes?.pump || { count: 0, volume: 0, amount: 0 };
  const mixer = data.scopes?.mixer || { count: 0, volume: 0, amount: 0 };
  const totalVolume = pump.volume + mixer.volume;
  const pumpShare = totalVolume > 0 ? Math.round((pump.volume / totalVolume) * 100) : 0;
  const mixerShare = totalVolume > 0 ? 100 - pumpShare : 0;

  requiredElement("#kpi-grid").innerHTML = `
    <div class="kpi-group is-accent">
      <div class="kpi-group-head">总计 <span class="kpi-range">${esc(rangeLabel())}</span></div>
      <div class="kpi-row"><span>总方量</span><b>${fmt(kpi.volume, 3)}<small>方</small></b></div>
      <div class="kpi-row"><span>记录数</span><b>${pump.count + mixer.count}<small>条</small></b></div>
      <div class="kpi-row"><span>总金额</span><b>${fmt(kpi.amount)}<small>元</small></b></div>
    </div>
    <div class="kpi-group">
      <div class="kpi-group-head">泵车</div>
      <div class="kpi-row"><span>方量</span><b>${fmt(pump.volume, 3)}<small>方</small></b></div>
      <div class="kpi-row"><span>记录数</span><b>${pump.count}<small>条</small></b></div>
      <div class="kpi-row"><span>金额</span><b>${fmt(pump.amount)}<small>元</small></b></div>
      <div class="share-bar" title="方量占比 ${pumpShare}%"><span style="width:${pumpShare}%"></span></div>
    </div>
    <div class="kpi-group">
      <div class="kpi-group-head">搅拌车</div>
      <div class="kpi-row"><span>方量</span><b>${fmt(mixer.volume, 3)}<small>方</small></b></div>
      <div class="kpi-row"><span>记录数</span><b>${mixer.count}<small>条</small></b></div>
      <div class="kpi-row"><span>金额</span><b>${fmt(mixer.amount)}<small>元</small></b></div>
      <div class="share-bar" title="方量占比 ${mixerShare}%"><span class="is-mixer" style="width:${mixerShare}%"></span></div>
    </div>
  `;

  const notices = [];
  if (!data.priceConfigured) {
    notices.push("公式用到了「单价」，但单价表里还没有正数价格，金额可能全是 0（配置 → 单价表）。");
  }
  if (kpi.missingPrices > 0) {
    notices.push(`有 ${kpi.missingPrices} 条记录没有匹配到单价（已按 0 计算）。`);
  }
  if (kpi.amountErrors > 0) {
    notices.push(`有 ${kpi.amountErrors} 条记录的金额公式计算失败，请检查公式或数据。`);
  }

  // 数据健康用背景色表达：红=公式有错，黄=缺单价，正常则用默认底色
  const health = kpi.amountErrors > 0 ? "bad" : kpi.missingPrices > 0 ? "warn" : "";
  document.body.classList.toggle("health-bad", health === "bad");
  document.body.classList.toggle("health-warn", health === "warn");

  requiredElement("#board-body").innerHTML = `
    ${notices
      .map((text) => `<div class="card card-tight"><div class="notice"><div class="notice-body">${esc(text)}</div></div></div>`)
      .join("")}

    <div class="card card-tight">
      <div class="card-head">
        <div>
          <h2 class="card-title">明细</h2>
          <p class="card-desc" id="detail-desc">按天翻页</p>
        </div>
        <div class="spacer"></div>
        <div class="day-nav" id="day-nav"></div>
      </div>
      <div id="detail-table"></div>
    </div>

    <div class="card" id="trend-card">
      <div class="card-head">
        <div><h2 class="card-title">出车趋势</h2></div>
        <div class="spacer"></div>
        <div class="segmented" id="chart-metric">
          ${[
            ["volume", "方量"],
            ["amount", "金额"],
          ]
            .map(
              ([key, label]) =>
                `<button type="button" data-metric="${key}" class="${
                  state.chartMetric === key ? "is-active" : ""
                }">${label}</button>`,
            )
            .join("")}
        </div>
      </div>
      <div id="chart"></div>
    </div>

    <div class="card">
      <div class="card-head">
        <div><h2 class="card-title">分组汇总</h2><p class="card-desc">统计筛选范围内的全部记录</p></div>
        <div class="spacer"></div>
        <div class="segmented" id="group-tabs">
          ${BOARD_GROUPS
            .map(
              ([key, label]) =>
                `<button type="button" data-group="${key}" class="${state.groupBy === key ? "is-active" : ""}">${label}</button>`,
            )
            .join("")}
        </div>
      </div>
      <div id="group-table"></div>
    </div>
  `;

  renderChart();
  renderGroupTable();
  renderDetailTable();
}

function rangeLabel() {
  const { from, to, quick } = state.filters;
  const lunar = state.meta?.lunar;
  if (!from && !to) return "全部时间";
  if (quick === "lunarYear" && lunar) {
    return `${lunar.label}（${lunar.zodiac}）· ${from} 起`; // 例如「农历丙午年（马）· 2026-02-17 起」
  }
  if (from === to) return from;
  return `${from || "不限起始"} ~ ${to || "不限结束"}`;
}

function renderChart() {
  const wrap = $("#chart");
  if (!wrap) return;

  const rows = (state.dashboard?.groups?.date || []).filter((row) => row.key !== "未填日期")
    .sort((a, b) => a.key.localeCompare(b.key));
  requiredElement("#trend-card").hidden = rows.length < 2;
  if (rows.length < 2) {
    wrap.innerHTML = "";
    return;
  }

  const spanDays = (Date.parse(rows[rows.length - 1].key) - Date.parse(rows[0].key)) / 86400000;
  const byMonth = spanDays > 62;
  const periods = byMonth ? monthBuckets(rows) : rows;
  const list = periods.slice(byMonth ? -12 : -16);
  const unit = byMonth ? "个出车月" : "个出车日";
  const coverage = periods.length > list.length
    ? `共 ${periods.length} ${unit}，仅显示最近 ${list.length} ${unit}`
    : `共 ${list.length} ${unit}`;

  const metric = state.chartMetric;
  const pick = (row: GroupTotals) => (metric === "amount" ? row.amount : row.volume);
  const max = Math.max(...list.map(pick), 1);
  const acrossYears = list[0].key.slice(0, 4) !== list[list.length - 1].key.slice(0, 4);
  const label = (row: GroupTotals) => byMonth
    ? (acrossYears ? row.key.slice(2) : `${Number(row.key.slice(5, 7))}月`)
    : row.key.slice(5);

  wrap.innerHTML = `
    <div class="chart-caption">${byMonth ? "按月" : "按日"}${metric === "amount" ? "金额" : "方量"} · ${coverage}</div>
    <div class="chart-bars" tabindex="0" role="region" aria-label="出车趋势，可横向滚动查看">
      ${list
        .map((row) => {
          const height = Math.max(0, (pick(row) / max) * 100);
          return `<div class="chart-col" title="${esc(row.key)}：${fmt(row.volume, 3)} 方 · ${fmt(row.amount)} 元">
            <span class="chart-value">${metric === "amount" ? fmt(row.amount) : fmt(row.volume, 3)}</span>
            <span class="chart-bar" style="height:${height.toFixed(1)}%"></span>
            <span class="chart-x">${esc(label(row))}</span>
          </div>`;
        })
        .join("")}
    </div>
  `;
  const bars = requiredElement(".chart-bars", wrap);
  bars.scrollLeft = bars.scrollWidth;
}

function monthBuckets(rows: GroupTotals[]) {
  const buckets = new Map<string, GroupTotals>();
  for (const row of rows) {
    const key = row.key.slice(0, 7);
    const current = buckets.get(key) || { key, count: 0, volume: 0, amount: 0 };
    current.count += row.count;
    current.volume += row.volume;
    current.amount += row.amount;
    buckets.set(key, current);
  }
  return [...buckets.values()];
}

function renderGroupTable() {
  const data = state.dashboard;
  if (!data) return;
  const rows = data.groups[state.groupBy] || [];
  const totalAmount = rows.reduce((sum, row) => sum + row.amount, 0) || 1;

  requiredElement("#group-table").innerHTML = rows.length
    ? `<div class="table-wrap list-table-wrap">
        <table class="table">
          <thead><tr><th>名称</th><th class="num">记录数</th><th class="num">方量</th><th class="num">金额</th><th>金额占比</th></tr></thead>
          <tbody>
            ${rows
              .map((row) => {
                const percent = (row.amount / totalAmount) * 100;
                return `
              <tr>
                <td class="strong">${esc(row.key) || "—"}</td>
                <td class="num">${row.count}</td>
                <td class="num">${fmt(row.volume, 3)}</td>
                <td class="num strong">${fmt(row.amount)}</td>
                <td>
                  <div class="share">
                    <div class="bar"><span style="width:${Math.max(0, percent).toFixed(1)}%"></span></div>
                    <span class="pct">${percent.toFixed(1)}%</span>
                  </div>
                </td>
              </tr>`;
              })
              .join("")}
          </tbody>
        </table>
      </div>
      <div class="mob-list">
        ${rows
          .map((row) => {
            const percent = (row.amount / totalAmount) * 100;
            return `
          <div class="mob-row">
            <div class="mob-title"><b>${esc(row.key) || "—"}</b></div>
            <div class="mob-side"><span class="mob-amount">${fmt(row.amount)}<small>元</small></span></div>
            <div class="mob-sub">${row.count} 条 · ${fmt(row.volume, 3)} 方</div>
            <div class="mob-bar">
              <div class="share">
                <div class="bar"><span style="width:${Math.max(0, percent).toFixed(1)}%"></span></div>
                <span class="pct">${percent.toFixed(1)}%</span>
              </div>
            </div>
          </div>`;
          })
          .join("")}
      </div>`
    : `<div class="empty">当前筛选条件下没有数据</div>`;
}

type DayGroup = { key: string; rows: DecoratedRecord[] };

function dayGroups(rows: DecoratedRecord[]) {
  const groups = new Map<string, DayGroup>();
  for (const row of rows) {
    const key = row.entry_date || "";
    if (!groups.has(key)) groups.set(key, { key: key || "未填日期", rows: [] });
    groups.get(key)!.rows.push(row);
  }
  return [...groups.keys()].sort().reverse().map((key) => groups.get(key)!);
}

function renderDetailTable() {
  const data = state.dashboard;
  if (!data) return;
  const days = dayGroups(data.rows || []);
  const totalPages = Math.max(1, days.length);
  if (state.page > totalPages) state.page = totalPages;
  if (state.page < 1) state.page = 1;

  const day = days[state.page - 1];
  selectedDay = day?.key || "";
  const slice = day ? day.rows : [];
  const totalCount = (data.rows || []).length;

  const desc = $("#detail-desc");
  if (desc) {
    if (!days.length) {
      desc.innerHTML = "当前筛选条件下没有数据";
    } else {
      const dayVolume = slice.reduce((sum, row) => sum + (Number(row.volume) || 0), 0);
      const dayAmount = slice.reduce((sum, row) => sum + (Number(row.amount) || 0), 0);
      desc.innerHTML = `<b>${esc(day.key)}</b> · ${slice.length} 条 · ${fmt(dayVolume, 3)} 方 · ${fmt(
        dayAmount,
      )} 元 <span class="muted">（第 ${state.page} / ${days.length} 天，共 ${totalCount} 条）</span>`;
    }
  }

  requiredElement("#detail-table").innerHTML = slice.length
    ? `<div class="table-wrap list-table-wrap">
        <table class="table">
          <thead><tr>
            <th>表</th><th>车型</th><th>客户名称</th><th class="num">方量</th>
            <th class="num">金额</th><th>备注</th><th class="num col-actions">操作</th>
          </tr></thead>
          <tbody>
            ${slice
              .map(
                (row) => `
              <tr>
                <td><span class="badge badge-${row.scope === "pump" ? "pump" : "mixer"}">${esc(row.scope_label)}</span></td>
                <td>${esc(row.truck_model) || "—"}</td>
                <td class="strong">${esc(row.customer_name)}</td>
                <td class="num">${fmt(row.volume, 3)}</td>
                <td class="num strong">${
                  row.amount_error ? '<span class="badge badge-danger">公式错误</span>' : fmt(row.amount)
                }${row.amount_source === "manual" ? ' <span class="badge badge-warn">手动</span>' : ""}</td>
                <td class="wrap muted detail-remark">${esc(row.remark) || "—"}</td>
                <td class="col-actions">
                  <div class="row-actions">
                    <button class="btn btn-sm" type="button" data-edit="${row.id}">编辑</button>
                    <button class="btn btn-sm btn-danger" type="button" data-delete="${row.id}">删除</button>
                  </div>
                </td>
              </tr>`,
              )
              .join("")}
          </tbody>
        </table>
      </div>
      <div class="mob-list">
        ${slice
          .map(
            (row) => `
          <div class="mob-row">
            <div class="mob-title"><b>${esc(row.customer_name)}</b><span class="badge badge-${
              row.scope === "pump" ? "pump" : "mixer"
            }">${esc(row.scope_label)}</span>${
              row.truck_model ? `<span class="badge">${esc(row.truck_model)}</span>` : ""
            }</div>
            <div class="mob-side"><span class="mob-amount">${
              row.amount_error ? "公式错误" : `${fmt(row.amount)}<small>元</small>`
            }</span></div>
            <div class="mob-sub">${fmt(row.volume, 3)} 方${row.amount_source === "manual" ? ' <span class="badge badge-warn">手动</span>' : ""}</div>
            <div class="mob-actions">
              <button class="btn btn-sm" type="button" data-edit="${row.id}">编辑</button>
              <button class="btn btn-sm btn-danger" type="button" data-delete="${row.id}">删除</button>
            </div>
            ${row.remark ? `<div class="mob-remark">${esc(row.remark)}</div>` : ""}
          </div>`,
          )
          .join("")}
      </div>`
    : `<div class="empty">当前筛选条件下没有数据</div>`;

  const nav = $("#day-nav");
  if (nav) {
    nav.innerHTML = days.length ? `
      <select id="day-jump" class="day-jump" aria-label="定位出车日期">
        ${days.map(({ key }) =>
          `<option value="${esc(key)}"${key === selectedDay ? " selected" : ""}>${esc(key)}</option>`
        ).join("")}
      </select>
      <button class="btn btn-sm" type="button" data-page="prev" ${state.page >= totalPages ? "disabled" : ""}>上一出车日</button>
      <button class="btn btn-sm" type="button" data-page="today" ${day.key === state.meta?.today ? "disabled" : ""}>今天</button>
      <button class="btn btn-sm" type="button" data-page="next" ${state.page <= 1 ? "disabled" : ""}>下一出车日</button>
    ` : "";
  }
  syncBoardActions();
}

/* ---------------------------------------------------------------- 看板事件 */

const viewBoard = requiredElement("#view-board");

function jumpToDay(key: string) {
  const index = dayGroups(state.dashboard?.rows || []).findIndex((day) => day.key === key);
  if (index < 0) {
    toast("今天没有符合当前筛选条件的记录");
    return;
  }
  state.page = index + 1;
  renderDetailTable();
}

viewBoard.addEventListener("input", (event) => {
  if (closest(event.target, "#filter-form")) syncBoardActions();
});

viewBoard.addEventListener("change", (event) => {
  const jump = closest<HTMLSelectElement>(event.target, "#day-jump");
  if (jump) return jumpToDay(jump.value);
  if (closest(event.target, "#filter-form")) syncBoardActions();
});

viewBoard.addEventListener("click", async (event) => {
  const quick = closest(event.target, "[data-quick]")?.dataset.quick;
  if (quick) {
    state.filters = readFilters();
    applyQuick(quick);
    renderBoard();
    return;
  }

  const groupKey = closest(event.target, "[data-group]")?.dataset.group;
  const group = BOARD_GROUPS.find(([key]) => key === groupKey)?.[0];
  if (group) {
    state.groupBy = group;
    $$("#group-tabs button").forEach((button) => button.classList.toggle("is-active", button.dataset.group === group));
    renderGroupTable();
    return;
  }

  const metric = closest(event.target, "[data-metric]")?.dataset.metric;
  if (metric === "amount" || metric === "volume") {
    state.chartMetric = metric;
    $$("#chart-metric button").forEach((button) => button.classList.toggle("is-active", button.dataset.metric === metric));
    renderChart();
    return;
  }

  if (closest(event.target, "#export-btn")) {
    if (!syncBoardActions()) return;
    window.location.href = `/api/export.csv?${filterParams()}`;
    return;
  }

  const page = closest(event.target, "[data-page]")?.dataset.page;
  if (page) {
    if (page === "today") return jumpToDay(state.meta?.today || "");
    // 出车日按新到旧排列，“上一出车日”指更早的日期。
    state.page += page === "prev" ? 1 : -1;
    renderDetailTable();
    return;
  }

  const editId = closest(event.target, "#detail-table [data-edit]")?.dataset.edit;
  if (editId) {
    if (!syncBoardActions()) return;
    const record = state.dashboard?.rows.find((row) => row.id === Number(editId));
    if (record) loadRecordIntoEntry(record);
    return;
  }

  const deleteId = closest(event.target, "#detail-table [data-delete]")?.dataset.delete;
  if (deleteId && syncBoardActions()) {
    await deleteRecord(Number(deleteId), async () => {
      if (state.tab !== "board") return;
      const days = dayGroups(state.dashboard?.rows || []);
      const current = days[state.page - 1];
      // 当天最后一条被删时，优先回到相邻的更早一天。
      if (current?.rows.length === 1 && current.rows[0].id === Number(deleteId)) {
        selectedDay = (days[state.page] || days[state.page - 2])?.key || "";
      }
      restoreScroll = window.scrollY;
      await loadDashboard();
    });
  }
});

viewBoard.addEventListener("submit", (event) => {
  if (!closest(event.target, "#filter-form")) return;
  event.preventDefault();
  const filters = readFilters();
  if (filters.from && filters.to && filters.from > filters.to) {
    toast("开始日期不能晚于结束日期", true);
    $("#f-from")?.focus();
    return;
  }
  state.filters = filters;
  loadDashboard();
});

/* ---------------------------------------------------------------- 配置页 */

function customerOptions(selected: string) {
  const items = state.meta?.dicts.customer || [];
  return [`<option value=""${selected ? "" : " selected"}>（空）</option>`]
    .concat(
      items.map(
        (item) => `<option value="${esc(item.label)}"${item.label === selected ? " selected" : ""}>${esc(item.label)}</option>`,
      ),
    )
    .join("");
}

function modelOptions(selected: string) {
  const items = state.meta?.dicts.truck_model || [];
  return [`<option value=""${selected ? "" : " selected"}>（空）</option>`]
    .concat(
      items.map(
        (item) => `<option value="${esc(item.label)}"${item.label === selected ? " selected" : ""}>${esc(item.label)}</option>`,
      ),
    )
    .join("");
}

function previewSample(scopeKey: Scope): PreviewSample {
  if (!state.preview[scopeKey]) {
    const customers = state.meta?.dicts.customer || [];
    const preferred = customers.find((item) => item.label === "蒲发混凝土") || customers[0];
    state.preview[scopeKey] = {
      customer: preferred?.label || "",
      model: (state.meta?.dicts.truck_model || [])[0]?.label || "",
      date: state.meta?.today || "",
    };
  }
  return state.preview[scopeKey];
}

let configSection = "names";
function selectConfigSection(section: string) {
  configSection = section;
  for (const node of $$("#view-config [data-settings]")) {
    node.hidden = node.dataset.settings !== section;
  }
  for (const node of $$("#view-config [data-open-settings]")) {
    const active = node.dataset.openSettings === section;
    node.classList.toggle("is-active", active);
    node.setAttribute("aria-pressed", String(active));
  }
  for (const { key } of state.meta?.scopes || []) {
    if (section === "rules") schedulePreview(key, 0);
    else cancelPreview(key);
  }
}

function renderConfig() {
  const meta = state.meta;
  if (!meta) return;
  const usesPrice = Boolean(meta.usesPrice);

  requiredElement("#view-config").innerHTML = `
    <div class="stack">
      <nav class="segmented settings-nav" aria-label="设置分类">
        <button type="button" data-open-settings="names">客户与车型</button>
        <button type="button" data-open-settings="rules">计价规则</button>
        <button type="button" data-open-settings="prices">单价表</button>
      </nav>
      <div class="card" data-settings="rules" hidden>
        <div class="card-head">
          <div>
            <h2 class="card-title">计价规则</h2>
            <p class="card-desc">先试算再保存。更改金额公式会重算按公式计价的历史记录，手动金额不变。</p>
          </div>
          <div class="spacer"></div>
        </div>
        <div class="rule-grid">${meta.scopes.map((scope) => ruleCardHtml(scope, meta)).join("")}</div>
      </div>

      <div class="card" data-settings="names">
        <div class="card-head">
          <div><h2 class="card-title">客户与车型</h2><p class="card-desc">新名称会在录入后自动收录。移除候选项不会删除历史账目。</p></div>
        </div>
        <div class="config-grid" id="dict-grid">
          ${Object.keys(meta.dictKinds).filter(isDictKind).map((kind) => dictColumnHtml(kind, meta)).join("")}
        </div>
      </div>

      <div class="card" data-settings="prices" hidden>
        <div class="card-head">
          <div><h2 class="card-title">单价表</h2>
          <p class="card-desc">${usesPrice ? "公式按客户和车型匹配价格。修改单价可能影响历史金额。" : "当前公式未使用单价表。只有公式引用单价时，这里的设置才会生效。"}</p></div>
        </div>
        <div>
          <form id="price-form">
            <div class="form-grid">
              <label class="field"><span>表</span>
                <select id="p-scope">
                  ${meta.scopes.map((scope) => `<option value="${scope.key}">${esc(scope.label)}</option>`).join("")}
                </select>
              </label>
              <label class="field"><span>客户名称</span>
                <input id="p-customer" type="text" data-dict="customer" placeholder="* = 任意客户" value="*" />
              </label>
              <label class="field"><span>车型</span>
                <input id="p-model" type="text" data-dict="truck_model" placeholder="* = 任意车型" value="*" />
              </label>
              <label class="field"><span>单价（元/方）</span><input id="p-price" type="number" required step="0.01" min="0" inputmode="decimal" placeholder="请输入单价" /></label>
              <label class="field span-2"><span>备注</span><input id="p-note" type="text" placeholder="例如：2026 年 11 月起执行" /></label>
            </div>
            <div class="form-actions">
              <button class="btn btn-primary btn-sm" type="submit">保存单价</button>
              <span class="hint">匹配顺序：客户+车型 → 客户 → 车型 → 全局（*）</span>
            </div>
          </form>
          <div id="price-table" style="margin-top:14px"></div>
        </div>
      </div>
    </div>
  `;

  renderPriceTable();
  selectConfigSection(configSection);
}

function ruleCardHtml(scope: ScopeDefinition, meta: MetaData) {
  const formula = meta.formulas[scope.key] || {
    volume_formula: "",
    amount_formula: "",
    amount_decimals: 2,
  };
  const sample = previewSample(scope.key);

  return `
    <div class="rule-card" data-scope="${scope.key}">
      <div class="rule-head">
        <span class="badge badge-${scope.key}">${esc(scope.label)}</span>
        <span class="rule-saved mono" data-saved="${scope.key}" title="当前生效的金额公式">${esc(
          formula.amount_formula,
        )}</span>
      </div>

      <label class="field">
        <span>金额公式</span>
        <input class="formula-input" data-formula="amount_formula" data-scope-input="${scope.key}" value="${esc(
          formula.amount_formula,
        )}" spellcheck="false" autocomplete="off" />
      </label>

      <div class="vars" data-vars="${scope.key}">
        ${meta.variables
          .map((name) => `<button class="var-chip" type="button" data-var="${esc(name)}">${esc(name)}</button>`)
          .join("")}
      </div>

      <details class="rule-extra">
        <summary>方量公式 / 小数位 / 可用函数</summary>
        <div class="formula-row">
          <span>方量公式</span>
          <input class="formula-input" data-formula="volume_formula" value="${esc(formula.volume_formula)}" spellcheck="false" autocomplete="off" />
        </div>
        <div class="formula-row">
          <span>金额小数位</span>
          <select data-formula="amount_decimals">
            ${[0, 1, 2, 3, 4]
              .map((n) => `<option value="${n}"${Number(formula.amount_decimals) === n ? " selected" : ""}>${n} 位</option>`)
              .join("")}
          </select>
        </div>
        <div class="func-list">
          ${meta.functions.map((fn) => `<div><code>${esc(fn.syntax)}</code><span>${esc(fn.description)}</span></div>`).join("")}
        </div>
      </details>

      <div class="rule-preview">
        <div class="preview-controls">
          <label class="field"><span>试算客户</span>
            <select data-preview="customer" data-preview-scope="${scope.key}">${customerOptions(sample.customer)}</select>
          </label>
          <label class="field"><span>车型</span>
            <select data-preview="model" data-preview-scope="${scope.key}">${modelOptions(sample.model)}</select>
          </label>
          <label class="field"><span>日期</span>
            <input type="date" data-preview="date" data-preview-scope="${scope.key}" value="${esc(sample.date)}" />
          </label>
        </div>
        <div class="preview-result" data-preview="${scope.key}"><div class="empty">试算中…</div></div>
      </div>

      <div class="form-actions">
        <button class="btn btn-primary btn-sm" type="button" data-save-formula="${scope.key}">保存规则</button>
        <button class="btn btn-sm" type="button" data-reset-formula="${scope.key}">恢复默认</button>
        <span class="spacer"></span>
        <span class="hint">金额保留 ${formula.amount_decimals} 位小数</span>
      </div>
    </div>
  `;
}

function dictColumnHtml(kind: DictKind, meta: MetaData) {
  const label = meta.dictKinds[kind]?.label || kind;
  const items = meta.dicts[kind] || [];

  return `
    <div class="dict-column" data-kind="${kind}">
      <h3 class="section-title">${esc(label)}<span class="badge">${items.length}</span></h3>
      ${items.length > 8 ? `<input type="search" data-find-dict placeholder="查找${esc(label)}" aria-label="查找${esc(label)}" />` : ""}
      <div class="chip-list">
        ${
          items
            .map(
              (item) =>
                `<span class="chip">${esc(item.label)}<button type="button" data-del-dict="${item.id}" aria-label="移除${esc(item.label)}" title="移除">×</button></span>`,
            )
            .join("") || `<span class="hint">还没有选项</span>`
        }
      </div>
      <div class="inline-add">
        <input type="text" id="new-${kind}" placeholder="新增${esc(label)}" />
        <button class="btn btn-sm" type="button" data-add-dict="${kind}">添加</button>
      </div>
    </div>
  `;
}

const PREVIEW_VOLUMES = [8, 10, 20, 30, 40, 88];
const previewTimers = new Map<Scope, number>();
const previewVersions: Record<Scope, number> = { pump: 0, mixer: 0 };

function cancelPreview(scopeKey: Scope) {
  window.clearTimeout(previewTimers.get(scopeKey));
  previewVersions[scopeKey]++;
}

function schedulePreview(scopeKey: Scope, delay = 450) {
  cancelPreview(scopeKey);
  previewTimers.set(
    scopeKey,
    window.setTimeout(() => void computePreview(scopeKey), delay),
  );
}

async function computePreview(scopeKey: Scope) {
  cancelPreview(scopeKey);
  const version = previewVersions[scopeKey];
  // 用 .rule-card 限定：录入页的「泵车/搅拌车」按钮也带 data-scope
  const card = $(".rule-card" + `[data-scope="${scopeKey}"]`);
  const target = $(`.preview-result[data-preview="${scopeKey}"]`);
  if (!card || !target) return;

  const expression = requiredElement<HTMLInputElement>('[data-formula="amount_formula"]', card).value.trim() || "0";
  const sample = previewSample(scopeKey);
  const body = {
    scope: scopeKey,
    expression,
    entry_date: sample.date,
    customer_name: sample.customer,
    truck_model: sample.model,
    remark: "",
  };

  const results: { volume: number; amount: number | null; error: string }[] = [];
  for (const volume of PREVIEW_VOLUMES) {
    if (version !== previewVersions[scopeKey] || !target.isConnected || state.tab !== "config") return;
    try {
      const result = await api<EvaluationData>("/api/evaluate", { method: "POST", body: { ...body, volume } });
      results.push({ volume, amount: result.ok ? Number(result.value) : null, error: result.ok ? "" : result.error });
    } catch (error) {
      results.push({ volume, amount: null, error: errorMessage(error) });
    }
  }

  if (version !== previewVersions[scopeKey] || !target.isConnected) return;
  const amounts = results.map((item) => item.amount).filter((amount) => amount !== null);
  if (!amounts.length) {
    target.innerHTML = `<div class="empty">${esc(results[0]?.error || "公式无法计算")}</div>`;
    return;
  }

  const max = Math.max(...amounts, 1);

  target.innerHTML = `
    <table class="mini-table">
      <thead><tr><th class="num">方量</th><th class="num">金额</th><th></th></tr></thead>
      <tbody>
        ${results
          .map(
            (item) => `
          <tr>
            <td class="num">${item.volume}</td>
            <td class="num strong">${
              item.amount === null ? `<span class="badge badge-danger">错误</span>` : fmt(item.amount)
            }</td>
            <td class="mini-bar-col"><div class="bar"><span style="width:${
              item.amount === null ? 0 : Math.max(3, (item.amount / max) * 100).toFixed(1)
            }%"></span></div></td>
          </tr>`,
          )
          .join("")}
      </tbody>
    </table>
    <p class="hint preview-note">按「${esc(sample.customer || "空客户")} / ${esc(sample.model || "空车型")} / ${esc(
      sample.date,
    )}」试算</p>
  `;
}

function renderPriceTable() {
  const wrap = $("#price-table");
  const prices = state.meta?.prices;
  if (!wrap || !prices) return;

  wrap.innerHTML = prices.length
    ? `<div class="table-wrap">
        <table class="table">
          <thead><tr><th>表</th><th>客户名称</th><th>车型</th><th class="num">单价</th><th>备注</th><th class="num">操作</th></tr></thead>
          <tbody>
            ${prices
              .map(
                (price) => `
              <tr>
                <td>${price.scope === "pump" ? "泵车" : "搅拌车"}</td>
                <td>${esc(price.customer_name)}</td>
                <td>${esc(price.truck_model)}</td>
                <td class="num strong">${fmt(price.price)}</td>
                <td class="muted">${esc(price.note) || "—"}</td>
                <td><div class="row-actions"><button class="btn btn-sm btn-danger" type="button" data-del-price="${price.id}">删除</button></div></td>
              </tr>`,
              )
              .join("")}
          </tbody>
        </table>
      </div>`
    : `<div class="empty">还没有单价</div>`;
}

/* ---------------------------------------------------------------- 配置页事件 */

const viewConfig = requiredElement("#view-config");
let lastFormulaInput: HTMLInputElement | null = null;

viewConfig.addEventListener("click", async (event) => {
  const section = closest(event.target, "[data-open-settings]")?.dataset.openSettings;
  if (section) return selectConfigSection(section);
  const addKind = closest(event.target, "[data-add-dict]")?.dataset.addDict;
  if (isDictKind(addKind)) {
    const input = $<HTMLInputElement>(`#new-${addKind}`);
    const label = (input?.value || "").trim();
    if (!label) return toast("请输入名称", true);
    try {
      await api("/api/dicts", { method: "POST", body: { kind: addKind, scope: "both", label } });
      toast("已添加");
      await refreshDicts(addKind);
    } catch (error) {
      toast(errorMessage(error), true);
    }
    return;
  }

  const delId = closest(event.target, "[data-del-dict]")?.dataset.delDict;
  if (delId) {
    if (!window.confirm("删除这个选项？已录入的记录不受影响。")) return;
    const column = closest(event.target, ".dict-column");
    const kind = column?.dataset.kind;
    try {
      await api(`/api/dicts/${delId}`, { method: "DELETE" });
      toast("已删除");
      if (isDictKind(kind)) await refreshDicts(kind);
    } catch (error) {
      toast(errorMessage(error), true);
    }
    return;
  }

  const saveScope = closest(event.target, "[data-save-formula]")?.dataset.saveFormula;
  if (isScope(saveScope)) {
    const card = $(`.rule-card[data-scope="${saveScope}"]`);
    if (!card) return;
    const body = {
      scope: saveScope,
      volume_formula: requiredElement<HTMLInputElement>('[data-formula="volume_formula"]', card).value.trim(),
      amount_formula: requiredElement<HTMLInputElement>('[data-formula="amount_formula"]', card).value.trim(),
      amount_decimals: Number(requiredElement<HTMLSelectElement>('[data-formula="amount_decimals"]', card).value),
    };
    try {
      const previous = state.meta?.formulas[saveScope];
      const changed = previous?.amount_formula !== body.amount_formula || previous?.amount_decimals !== body.amount_decimals;
      if (changed && !window.confirm(`保存后，${scopeDef(saveScope).label}按公式计价的历史金额也会重算。确认保存？`)) return;
      await api("/api/formulas", { method: "PUT", body });
      state.meta = await api<MetaData>("/api/meta");
      const saved = $(`[data-saved="${saveScope}"]`);
      if (saved) saved.textContent = state.meta.formulas[saveScope].amount_formula;
      toast("规则已保存");
      computePreview(saveScope);
    } catch (error) {
      toast(errorMessage(error), true);
    }
    return;
  }

  const resetScope = closest(event.target, "[data-reset-formula]")?.dataset.resetFormula;
  if (isScope(resetScope)) {
    const defaults = state.meta?.formulaDefaults?.[resetScope];
    if (!defaults) return toast("没有默认公式", true);
    const card = $(`.rule-card[data-scope="${resetScope}"]`);
    if (!card) return;
    requiredElement<HTMLInputElement>('[data-formula="amount_formula"]', card).value = defaults.amount_formula;
    requiredElement<HTMLInputElement>('[data-formula="volume_formula"]', card).value = defaults.volume_formula;
    requiredElement<HTMLSelectElement>('[data-formula="amount_decimals"]', card).value = String(defaults.amount_decimals ?? 2);
    computePreview(resetScope);
    toast("已填入默认公式，记得点保存");
    return;
  }

  const varName = closest(event.target, "[data-var]")?.dataset.var;
  if (varName) {
    const card = closest(event.target, "[data-scope]");
    if (!card) return;
    const fallback = requiredElement<HTMLInputElement>('[data-formula="amount_formula"]', card);
    const focused = lastFormulaInput && card.contains(lastFormulaInput) ? lastFormulaInput : fallback;
    insertAtCursor(focused, varName);
    if (isScope(card.dataset.scope)) schedulePreview(card.dataset.scope, 200);
    return;
  }

  const delPrice = closest(event.target, "[data-del-price]")?.dataset.delPrice;
  if (delPrice) {
    if (!window.confirm("删除这条单价？")) return;
    try {
      await api(`/api/prices/${delPrice}`, { method: "DELETE" });
      toast("已删除");
      state.meta = await api<MetaData>("/api/meta");
      renderPriceTable();
    } catch (error) {
      toast(errorMessage(error), true);
    }
  }
});

viewConfig.addEventListener("input", (event) => {
  const search = closest<HTMLInputElement>(event.target, "[data-find-dict]");
  const column = search?.closest<HTMLElement>(".dict-column");
  if (search && column) {
    const query = search.value.trim().toLowerCase();
    const chips = Array.from(column.querySelectorAll<HTMLElement>(".chip"));
    for (const chip of chips) {
      chip.hidden = !(chip.firstChild?.textContent || "").toLowerCase().includes(query);
    }
    const count = chips.filter(chip => !chip.hidden).length;
    requiredElement(".badge", column).textContent = query ? `${count} / ${chips.length}` : String(count);
    return;
  }
  const input = closest(event.target, "[data-formula]");
  if (!input) return;
  const scope = input.closest<HTMLElement>("[data-scope]")?.dataset.scope;
  if (input.dataset.formula === "amount_formula" && isScope(scope)) schedulePreview(scope);
});

viewConfig.addEventListener("focusin", (event) => {
  const input = closest(event.target, "[data-formula]");
  if (input instanceof HTMLInputElement) lastFormulaInput = input;
});

viewConfig.addEventListener("change", (event) => {
  const control = closest<HTMLInputElement | HTMLSelectElement>(event.target, "[data-preview]");
  if (!control) return;
  const scopeKey = control.dataset.previewScope;
  const field = control.dataset.preview;
  if (!isScope(scopeKey) || (field !== "customer" && field !== "model" && field !== "date")) return;
  const sample = previewSample(scopeKey);
  sample[field] = control.value;
  computePreview(scopeKey);
});

viewConfig.addEventListener("submit", async (event) => {
  if (!closest(event.target, "#price-form")) return;
  event.preventDefault();

  const priceText = requiredElement<HTMLInputElement>("#p-price").value.trim();
  if (!priceText) return toast("请填写单价，免收时请输入 0", true);
  const body = {
    scope: requiredElement<HTMLSelectElement>("#p-scope").value,
    customer_name: requiredElement<HTMLInputElement>("#p-customer").value.trim() || "*",
    truck_model: requiredElement<HTMLInputElement>("#p-model").value.trim() || "*",
    price: Number(priceText),
    note: requiredElement<HTMLInputElement>("#p-note").value.trim(),
  };
  if (!Number.isFinite(body.price) || body.price < 0) return toast("单价必须是不小于 0 的数字", true);
  const globalPrice = body.customer_name === "*" && body.truck_model === "*";
  if (globalPrice || body.price === 0) {
    const target = globalPrice ? "全部客户的默认单价" : body.customer_name + " / " + body.truck_model;
    if (!window.confirm(`确认将${body.scope === "pump" ? "泵车" : "搅拌车"}的${target}设为 ${body.price} 元/方？`)) return;
  }

  try {
    await api("/api/prices", { method: "POST", body });
    toast("单价已保存");
    requiredElement<HTMLInputElement>("#p-price").value = "";
    requiredElement<HTMLInputElement>("#p-note").value = "";
    state.meta = await api<MetaData>("/api/meta");
    renderPriceTable();
  } catch (error) {
    toast(errorMessage(error), true);
  }
});

async function refreshDicts(kind: DictKind) {
  state.meta = await api<MetaData>("/api/meta");
  const column = $(`.dict-column[data-kind="${kind}"]`);
  if (column) column.outerHTML = dictColumnHtml(kind, state.meta);
}

function insertAtCursor(input: HTMLInputElement, text: string) {
  const start = input.selectionStart ?? input.value.length;
  const end = input.selectionEnd ?? input.value.length;
  input.value = `${input.value.slice(0, start)}${text}${input.value.slice(end)}`;
  input.focus();
  input.selectionStart = input.selectionEnd = start + text.length;
}

/* ---------------------------------------------------------------- 启动 */

boot().catch((error) => {
  console.error(error);
  toast(errorMessage(error) || "初始化失败", true);
});
