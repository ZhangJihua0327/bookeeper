/* Bookeeper 前端：原生 DOM，无第三方运行时依赖。 */

import { mountAccounts } from "./accounts.js";
import { mountPricing } from "./pricing.js";
import type {
  DashboardData, DecoratedRecord, DictKind, DictOption, GroupBy, GroupTotals, MetaData,
  RecordFilters, RecordInput, RecordsData, Scope, ScopeDefinition, SessionData,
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
type BatchLine = {
  id?: number;
  expected_record?: RecordInput;
  scope: Scope;
  entry_date: string;
  customer_name: string;
  truck_model: string;
  volume?: number;
  remark: string;
  amount_override?: number;
  expected_volume: number;
  expected_amount: number;
};
type Batch = { request_id: string; rows: BatchLine[] };
type Filters = Required<Omit<RecordFilters, "limit">> & { quick: string };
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
  autoDetail?: string;
  quoteInput?: string;
  autoVolume: number | null;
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
    pending?: Batch;
    original?: RecordInput;
  };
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
  },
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

  constructor(message: string, status: number, data: unknown, readonly code?: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.data = data;
  }
}

async function api<T = unknown>(path: string, { method = "GET", body, signal }: { method?: string; body?: unknown; signal?: AbortSignal } = {}) {
  const generation = sessionGeneration;
  const headers = new Headers();
  const init: RequestInit = { method, credentials: "same-origin", headers, cache: "no-store", signal };
  if (body !== undefined) {
    headers.set("Content-Type", "application/json");
    init.body = JSON.stringify(body);
  }

  const response = await fetch(path, init);
  let payload: { data?: T; ok?: boolean; error?: string; code?: string } = {};
  try {
    payload = await response.json();
  } catch {
    payload = {};
  }

  if (generation !== sessionGeneration) throw new ApiError("登录状态已变化", 401, null);
  if (response.status === 401 && path !== "/api/login") {
    clearAccess("登录已失效，请重新登录。", path !== "/api/logout");
    throw new ApiError(payload.error || "请先登录", 401, payload.data);
  }
  if (!response.ok || payload.ok !== true) {
    throw new ApiError(payload.error || `请求失败（${response.status}）`, response.status, payload.data, payload.code);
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

function amountButton(row: DecoratedRecord, mobile = false) {
  const failed = row.amount_source !== "manual" && Boolean(row.amount_error);
  const missing = row.amount_source !== "manual" && row.price_missing;
  const label = failed ? "公式错误" : fmt(row.amount, 4);
  return `<button type="button" class="amount-why${failed ? " price-failed" : missing ? " price-missing" : ""}" data-amount-id="${row.id}"
    aria-label="查看记录 #${row.id} 的计价过程，${label}${missing ? "，缺单价" : ""}">${label}${mobile && !failed ? "<small>元</small>" : ""}${
      missing ? '<span class="badge badge-warn">缺单价</span>' : ""
    }</button>`;
}

document.addEventListener("click", (event) => {
  const id = closest(event.target, "[data-amount-id]")?.dataset.amountId;
  if (!id) return;
  const rows = state.tab === "board" ? state.dashboard?.rows : state.recent;
  const record = rows?.find(row => String(row.id) === id);
  if (!record) return;
  const dialog = requiredElement<HTMLDialogElement>("#amount-dialog");
  requiredElement("#amount-title").textContent = `${record.customer_name} · ${record.scope_label}`;
  requiredElement("#amount-subtitle").textContent = [record.entry_date || "未填日期", record.truck_model, "#" + id].filter(Boolean).join(" · ");
  requiredElement("#amount-steps").textContent = record.amount_detail || "暂无计算过程";
  requiredElement("#amount-value").textContent = record.amount_error ? "计价异常" : fmt(record.amount, 4) + " 元";
  dialog.showModal();
});

function recordActions(id: number) {
  if (!allowedTab("entry")) return "";
  if (!allowedTab("config")) return '<button class="btn btn-sm" type="button" data-edit="' + id + '">编辑</button>';
  return `<button class="btn btn-sm" type="button" data-edit="${id}">编辑</button>
    <button type="button" class="btn btn-sm more-toggle" data-more="${id}" aria-label="记录 #${id} 的更多操作" aria-expanded="false">
      <svg class="icon" aria-hidden="true" viewBox="0 0 24 24"><path d="M5 12h.1M12 12h.1M19 12h.1" stroke-width="3.5"/></svg>
    </button>
    <button type="button" class="btn btn-danger delete-option" data-delete="${id}" hidden>删除记录 #${id}</button>`;
}

let recordMenu: { toggle: HTMLButtonElement; action: HTMLButtonElement } | null = null;

function closeRecordMenu() {
  if (!recordMenu) return;
  recordMenu.toggle.setAttribute("aria-expanded", "false");
  recordMenu.action.hidden = true;
  recordMenu = null;
}

document.addEventListener("click", (event) => {
  const toggle = closest<HTMLButtonElement>(event.target, "[data-more]");
  const opened = recordMenu?.toggle === toggle;
  if (closest(event.target, "[data-delete]")) {
    if (!recordMenu || event.target !== recordMenu.action || recordMenu.action.hidden) {
      event.stopPropagation();
    }
    closeRecordMenu();
    return;
  }
  closeRecordMenu();
  if (!toggle || toggle.disabled || opened) return;
  const action = toggle.nextElementSibling;
  if (!(action instanceof HTMLButtonElement) || action.disabled || !action.hasAttribute("data-delete")) return;
  recordMenu = { toggle, action };
  toggle.setAttribute("aria-expanded", "true");
  action.hidden = false;
  // 浮层相对视口定位，避免被表格的横向滚动容器截断。
  const rect = toggle.getBoundingClientRect();
  const bottom = innerWidth <= 720 ? requiredElement(".topbar").getBoundingClientRect().top - 8 : innerHeight - 10;
  action.style.left = Math.max(8, Math.min(innerWidth - 8, rect.right) - action.offsetWidth) + "px";
  action.style.top = Math.max(8, rect.bottom + action.offsetHeight + 6 < bottom
    ? rect.bottom + 6 : rect.top - action.offsetHeight - 6) + "px";
}, true);

document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape" || !recordMenu) return;
  const toggle = recordMenu.toggle;
  closeRecordMenu();
  toggle.focus({ preventScroll: true });
});
document.addEventListener("focusin", (event) => {
  if (recordMenu && event.target !== recordMenu.action && event.target !== recordMenu.toggle) closeRecordMenu();
});
window.addEventListener("scroll", closeRecordMenu, true);
window.addEventListener("resize", closeRecordMenu);

/* ---------------------------------------------------------------- 登录 */

let currentSession: SessionData | null = null;
let releaseAccounts: (() => void) | undefined;
let expiryTimer = 0;
let businessDayTimer = 0;
let checkBusinessDay: ((retry?: boolean) => Promise<void> | undefined) | undefined;
let dateSync: "ready" | "checking" | "failed" = "ready";
let queuedFilters: Filters | null = null;
const chosenEntryDates = new WeakSet<AppState["entry"]>();
let loginPending = false;
let sessionGeneration = 0;
const sessionEvents = typeof BroadcastChannel === "function" ? new BroadcastChannel("bookeeper-account") : null;

function allowedTab(tab: Tab) {
  const role = currentSession?.user?.role;
  return tab === "board" || (tab === "entry" && (role === "admin" || role === "editor")) ||
    (tab === "config" && role === "admin");
}

// 只在这个标签页的内存里短暂保留草稿。用新的对象隔离已发出但尚未结束的保存请求。
let interruptedDraft: {
  owner: number; revision: number; deadline: number;
  entry: AppState["entry"]; suspended: AppState["entry"] | null;
} | undefined;
let draftTimer: number | undefined;

function discardInterruptedDraft() {
  window.clearTimeout(draftTimer);
  interruptedDraft = undefined;
}

function copyDraft(entry: AppState["entry"]) {
  const copy = { ...entry, rows: entry.rows.map(row => ({ ...row })) };
  if (chosenEntryDates.has(entry)) chosenEntryDates.add(copy);
  return copy;
}

function clearAccess(message = "", interrupted = false) {
  const user = currentSession?.user;
  if (!interrupted) discardInterruptedDraft();
  if (interrupted && user && state.meta && allowedTab("entry") && hasEntryDraft()) {
    discardInterruptedDraft();
    const ttl = 15 * 60 * 1000;
    interruptedDraft = {
      owner: user.id, revision: user.revision, deadline: Date.now() + ttl,
      entry: copyDraft(state.entry), suspended: suspendedDraft && copyDraft(suspendedDraft),
    };
    message += "请保留此页，15 分钟内用原账号登录可恢复录入。";
    draftTimer = window.setTimeout(() => {
      discardInterruptedDraft();
      requiredElement("#login-error").textContent = "临时草稿已过期，请重新登录。";
    }, ttl);
  }
  ++sessionGeneration;
  window.clearTimeout(expiryTimer);
  window.clearTimeout(businessDayTimer);
  checkBusinessDay = undefined;
  dateSync = "ready";
  queuedFilters = null;
  releaseAccounts?.();
  releaseAccounts = undefined;
  currentSession = null;
  if (!requiredElement("#save-dialog").classList.contains("hidden")) $("#save-dialog-cancel")?.click();
  requiredElement("#save-dialog-summary").textContent = "";
  requiredElement("#toast").textContent = "";
  requiredElement("#toast").classList.remove("is-visible");
  resetEntrySession();
  ++boardRequest;
  state.dashboard = null;
  state.boardInitialized = false;
  state.filters = { scope: "all", from: "", to: "", customer: "", model: "", q: "", quick: "month" };
  configSection = "names";
  pricingDirty = null;
  selectedDay = "";
  editOrigin = null;
  restoreScroll = null;
  for (const tab of TABS) requiredElement("#view-" + tab).replaceChildren();
  state.meta = null;
  showLogin();
  requiredElement("#login-error").textContent = message;
}

function showLogin() {
  const dialog = requiredElement<HTMLDialogElement>("#amount-dialog");
  if (dialog.open) dialog.close();
  for (const id of ["amount-title", "amount-subtitle", "amount-steps", "amount-value"]) {
    requiredElement("#" + id).textContent = "";
  }
  closeRecordMenu();
  closeSuggest();
  document.title = "Bookeeper · 登录";
  requiredElement("#app").classList.add("hidden");
  requiredElement("#login").classList.remove("hidden");
  $("#login-password")?.focus();
}

function watchExpiry() {
  window.clearTimeout(expiryTimer);
  if (!currentSession?.expires_at) return;
  const ms = currentSession.expires_at - Date.now();
  if (ms <= 0) return clearAccess("登录已过期，请重新登录。", true);
  expiryTimer = window.setTimeout(watchExpiry, Math.min(ms, 86400000));
}

requiredElement("#login-form").addEventListener("submit", async event => {
  event.preventDefault();
  if (loginPending) return;
  const username = requiredElement<HTMLInputElement>("#login-username").value.trim();
  const password = requiredElement<HTMLInputElement>("#login-password");
  const remember = requiredElement<HTMLInputElement>("#login-remember").checked;
  const button = requiredElement<HTMLButtonElement>("#login-form [type=submit]");
  const previous = button.textContent;
  loginPending = true;
  button.disabled = true;
  button.textContent = "正在登录…";
  requiredElement("#login-error").textContent = "";
  try {
    const session = await api<SessionData>("/api/login", { method: "POST", body: { username, password: password.value, remember } });
    sessionEvents?.postMessage("changed");
    await afterLogin(session);
  } catch (error) {
    requiredElement("#login-error").textContent = errorMessage(error);
    password.focus();
  } finally {
    password.value = "";
    button.disabled = false;
    button.textContent = previous;
    loginPending = false;
  }
});

requiredElement("#logout-btn").addEventListener("click", async () => {
  if (savingRows || $("#pricing-editor")?.inert || $("#price-form")?.inert) return toast("正在保存，请稍候");
  if ((hasEntryDraft() || hasConfigDraft()) && !window.confirm("退出会清除未保存的录入或配置，确定退出？")) return;
  try {
    await api("/api/logout", { method: "POST", body: {} });
  } catch (error) {
    return toast(errorMessage(error), true);
  }
  sessionEvents?.postMessage("changed");
  clearAccess();
});

async function checkSession() {
  const earlier = currentSession;
  if (!earlier || document.hidden) return;
  try {
    const checked = await api<SessionData>("/api/session");
    if (earlier !== currentSession) return;
    if (!checked.authenticated || checked.user?.id !== earlier.user?.id ||
        checked.user?.role !== earlier.user?.role || checked.user?.must_change !== earlier.user?.must_change) {
      const expired = !checked.authenticated && !!earlier.expires_at && earlier.expires_at <= Date.now();
      return clearAccess("登录状态有变化，请重新登录。", expired);
    }
    void checkBusinessDay?.();
  } catch { /* 网络暂时中断时，保留当前工作。 */ }
}
document.addEventListener("visibilitychange", checkSession);
sessionEvents?.addEventListener("message", () => void checkSession());

window.addEventListener("beforeunload", (event) => {
  if (interruptedDraft || (state.meta && (savingRows || hasEntryDraft() || hasConfigDraft()))) {
    event.preventDefault();
    event.returnValue = true;
  }
});

async function boot() {
  const session = await api<SessionData>("/api/session");
  if (!session?.authenticated || !session.user) return showLogin();
  await afterLogin(session);
}

async function afterLogin(session: SessionData) {
  if (!session.authenticated || !session.user) return clearAccess("请重新登录。");
  const wasActive = !!state.meta && currentSession?.user?.id === session.user.id;
  releaseAccounts?.();
  currentSession = session;
  if (interruptedDraft && (interruptedDraft.owner !== session.user.id ||
      interruptedDraft.revision !== session.user.revision || session.user.must_change || !allowedTab("entry"))) {
    discardInterruptedDraft();
  }
  releaseAccounts = mountAccounts(session, api, async next => {
    sessionEvents?.postMessage("changed");
    try {
      await afterLogin(next);
      if (currentSession === next) toast("密码已更新，其他设备已退出");
    } catch {
      if (currentSession === next) clearAccess("密码已更新，加载账本失败，请用新密码重新登录。");
    }
  });
  watchExpiry();
  if (session.user.must_change || wasActive || currentSession !== session) return;
  const meta = await api<MetaData>("/api/meta");
  if (currentSession !== session) return;
  state.meta = meta;
  const resume = interruptedDraft && interruptedDraft.deadline > Date.now() ? interruptedDraft : undefined;
  discardInterruptedDraft();
  if (resume) {
    state.entry = resume.entry;
    suspendedDraft = resume.suspended;
    for (const batch of [state.entry, suspendedDraft]) {
      if (batch && !batch.editingId && !chosenEntryDates.has(batch) && batch.rows.every(rowIsEmpty)) batch.date = meta.today;
    }
  }
  if (!state.entry.date) state.entry.date = state.meta.today;
  for (const tab of TABS) requiredElement('[data-tab="' + tab + '"]').hidden = !allowedTab(tab);
  requiredElement("#login").classList.add("hidden");
  requiredElement("#app").classList.remove("hidden");
  const label = requiredElement<HTMLTimeElement>("#today-label");
  label.dateTime = state.meta.today;
  label.textContent = formatDateZh(state.meta.today).replace(/ /g, "").replace("·", " ");
  watchBusinessDay(meta);
  switchTab(resume ? "entry" : tabFromHash());
  if (resume) toast(state.entry.pending ? "已恢复原批次，请核对保存结果" : "已恢复未保存的录入，请核对日期和金额");
}

// 仅在业务日跨日时请求一次元数据。设备时钟用于估计经过的时间，日期以服务器为准。
function watchBusinessDay(meta: MetaData) {
  window.clearTimeout(businessDayTimer);
  let format: Intl.DateTimeFormat;
  try { format = new Intl.DateTimeFormat("en", { timeZone: meta.timeZone }); }
  catch { format = new Intl.DateTimeFormat("en"); }
  let offset = (meta.serverTime ?? Date.now()) - Date.now();
  let day = format.format(Date.now() + offset);
  let serverDay = meta.today;
  let pending: Promise<void> | undefined;
  let retryAfter = 0;
  checkBusinessDay = (retry = false) => {
    if (state.meta !== meta || pending) return pending;
    if (dateSync === "ready" && day === format.format(Date.now() + offset) && serverDay === meta.today) return;
    if (!retry && (document.hidden || performance.now() < retryAfter)) return;
    dateSync = "checking";
    if ($("#filter-form")) syncBoardActions();
    pending = refresh().finally(() => { pending = undefined; });
    return pending;
  };
  async function refresh() {
    let next: MetaData;
    try {
      next = await api<MetaData>("/api/meta", {
        signal: typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(8000) : undefined,
      });
      if (state.meta !== meta) return;
      if (!dateIsValid(next.today) || next.today < meta.today) throw new Error("服务器日期无效");
    } catch {
      if (state.meta !== meta) return;
      retryAfter = performance.now() + 30_000;
      dateSync = "failed";
      if ($("#filter-form")) syncBoardActions();
      return;
    }
    offset = (next.serverTime ?? Date.now()) - Date.now();
    day = format.format(Date.now() + offset);
    serverDay = next.today;
    retryAfter = 0;
    dateSync = "ready";
    updateBusinessDay(next.today, next.lunar, true);
  }
  function tick() {
    if (state.meta !== meta) return;
    void checkBusinessDay?.();
    businessDayTimer = window.setTimeout(tick, 60_000 - (Date.now() + offset) % 60_000);
  }
  tick();
}

function showEntryDateStatus(input: HTMLInputElement, today: string) {
  const pill = input.closest(".date-pill");
  const off = Boolean(input.value) && input.value !== today;
  pill?.classList.toggle("is-off", off);
  pill?.setAttribute("title", off ? "不是今天，注意别记到别的日期" : "记录日期");
}

function updateBusinessDay(today: string, lunar?: MetaData["lunar"], confirmed = false) {
  const meta = state.meta;
  if (!meta || !dateIsValid(today) || today < meta.today) return;
  const label = requiredElement<HTMLTimeElement>("#today-label");
  const prior = label.dateTime;
  if (!confirmed && prior === today && (lunar === undefined || meta.lunar?.start === lunar?.start)) return;
  meta.today = today;
  if (lunar !== undefined) meta.lunar = lunar;
  label.dateTime = today;
  label.textContent = formatDateZh(today).replace(/ /g, "").replace("·", " ");

  const input = $<HTMLInputElement>("#entry-date");
  for (const batch of [state.entry, suspendedDraft]) {
    if (!batch || batch.editingId || batch.date !== prior || chosenEntryDates.has(batch)) continue;
    if (batch === state.entry && input && (input.value !== prior || input.validity.badInput)) continue;
    if (batch.rows.every(rowIsEmpty)) {
      batch.date = today;
      if (batch === state.entry && input) input.value = today;
    }
  }
  if (input) showEntryDateStatus(input, today);
  const dialog = requiredElement("#save-dialog");
  if (!dialog.classList.contains("hidden")) {
    const off = state.entry.date !== today;
    requiredElement("#save-dialog-tag").textContent = off ? "不是今天，确认一下" : "今天";
    dialog.querySelector(".dialog-date")?.classList.toggle("is-off", off);
  }

  // 只推进已应用的快捷日期，保留查询表单里尚未提交的条件。
  if (!state.boardInitialized) return;
  const from = $<HTMLInputElement>("#f-from");
  const to = $<HTMLInputElement>("#f-to");
  // 只采纳等待期间最后一次提交的快捷范围，保留用户在提交之后输入的新条件。
  const requested = confirmed ? queuedFilters : null;
  if (requested) {
    state.filters = requested;
    queuedFilters = null;
  }
  const follow = from && to && from.value === state.filters.from && to.value === state.filters.to &&
    from.validity.valid && to.validity.valid;
  for (const filters of [state.filters, editOrigin?.filters]) {
    if (filters?.quick) applyQuick(filters.quick, filters);
  }
  if (follow) {
    from.value = state.filters.from;
    to.value = state.filters.to;
  }
  if (state.tab !== "board") return;
  if (usesBusinessDay(state.filters)) void loadDashboard();
  else {
    syncBoardActions();
    const todayButton = $<HTMLButtonElement>('[data-page="today"]');
    if (todayButton) todayButton.disabled = selectedDay === today;
  }
}

/* ---------------------------------------------------------------- 标签页 */

function tabFromHash() {
  const key = location.hash.replace(/^#/, "");
  if (key === "pricing" || key === "prices") return "config";
  return TABS.find((tab) => tab === key) ?? "board";
}

function sectionFromHash() {
  return location.hash === "#pricing" ? "rules" : location.hash === "#prices" ? "prices" : "names";
}

function sectionHash(section: string) {
  return section === "rules" ? "#pricing" : section === "prices" ? "#prices" : "#config";
}

window.addEventListener("hashchange", () => {
  if (!state.meta || location.hash === "#page-title") return;
  const tab = tabFromHash();
  if (tab !== state.tab) switchTab(tab, { syncHash: false });
  else if (tab === "config") selectConfigSection(sectionFromHash());
});

requiredElement("#tabs").addEventListener("click", (event) => {
  const tab = closest(event.target, ".tab")?.dataset.tab;
  if (tab === state.tab) return window.scrollTo(0, 0);
  if (tab) switchTab(tab);
});

requiredElement(".skip-link").addEventListener("click", (event) => {
  event.preventDefault();
  requiredElement("#page-title").focus();
});
requiredElement("#go-entry").addEventListener("click", () => switchTab("entry"));

function syncPageHeading() {
  const editing = state.entry.editingId;
  const title = state.tab === "board" ? "出车看板" : state.tab === "config" ? "账本配置"
    : editing ? `编辑记录 #${editing}` : "出车录入";
  requiredElement("#page-title").textContent = title;
  document.title = title + " · Bookeeper";
  const shortcut = requiredElement("#go-entry");
  shortcut.hidden = state.tab !== "board" || !allowedTab("entry");
  requiredElement("span", shortcut).textContent = editing ? "继续编辑" : hasEntryDraft() ? "继续录入" : "记一笔";
  requiredElement("svg", shortcut).toggleAttribute("hidden", !!editing || hasEntryDraft());
}

function switchTab(key: string, { syncHash = true } = {}) {
  void checkBusinessDay?.();
  let tab = TABS.find((item) => item === key) ?? "board";
  if (!allowedTab(tab)) {
    tab = "board";
    history.replaceState(null, "", "#board");
  }
  if (savingRows && state.tab === "entry") {
    if (!syncHash) history.replaceState(null, "", "#entry");
    return toast("正在保存，请稍候");
  }
  if (state.tab !== tab) {
    closeRecordMenu();
    closeSuggest();
    window.scrollTo(0, 0);
  }
  state.tab = tab;
  syncPageHeading();

  $$(".tab").forEach((node) => {
    node.classList.toggle("is-active", node.dataset.tab === tab);
    if (node.dataset.tab === tab) node.setAttribute("aria-current", "page");
    else node.removeAttribute("aria-current");
  });
  for (const key of TABS) $(`#view-${key}`)?.classList.toggle("hidden", key !== tab);

  if (tab === "config" && tabFromHash() === "config") configSection = sectionFromHash();
  const nextHash = tab === "config" ? sectionHash(configSection) : "#" + tab;
  if (syncHash && location.hash !== nextHash) history.pushState(null, "", nextHash);
  if (tab !== "board") document.body.classList.remove("health-bad", "health-warn");

  if (tab === "board") renderBoard();
  if (tab === "entry") renderEntry();
  if (tab === "config") {
    if (hasConfigDraft() || (configSection === "rules" && pricingDirty)) selectConfigSection(configSection);
    else renderConfig();
  }
}

/* ---------------------------------------------------------------- 录入页 */

let rowSeq = 0;
let savingRows = false;
let suspendedDraft: AppState["entry"] | null = null;
let entryScroll = 0;
let recentRequest = 0;

function hasEntryDraft() {
  return [state.entry, suspendedDraft].some((entry) => entry?.rows.some(row => !rowIsEmpty(row)));
}

function resetEntrySession() {
  window.clearTimeout(amountTimer);
  remarkObserver?.disconnect();
  remarkObserver = undefined;
  ++amountToken;
  ++recentRequest;
  suspendedDraft = null;
  savingRows = false;
  closeSuggest();
  state.recent = [];
  state.entry = {
    date: "", scope: "pump", editingId: null, rows: [],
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
    error: "",
    ...patch,
  };
}

function rowIsEmpty(row: EntryRow) {
  return !row.id && !row.customer_name.trim() && !row.truck_model.trim() && !String(row.volume).trim()
    && !row.remark.trim() && !String(row.amount_override).trim();
}

function renderEntry(restoreScroll?: number) {
  syncPageHeading();
  const meta = state.meta;
  if (!meta) return;
  if (!state.entry.rows.length) state.entry.rows = [makeRow()];

  const editing = state.entry.editingId;
  const scope = scopeDef(state.entry.scope);

  requiredElement("#view-entry").innerHTML = `
    <div class="stack">
      <div class="card entry-composer">
        <div id="save-recovery" class="save-notice" role="alert" hidden>
          <div><b>还没有收到这批记录的保存结果</b>
            <p>可以按原内容重试。若这批已保存，系统会返回原记录编号，不会重复记账。</p>
          </div>
          <button type="button" class="btn btn-sm" id="release-batch">已核对，恢复编辑</button>
        </div>
        <div class="entry-bar">
          <div class="entry-tools">
            <div class="segmented" id="scope-switch" aria-label="新增行默认表" ${editing ? "hidden" : ""}>
              ${meta.scopes
                .map(
                  (item) =>
                    `<button type="button" data-scope="${item.key}" aria-pressed="${item.key === state.entry.scope}" title="新增行默认选${esc(item.label)}" class="${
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
          ${editing ? '<span class="hint">保存或取消后，将恢复原来的草稿。</span>' : ""}
        </div>

        <div class="entry-fields">
          <div id="rows-wrap"></div>
          ${editing ? `<div class="save-notice" id="volume-advice" role="status" hidden>
            <span></span>
            <button type="button" class="btn btn-sm" id="volume-recalculate">按新备注重算方量</button>
          </div>` : ""}
          <div class="entry-foot">
            ${editing ? '<button class="btn btn-sm" type="button" id="cancel-edit">取消编辑</button>'
              : '<button class="btn btn-sm" type="button" id="add-row">＋ 添加一行</button>'}
            <span class="spacer"></span>
            <span class="totals" id="entry-totals"></span>
            ${editing ? "" : '<button class="btn btn-sm btn-ghost" type="button" id="clear-rows">清空</button>'}
            <button class="btn btn-primary" type="button" id="save-rows">${editing ? "保存修改" : "保存"}</button>
          </div>
        </div>
      </div>

      <div class="card card-tight" ${editing ? "hidden" : ""}>
        <div class="card-head">
          <div>
            <h2 class="card-title">最近记录 <span class="badge">${esc(scope.label)}</span></h2>
          </div>
          <div class="spacer"></div>
          <button class="btn btn-sm" type="button" id="refresh-recent">刷新</button>
        </div>
        <div id="recent-wrap"><div class="empty">加载中…</div></div>
      </div>
    </div>
  `;

  renderRows();
  syncSubmission();
  if (!savingRows && !state.entry.pending) scheduleAmounts(0);
  if (!editing) {
    const draft = state.entry;
    void refreshRecent().then(() => {
      if (restoreScroll !== undefined && state.tab === "entry" && draft === state.entry) window.scrollTo(0, restoreScroll);
    });
  }
}

function rowHtml(row: EntryRow, scopes: ScopeDefinition[], index: number) {
  // HTML 会吞掉 textarea 起始的第一个换行，预留一个以保留原文中的空行。
  const remark = esc("\n" + row.remark);
  const scope = scopeDef(row.scope);
  const modelRequired = scope.fields.find((field) => field.key === "truck_model")?.required;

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
      <td data-label="客户">
        <input type="text" data-dict="customer" data-uid="${row.uid}" data-field="customer_name" value="${esc(
          row.customer_name,
        )}" placeholder="客户名称" />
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
        <textarea class="entry-remark" rows="1" cols="8" data-uid="${row.uid}" data-field="remark"
          aria-label="第 ${index + 1} 行备注" placeholder="${row.scope === "mixer" ? "算式或说明，如 12×3" : "选填"}">${remark}</textarea>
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
      row.error
        ? `<tr class="row-error" data-error-for="${row.uid}"><td colspan="7"><b>第 ${index + 1} 行</b> ${esc(
            row.error,
          )}</td></tr>`
        : ""
    }
  `;
}

let remarkObserver: ResizeObserver | undefined;

function fitRemark(input: HTMLTextAreaElement) {
  input.style.height = "auto";
  if (input.scrollHeight) input.style.height = `${input.scrollHeight + input.offsetHeight - input.clientHeight}px`;
}

function fitRowRemarks(wrap: HTMLElement) {
  remarkObserver?.disconnect();
  const inputs = wrap.querySelectorAll<HTMLTextAreaElement>(".entry-remark");
  const fit = () => inputs.forEach(fitRemark);
  fit();
  // 容器宽度变化会影响自动折行。只监听宽度变化，避免改高度时反复触发。
  if (typeof ResizeObserver === "undefined") return;
  let width = wrap.clientWidth;
  remarkObserver = new ResizeObserver(() => {
    if (width === wrap.clientWidth) return;
    width = wrap.clientWidth;
    fit();
  });
  remarkObserver.observe(wrap);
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

  fitRowRemarks(wrap);
  updateAmountCells();
  updateTotals();
}

function findRow(uid: string | undefined) {
  return state.entry.rows.find((row) => row.uid === uid);
}

function keptVolumeMessage() {
  const { original, rows } = state.entry;
  const row = rows[0];
  if (!original || !row || row.scope !== "mixer" || original.scope !== "mixer" || !row.volume.trim() ||
      Number(row.volume) !== original.volume || row.remark.trim() === original.remark.trim()) return "";
  return `备注已改，仍沿用原来的 ${fmt(original.volume, 3)} 方。${row.amount_override.trim() ? "手填金额也会保留。" : ""}`;
}

function updateAmountCells() {
  const advice = $("#volume-advice");
  if (advice) {
    const message = keptVolumeMessage();
    advice.hidden = !message || !!state.entry.pending;
    requiredElement("span", advice).textContent = message;
  }
  for (const row of state.entry.rows) {
    const auto = $(`[data-auto="${row.uid}"]`);
    if (auto) {
      auto.textContent = row.autoError ? "待核对" : row.auto === null ? "—" : fmt(row.auto, 4);
      auto.classList.toggle("is-error", Boolean(row.autoError));
      if (row.autoError || row.autoDetail) auto.title = row.autoError || row.autoDetail || "";
      else auto.removeAttribute("title");
    }
    const manual = $(`[data-field="amount_override"][data-uid="${row.uid}"]`);
    if (manual) {
      // 手改金额的输入框始终可见可填，不随这一行有没有字而隐藏
      manual.classList.toggle("is-manual", String(row.amount_override).trim() !== "");
    }
  }
}

function effectiveValues(row: EntryRow) {
  const volume = row.volume.trim() ? Number(row.volume) : row.autoVolume;
  const amount = row.amount_override.trim() ? Number(row.amount_override) : row.autoError ? null : row.auto;
  return { volume, amount };
}

function sumRows(rows: EntryRow[]) {
  let volume = 0;
  let amount = 0;
  let unresolved = 0;
  for (const row of rows) {
    const effective = effectiveValues(row);
    if (effective.volume == null || !Number.isFinite(effective.volume) || effective.volume <= 0 ||
        effective.amount == null || !Number.isFinite(effective.amount) || effective.amount < 0) {
      unresolved++;
      continue;
    }
    volume += effective.volume;
    amount += effective.amount;
  }
  return { count: rows.length, volume, amount, unresolved };
}

function updateTotals() {
  const rows = state.entry.rows.filter((row) => !rowIsEmpty(row));
  const { count, volume, amount, unresolved } = sumRows(rows);

  const node = $("#entry-totals");
  if (node) {
    const subtotal = count > unresolved
      ? `${unresolved ? "已核价" : "合计"} <b>${count - unresolved}</b> 条 · <b>${fmt(volume, 3)}</b> 方 · <b>${fmt(amount, 4)}</b> 元`
      : "";
    node.innerHTML = subtotal + (unresolved
      ? ` <span class="badge badge-warn">${unresolved} 条待核对</span>` : "");
  }

  const button = $<HTMLButtonElement>("#save-rows");
  if (button && !button.disabled) {
    button.textContent = state.entry.pending ? "核对并重试" :
      state.entry.editingId ? "保存修改" : rows.length > 1 ? `保存 ${rows.length} 条` : "保存";
  }
}

function formatDateZh(value: string) {
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  const weekday = "日一二三四五六"[date.getUTCDay()] || "";
  return `${year} 年 ${month} 月 ${day} 日 · 周${weekday}`;
}

function batchLine(row: EntryRow, date: string): BatchLine {
  const { volume, amount } = effectiveValues(row);
  if (volume === null || amount === null) throw new Error("请先完成核价");
  return {
    scope: row.scope, entry_date: date,
    customer_name: row.customer_name.trim(), truck_model: row.truck_model.trim(), remark: row.remark.trim(),
    ...(row.id ? { id: row.id, expected_record: state.entry.original } : {}),
    ...(row.volume.trim() ? { volume } : {}),
    ...(row.amount_override.trim() ? { amount_override: amount } : {}),
    expected_volume: volume, expected_amount: amount,
  };
}

function requestId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, "0")).join("");
}

function syncSubmission() {
  const locked = Boolean(state.entry.pending);
  requiredElement("#save-recovery").hidden = !locked;
  if ($("#volume-advice")) updateAmountCells();
  for (const node of $$("#view-entry .entry-bar, #rows-wrap, #add-row, #clear-rows, #cancel-edit")) {
    node.inert = locked;
    if (node instanceof HTMLButtonElement) node.disabled = locked;
  }
  updateTotals();
}

function matchKey(row: BatchLine | DecoratedRecord) {
  return JSON.stringify([row.entry_date, row.scope, row.customer_name.trim(), row.truck_model.trim(),
    "expected_volume" in row ? row.expected_volume : row.volume, row.remark.trim().replaceAll("\r\n", "\n")]);
}

// 同一客户同日可能确实有两车，匹配结果只做提醒。即使金额不同也显示原单。
async function checkForDuplicates(rows: BatchLine[]) {
  const warnings: string[] = [];
  const previous = new Map<string, number>();
  const existing = new Map<string, DecoratedRecord[]>();
  const date = rows[0].entry_date;
  let incomplete = false;
  try {
    const data = await api<RecordsData>(`/api/records?scope=all&from=${date}&to=${date}&limit=20000`, {
      signal: typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(6000) : undefined,
    });
    incomplete = data.rows.length >= 20000;
    for (const item of data.rows) {
      const key = matchKey(item);
      const group = existing.get(key) ?? [];
      group.push(item);
      existing.set(key, group);
    }
  } catch {
    incomplete = true;
  }
  rows.forEach((row, index) => {
    const key = matchKey(row);
    const match = existing.get(key)?.filter(item => item.id !== row.id) ?? [];
    const notes: string[] = [];
    if (match.length) {
      const detail = match.slice(0, 2).map(item => `#${item.id}（${fmt(item.amount, 4)} 元）`).join("、");
      notes.push(`账本已有 ${detail}${match.length > 2 ? " 等 " + match.length + " 条" : ""}`);
    }
    if (previous.has(key)) notes.push(`与本批第 ${previous.get(key)} 条的客户、车型、方量和备注相同`);
    else previous.set(key, index + 1);
    warnings.push(notes.join("，"));
  });
  return { warnings, incomplete };
}

/** 入库前最后一步：把日期摆到最显眼的位置，点「确认录入」才真的写 */
function confirmSave(summary: { date: string; count: number; volume: number; amount: number; editing: boolean },
  rows: BatchLine[], check: { warnings: string[]; incomplete: boolean } | null) {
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
    ? `修改 #${state.entry.editingId} · ${state.entry.rows[0].customer_name} · ${fmt(summary.volume, 3)} 方 · ${fmt(summary.amount, 4)} 元`
    : `${summary.count} 条 · ${fmt(summary.volume, 3)} 方 · ${fmt(summary.amount, 4)} 元`;

  const ok = requiredElement<HTMLButtonElement>("#save-dialog-ok");
  const cancel = requiredElement<HTMLButtonElement>("#save-dialog-cancel");
  const list = requiredElement("#save-dialog-list");
  const notice = requiredElement("#save-dialog-notice");
  const notices: string[] = [];
  const duplicates = check?.warnings.filter(Boolean).length || 0;
  if (!check) notices.push("重试原批次。若已经保存，系统只返回原来的记录编号。");
  if (check && keptVolumeMessage()) notices.push(keptVolumeMessage() + "如需重算，请返回修改。");
  if (duplicates) notices.push(`有 ${duplicates} 条疑似重复。若确实是不同车次，可以继续保存。`);
  if (check?.incomplete) notices.push("未能完整核对当天记录，保存前请检查是否重复。");
  notice.textContent = notices.join(" ");
  notice.hidden = !notices.length;
  list.innerHTML = rows.map((row, index) => {
    const warning = check?.warnings[index];
    const vehicle = [scopeDef(row.scope).label, row.truck_model].filter(Boolean).join(" · ");
    return `<li class="save-line${warning ? " has-match" : ""}">
      <span class="save-index">${index + 1}</span>
      <div><strong>${esc(row.customer_name)}</strong>
        <div class="save-vehicle">${esc(vehicle)}</div>
      </div>
      <div class="save-values">
        <b>${fmt(row.expected_amount, 4)} 元</b>
        <span>${fmt(row.expected_volume, 3)} 方${row.amount_override !== undefined ? " · 手填金额" : ""}</span>
      </div>
      ${row.remark ? `<div class="save-remark">${esc(row.remark)}</div>` : ""}
      ${warning ? `<div class="save-match">${esc(warning)}</div>` : ""}
    </li>`;
  }).join("");
  ok.textContent = !check ? "确认重试" : duplicates ? "核对后仍要保存" :
    summary.editing ? "确认保存" : `确认录入 ${summary.count} 条`;
  cancel.textContent = check ? "返回修改" : "暂不重试";
  dialog.classList.remove("hidden");
  list.scrollTop = 0;
  (notices.length ? cancel : ok).focus();

  return new Promise<boolean>((resolve) => {
    const finish = (value: boolean) => {
      dialog.classList.add("hidden");
      list.replaceChildren();
      notice.textContent = "";
      notice.hidden = true;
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
        const order = [list, cancel, ok];
        const position = order.findIndex(item => item === document.activeElement);
        order[(position + (event.shiftKey ? 2 : 1)) % 3].focus();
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

function quoteInput(row: EntryRow) {
  return JSON.stringify([state.entry.date, row.scope, row.customer_name, row.truck_model, row.volume, row.remark]);
}

function scheduleAmounts(delay = 320) {
  window.clearTimeout(amountTimer);
  if (savingRows || state.entry.pending) return;
  ++amountToken;
  for (const row of state.entry.rows) {
    if (row.quoteInput === quoteInput(row)) continue;
    row.auto = row.autoVolume = null;
    row.autoError = row.autoDetail = "";
  }
  updateAmountCells();
  updateTotals();
  amountTimer = window.setTimeout(() => void computeAmounts(), delay);
}

async function computeAmounts() {
  window.clearTimeout(amountTimer);
  const meta = state.meta;
  if (!meta) return;
  const token = ++amountToken;

  const rows = state.entry.rows.filter(row => !rowIsEmpty(row));
  for (const row of state.entry.rows) {
    if (!rowIsEmpty(row)) continue;
    row.auto = null;
    row.autoError = "";
    row.autoVolume = null;
    row.autoDetail = "";
  }
  if (rows.length) {
    try {
      const payload = rows.map(row => ({
        scope: row.scope, entry_date: state.entry.date || meta.today, customer_name: row.customer_name,
        truck_model: row.truck_model, remark: row.remark, volume: row.volume,
      }));
      type Quote = { volume: number | null; amount: number | null; error: string; detail?: string; missing?: boolean };
      const result = await api<{ rows: Quote[]; today?: string }>("/api/pricing/quote", { method: "POST", body: { rows: payload } });
      if (token !== amountToken) return;
      if (result.today && result.today > meta.today) {
        updateBusinessDay(result.today);
        void checkBusinessDay?.();
      }
      if (result.rows.length !== rows.length) throw new Error("试算结果不完整，请重试");
      rows.forEach((row, i) => {
        const q = result.rows[i];
        row.quoteInput = quoteInput(row);
        row.auto = q.amount;
        row.autoVolume = q.volume;
        row.autoError = q.error || (q.missing ? "未匹配到单价，请补充单价或手填金额" : "");
        row.autoDetail = q.detail || "";
      });
    } catch (error) {
      if (token !== amountToken) return;
      for (const row of rows) {
        row.autoVolume = null;
        row.auto = null;
        row.autoError = errorMessage(error);
        row.autoDetail = "";
      }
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
  if (Array.from(row.customer_name.trim()).length > 128) problems.push("客户名称最多 128 个字符");
  if (Array.from(row.truck_model.trim()).length > 64) problems.push("车型最多 64 个字符");
  if (Array.from(row.remark.trim()).length > 1000) problems.push("备注最多 1000 个字符");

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
    if (!(Number(row.autoVolume) > 0)) problems.push(row.autoError || "方量没填，备注里也没算式可用");
  } else {
    const volume = Number(volumeText);
    if (!Number.isFinite(volume) || volume <= 0) problems.push("方量要大于 0");
    else if (volume > 999_999_999.999) problems.push("方量不能超过 999999999.999");
    else if (Number(volume.toFixed(3)) !== volume) problems.push("方量最多填写三位小数");
  }

  const override = String(row.amount_override).trim();
  if (override !== "") {
    const amount = Number(override);
    if (!Number.isFinite(amount) || amount < 0) problems.push("手填金额不能小于 0");
    else if (amount > 9_999_999_999.99) problems.push("手填金额不能超过 9999999999.99 元");
    else if (Number(amount.toFixed(2)) !== amount) problems.push("手填金额最多填写两位小数");
  } else if (row.autoError || row.auto === null || !Number.isFinite(row.auto)) {
    if (!problems.includes(row.autoError)) problems.push(row.autoError || "金额算不出来，先检查公式和单价");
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
  const retry = entry.pending;
  if (rows.length > 200) return toast("每次最多保存 200 条，请分批录入", true);
  if (editingId ? rows.length !== 1 || rows[0].id !== editingId : rows.some((row) => row.id)) {
    return toast("编辑记录与新增草稿不能一起保存，请检查", true);
  }
  if (!rows.length) return toast("先填一行再保存", true);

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
    if (!retry && !(await computeAmounts())) return;
    if (entry !== state.entry || !state.meta || state.tab !== "entry") return;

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

    // 重试时必须发送上次确认的整批原文，不能因调价或切页重新组装。
    const batch = retry ?? { request_id: requestId(), rows: rows.map(row => batchLine(row, date)) };
    const check = retry ? null : await checkForDuplicates(batch.rows);
    if (entry !== state.entry || !state.meta || state.tab !== "entry") return;
    const confirmed = await confirmSave({ ...sumRows(rows), date, editing: Boolean(editingId) }, batch.rows, check);
    if (entry !== state.entry || !state.meta || state.tab !== "entry") return;
    if (!confirmed) {
      toast(retry ? "已取消重试，上次保存结果仍待核对" : "已取消，没有写入");
      return;
    }

    if (button) {
      button.disabled = true;
      button.textContent = editingId ? "保存中…" : `保存 ${rows.length} 条…`;
    }
    entry.pending = batch;
    const result = await api<{ saved: number; ids: number[]; replayed?: boolean }>("/api/records/batch", {
      method: "POST", body: batch,
      signal: typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(30000) : undefined,
    });
    if (result?.saved !== rows.length || !Array.isArray(result.ids) || result.ids.length !== rows.length ||
        result.ids.some(id => !Number.isSafeInteger(id) || id < 1)) throw new Error("保存回执不完整");
    delete entry.pending;
    if (entry !== state.entry || !state.meta) return;
    for (const row of rows) void rememberDicts(row);

    savingRows = false;
    viewEntry.inert = false;
    if (editingId) {
      finishEditing();
    } else {
      entry.rows = [makeRow()];
      renderEntry();
    }
    toast(
      result.replayed ? `已确认上次保存成功，未重复写入 · #${result.ids[0]}${rows.length > 1 ? " 等 " + rows.length + " 条" : ""}` : editingId
        ? `已保存修改 #${editingId}`
        : `已录入 ${result?.saved ?? rows.length} 条${date !== meta.today ? ` · 日期 ${date}` : ""}`,
    );
  } catch (error) {
    if (entry !== state.entry || !state.meta) return;
    const data = error instanceof ApiError ? (error.data as { problems?: { index: number; error: string }[] }) : null;
    const found = Array.isArray(data?.problems) ? data.problems : [];
    // 网关的 4xx 也可能发生在上次已写入之后，只有账本明确拒绝才释放提交编号。
    if (error instanceof ApiError && error.code &&
        ["batch_invalid", "record_changed", "missing_record", "invalid_request_id"].includes(error.code)) {
      delete entry.pending;
    }
    if (entry.pending) {
      toast(error instanceof ApiError && error.code === "request_id_conflict"
        ? "此编号已有不同内容的回执，请先在看板核对原记录"
        : "保存结果待核对，请用原批次重试", true);
    } else if (found.length) {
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
      syncSubmission();
    }
  }
}

function originalValues(record: DecoratedRecord): RecordInput {
  return {
    scope: record.scope, entry_date: record.entry_date, customer_name: record.customer_name,
    truck_model: record.truck_model, volume: record.volume, remark: record.remark, amount_override: record.amount_override,
  };
}

function loadRecordIntoEntry(record: DecoratedRecord) {
  const meta = state.meta;
  if (!meta) return;
  if (state.entry.pending) return toast("请先在录入页核对上次保存结果", true);
  if (savingRows) return toast("正在保存，请稍候", true);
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
    original: originalValues(record),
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
                <td class="num strong" data-label="金额">${amountButton(row)}${
                  row.amount_source === "manual" ? ' <span class="badge badge-warn">手动</span>' : ""
                }</td>
                <td class="wrap muted" data-label="备注">${esc(row.remark) || "—"}</td>
                <td data-label="" class="col-actions">
                  <div class="row-actions">${recordActions(row.id)}</div>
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
            <div class="mob-side"><span class="mob-amount">${amountButton(row, true)}</span></div>
            <div class="mob-sub">${esc(row.entry_date)} · ${fmt(row.volume, 3)} 方${
              row.remark ? ` · ${esc(row.remark)}` : ""
            }${row.amount_source === "manual" ? ' · <span class="badge badge-warn">手动</span>' : ""}</div>
            <div class="mob-actions">${recordActions(row.id)}</div>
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
    row.volume == null ? "未填方量" : `${fmt(row.volume, 3)} 方`, `${fmt(row.amount, 4)} 元`].filter(Boolean).join(" · ");
  if (!window.confirm(`确定删除记录 #${id}？\n${summary}\n${row.remark || ""}\n删除后不可恢复。`)) return;
  try {
    await api(`/api/records/${id}`, { method: "DELETE", body: { expected_record: originalValues(row) } });
    toast("已删除");
    await after();
  } catch (error) {
    if (error instanceof ApiError && error.code === "record_changed") {
      await after();
      return toast(`记录 #${id} 已被修改，未删除。请核对最新内容。`, true);
    }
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

/* ---------------------------------------------------------------- 录入页事件 */

const viewEntry = requiredElement("#view-entry");

viewEntry.addEventListener("click", async (event) => {
  if (savingRows) return;
  if (closest(event.target, "#release-batch") && state.entry.pending) {
    if (!window.confirm("请先在看板核对。恢复编辑后，再次保存将作为新请求提交，可能重复入账。确定继续？")) return;
    delete state.entry.pending;
    syncSubmission();
    scheduleAmounts(0);
    return;
  }
  if (state.entry.pending && !closest(event.target, "#save-rows, #refresh-recent")) {
    return toast("请先核对上次保存结果", true);
  }
  if (closest(event.target, "#volume-recalculate") && keptVolumeMessage()) {
    const input = requiredElement<HTMLInputElement>('#rows-wrap input[data-field="volume"]');
    input.value = "";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.focus();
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
    if (hasEntryDraft() && !window.confirm("清空所有未保存的录入行？")) return;
    state.entry.rows = [makeRow()];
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
  if (savingRows || state.entry.pending) return;
  const input = closest<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(event.target, "[data-uid]");
  if (!input) return;
  if (input instanceof HTMLTextAreaElement) fitRemark(input);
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
  if (savingRows || state.entry.pending) return;
  const dateInput = closest<HTMLInputElement>(event.target, "#entry-date");
  if (dateInput) {
    state.entry.date = dateInput.value;
    chosenEntryDates.add(state.entry);
    showEntryDateStatus(dateInput, state.meta!.today);
    scheduleAmounts(0);
    return;
  }

  const input = closest<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(event.target, "[data-uid]");
  if (!input) return;
  const row = findRow(input.dataset.uid);
  if (!row) return;

  applyRowInput(row, input.dataset.field, input.value);
  clearRowError(row);
  if (input.dataset.field === "scope") renderRows();
  scheduleAmounts(0);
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

function usesBusinessDay(filters: Filters) {
  return Boolean(filters.quick && filters.quick !== "all");
}

function submitBoardFilters(filters: Filters) {
  if (usesBusinessDay(filters)) {
    void checkBusinessDay?.(true);
    if (dateSync !== "ready") {
      queuedFilters = filters;
      syncBoardActions();
      return;
    }
  }
  queuedFilters = null;
  if (filters.quick) {
    applyQuick(filters.quick, filters);
    requiredElement<HTMLInputElement>("#f-from").value = filters.from;
    requiredElement<HTMLInputElement>("#f-to").value = filters.to;
  }
  state.filters = filters;
  void loadDashboard();
}

function applyQuick(quick: string, filters = state.filters) {
  const today = state.meta?.today;
  if (!today) return;
  const set = (from: string, to: string) => {
    filters.from = from;
    filters.to = to;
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

  filters.quick = quick;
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

  // 切回看板时保留未提交的输入，编辑返回则恢复当时生效的查询。
  const draft = $("#filter-form") && restoreScroll === null ? readFilters() : state.filters;
  const expanded = $("#filter-toggle")?.getAttribute("aria-expanded") === "true";
  requiredElement("#view-board").innerHTML = `
    <div class="stack">
      <div class="card card-tight board-filters">
        <form id="filter-form">
          <div class="board-toolbar">
            <div class="quick-dates" id="quick-dates" role="group" aria-label="快捷时间范围">
              ${[
                ["lunarYear", meta.lunar ? "农历年" : "今年"],
                ["month", "本月"], ["lastMonth", "上月"], ["week", "近7天"],
                ["today", "今天"], ["yesterday", "昨天"], ["all", "全部"],
              ].map(([key, label]) => `<button type="button" data-quick="${key}">${label}</button>`).join("")}
            </div>
            <button type="button" class="btn" id="filter-toggle" aria-controls="filter-fields" aria-expanded="${expanded}">
              筛选<span class="board-chevron" aria-hidden="true"></span>
            </button>
            <input type="search" id="f-q" aria-label="搜索客户或备注" value="${esc(draft.q)}" placeholder="客户 / 备注" />
            <button class="btn btn-primary" type="submit">查询</button>
            <button class="btn" type="button" id="export-btn" disabled>导出<span> CSV</span></button>
          </div>
          <div id="filter-fields"${expanded ? "" : " hidden"}>
            <label class="field"><span>开始日期</span><input type="date" id="f-from" value="${esc(draft.from)}" /></label>
            <label class="field"><span>结束日期</span><input type="date" id="f-to" value="${esc(draft.to)}" /></label>
            <label class="field"><span>出车类型</span>
              <select id="f-scope">
                <option value="all">全部</option>
                ${meta.scopes.map((scope) =>
                  `<option value="${scope.key}"${draft.scope === scope.key ? " selected" : ""}>${esc(scope.label)}</option>`
                ).join("")}
              </select>
            </label>
            <label class="field"><span>客户</span><select id="f-customer">${options("customer", draft.customer)}</select></label>
            <label class="field"><span>车型</span><select id="f-model">${options("truck_model", draft.model)}</select></label>
          </div>
          <div class="board-criteria">
            <div id="filter-summary" aria-live="polite"></div>
            <button class="btn btn-ghost btn-sm" id="filter-reset" type="button" title="恢复默认时间范围并清除其他筛选">重置</button>
          </div>
          <p id="filter-status" class="filter-status" role="status" hidden>筛选条件已修改，请查询后再操作或导出。</p>
          <div id="business-date-alert" role="status" hidden>
            <span></span>
            <button type="button" id="retry-business-date" class="btn btn-sm">重新核对日期</button>
          </div>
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
  const selected = queuedFilters ?? state.filters;
  return {
    from, to, scope: isScope(scope) ? scope : "all",
    customer: $<HTMLSelectElement>("#f-customer")?.value || "",
    model: $<HTMLSelectElement>("#f-model")?.value || "",
    q: ($<HTMLInputElement>("#f-q")?.value || "").trim(),
    quick: from === selected.from && to === selected.to ? selected.quick : "",
  };
}

function filterParams(filters = state.filters) {
  const params = new URLSearchParams();
  for (const key of ["scope", "from", "to", "customer", "model", "q"] as const) {
    if (filters[key]) params.set(key, filters[key]);
  }
  return params.toString();
}

function expandFilters(open: boolean) {
  requiredElement("#filter-fields").hidden = !open;
  requiredElement("#filter-toggle").setAttribute("aria-expanded", String(open));
}

function renderFilterSummary() {
  const { scope, customer, model, q } = state.filters;
  const type = state.meta?.scopes.find((item) => item.key === scope)?.label;
  const tags = [type, customer && `客户 · ${customer}`, model && `车型 · ${model}`, q && `搜索 · ${q}`];
  requiredElement("#filter-summary").innerHTML = `
    <span class="kpi-range">${esc(rangeLabel())}</span>
    ${tags.filter(Boolean).map((tag) => `<span class="board-tag">${esc(tag)}</span>`).join("")}`;
}

// 表单是待查询的条件，导出、编辑、删除只针对当前已展示的查询结果。
function syncBoardActions() {
  const draft = readFilters();
  const dirty = filterParams(draft) !== filterParams() || !requiredElement<HTMLFormElement>("#filter-form").checkValidity();
  requiredElement("#filter-status").hidden = !dirty;
  const waiting = dateSync !== "ready" && (queuedFilters !== null || usesBusinessDay(state.filters));
  const alert = requiredElement("#business-date-alert");
  alert.hidden = !waiting;
  if (waiting) {
    const failed = dateSync === "failed";
    requiredElement("span", alert).textContent = failed
      ? "暂时无法确认今天的日期。请重试，或手动选择起止日期再查询。"
      : "正在核对服务器日期，确认后自动更新查询。";
    requiredElement("#retry-business-date").hidden = !failed;
  }
  const disabled = dirty || !state.dashboard || waiting;
  requiredElement<HTMLButtonElement>("#export-btn").hidden = !allowedTab("entry");
  requiredElement<HTMLButtonElement>("#export-btn").disabled = disabled || !allowedTab("entry");
  for (const button of $$("#detail-table button")) {
    if (button instanceof HTMLButtonElement) button.disabled = disabled;
  }
  for (const button of $$("#quick-dates button")) {
    const active = button.dataset.quick === draft.quick;
    button.classList.toggle("is-active", active);
    button.setAttribute("aria-pressed", String(active));
  }
  return !disabled;
}

async function loadDashboard() {
  if (state.tab !== "board" || !state.meta) return;
  if (usesBusinessDay(state.filters)) {
    void checkBusinessDay?.();
    if (dateSync !== "ready") {
      renderFilterSummary();
      syncBoardActions();
      return;
    }
  }
  const request = ++boardRequest;
  const scroll = restoreScroll;
  restoreScroll = null;
  const active = () => request === boardRequest && state.tab === "board" && state.meta;
  const grid = requiredElement("#kpi-grid");
  const body = requiredElement("#board-body");
  document.body.classList.remove("health-bad", "health-warn");
  state.dashboard = null;
  renderFilterSummary();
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

  const summary = (type: "total" | Scope, label: string, values: Pick<GroupTotals, "count" | "volume" | "amount">, share?: number) => `
    <div class="kpi-group ${type === "total" ? "is-accent" : `is-${type}`}">
      <div class="kpi-group-head">${label}</div>
      <span class="board-count">${fmt(values.count)} 条</span>
      <b class="board-volume">${fmt(values.volume, 3)}<small>方</small></b>
      <b class="board-money">${fmt(values.amount, 4)}<small>元</small></b>
      ${share === undefined ? "" : `<div class="share-bar" title="方量占比 ${share}%">
        <span class="is-${type}" style="width:${share}%"></span>
      </div>`}
    </div>`;

  requiredElement("#kpi-grid").innerHTML = [
    summary("total", "总计", kpi),
    summary("pump", "泵车", pump, pumpShare),
    summary("mixer", "搅拌车", mixer, mixerShare),
  ].join("");

  const notices = [];
  if (!data.priceConfigured) {
    notices.push("今日规则引用了没有正数价格的单价表，请核对是否符合预期。");
  }
  if (kpi.missingPrices > 0) {
    notices.push(`${kpi.missingPrices} 条缺单价。公式用 0 代入缺失的单价，仍可能算出保底金额。`);
  }
  if (kpi.amountErrors > 0) {
    notices.push(`${kpi.amountErrors} 条金额公式计算失败，请核对后再结算。`);
  }
  const issues = data.rows.filter(row => row.amount_source !== "manual" && (row.price_missing || row.amount_error));

  // 数据健康用背景色表达：红=公式有错，黄=缺单价，正常则用默认底色
  const health = kpi.amountErrors > 0 ? "bad" : kpi.missingPrices > 0 ? "warn" : "";
  document.body.classList.toggle("health-bad", health === "bad");
  document.body.classList.toggle("health-warn", health === "warn");

  requiredElement("#board-body").innerHTML = `
    ${notices.length ? `<div class="notice board-pricing-alert"><div class="notice-body" role="status">
      ${notices.map((text) => `<div>${esc(text)}</div>`).join("")}
    </div>
    ${issues.length ? `<div class="price-review-controls">
      <select id="price-review" aria-label="定位待核价记录">
        <option value="" disabled selected>待核价 · ${issues.length} 条</option>
        ${issues.map(row => `<option value="${row.id}">${esc(row.entry_date || "未填日期")} · ${esc(row.customer_name)} · #${row.id} · ${row.amount_error ? "公式错误" : "缺单价"}</option>`).join("")}
      </select>
      <button type="button" class="btn btn-sm" id="price-locate">定位首条</button>
    </div>` : ""}</div>` : ""}

    <div class="card card-tight board-daily">
      <div class="card-head">
        <div>
          <h2 class="card-title">每日明细</h2>
          <p class="card-desc" id="detail-desc" aria-live="polite"></p>
        </div>
        <div class="spacer"></div>
        <div class="day-nav" id="day-nav" role="group" aria-label="按出车日查看"></div>
      </div>
      <section id="board-calendar" aria-label="出车日历" hidden></section>
      <div id="detail-table"></div>
    </div>

    <div class="card" id="trend-card">
      <div class="card-head">
        <div><h2 class="card-title">出车趋势</h2></div>
        <div class="spacer"></div>
        <div class="segmented" id="chart-metric" role="group" aria-label="趋势指标">
          ${[
            ["volume", "方量"],
            ["amount", "金额"],
          ]
            .map(
              ([key, label]) =>
                `<button type="button" data-metric="${key}" aria-pressed="${state.chartMetric === key}" class="${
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
        <div class="segmented" id="group-tabs" role="group" aria-label="汇总方式">
          ${BOARD_GROUPS
            .map(
              ([key, label]) =>
                `<button type="button" data-group="${key}" aria-pressed="${state.groupBy === key}" class="${state.groupBy === key ? "is-active" : ""}">${label}</button>`,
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
    return `${lunar.label}（${lunar.zodiac}）· ${from} 至 ${to}`;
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
          return `<div class="chart-col" title="${esc(row.key)}：${fmt(row.volume, 3)} 方 · ${fmt(row.amount, 4)} 元">
            <span class="chart-value">${metric === "amount" ? fmt(row.amount, 4) : fmt(row.volume, 3)}</span>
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
                <td class="num strong">${fmt(row.amount, 4)}</td>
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
            <div class="mob-side"><span class="mob-amount">${fmt(row.amount, 4)}<small>元</small></span></div>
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

function resetPriceReview() {
  const review = $<HTMLSelectElement>("#price-review");
  if (review) {
    review.selectedIndex = 0;
    requiredElement("#price-locate").textContent = review.options.length === 2 ? "定位记录" : "定位首条";
  }
}

function renderDetailTable() {
  const data = state.dashboard;
  if (!data) return;
  resetPriceReview();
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
        dayAmount, 4,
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
                <td class="num strong">${amountButton(row)}${row.amount_source === "manual" ? ' <span class="badge badge-warn">手动</span>' : ""}</td>
                <td class="wrap muted detail-remark">${esc(row.remark) || "—"}</td>
                <td class="col-actions">
                  <div class="row-actions">${recordActions(row.id)}</div>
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
            <div class="mob-side"><span class="mob-amount">${amountButton(row, true)}</span></div>
            <div class="mob-sub">${fmt(row.volume, 3)} 方${row.amount_source === "manual" ? ' <span class="badge badge-warn">手动</span>' : ""}</div>
            <div class="mob-actions">${recordActions(row.id)}</div>
            ${row.remark ? `<div class="mob-remark">${esc(row.remark)}</div>` : ""}
          </div>`,
          )
          .join("")}
      </div>`
    : `<div class="empty">当前筛选条件下没有数据</div>`;

  // 翻天只更新值和可用状态，保留原下拉框和按钮的键盘焦点。
  if (days.length && !$("#day-jump")) {
    const months = [...new Set(days.map(({ key }) => key.slice(0, 7)).filter((key) => /^\d{4}-\d{2}$/.test(key)))];
    requiredElement("#day-nav").innerHTML = `
      <div class="board-date">
        <select id="day-jump" class="day-jump" aria-label="定位出车日期">
          ${days.map(({ key }) => `<option value="${esc(key)}">${esc(key)}</option>`).join("")}
        </select>
        <button class="btn btn-sm" type="button" id="calendar-toggle" aria-controls="board-calendar" aria-expanded="false"${months.length ? "" : " hidden"}>
          <svg aria-hidden="true" class="icon" viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M7 3v4m10-4v4M3 10h18M8 15h.1m4 0h.1m4 0h.1"/></svg>日历
        </button>
      </div>
      <div class="board-step">
        <button class="btn btn-sm" type="button" data-page="prev">上一出车日</button>
        <button class="btn btn-sm" type="button" data-page="today">今天</button>
        <button class="btn btn-sm" type="button" data-page="next">下一出车日</button>
      </div>`;
    requiredElement("#board-calendar").innerHTML = `
      <div class="calendar-tools">
        <button class="btn btn-sm" type="button" data-month-step="prev" aria-label="上个出车月">‹</button>
        <select id="calendar-month" aria-label="选择出车月份">
          ${months.map((key) => `<option value="${key}">${key.slice(0, 4)} 年 ${Number(key.slice(5))} 月</option>`).join("")}
        </select>
        <button class="btn btn-sm" type="button" data-month-step="next" aria-label="下个出车月">›</button>
      </div>
      <div class="calendar-grid"></div>
      <div class="calendar-hint" role="status"></div>`;
  }
  if (days.length) {
    requiredElement<HTMLSelectElement>("#day-jump").value = selectedDay;
    requiredElement<HTMLButtonElement>('[data-page="prev"]').disabled = state.page >= totalPages;
    requiredElement<HTMLButtonElement>('[data-page="today"]').disabled = day.key === state.meta?.today;
    requiredElement<HTMLButtonElement>('[data-page="next"]').disabled = state.page <= 1;
    closeCalendar();
  }
  syncBoardActions();
}

function closeCalendar() {
  requiredElement("#board-calendar").hidden = true;
  requiredElement("#calendar-toggle").setAttribute("aria-expanded", "false");
}

function renderCalendar() {
  const select = requiredElement<HTMLSelectElement>("#calendar-month");
  if (!select.value) return;
  const [year, month] = select.value.split("-").map(Number);
  const offset = (new Date(Date.UTC(year, month - 1, 1)).getUTCDay() + 6) % 7;
  const numDays = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const counts = new Map<string, number>();
  for (const row of state.dashboard?.rows || []) {
    const key = row.entry_date;
    if (key?.startsWith(select.value + "-")) counts.set(key, (counts.get(key) || 0) + 1);
  }
  const cells = [..."一二三四五六日"].map((day) => `<span>${day}</span>`);
  if (offset) cells.push(`<span style="grid-column: span ${offset}" aria-hidden="true"></span>`);
  for (let i = 1; i <= numDays; i++) {
    const key = `${select.value}-${String(i).padStart(2, "0")}`;
    const count = counts.get(key) || 0;
    const label = `${key}，${count ? `${count} 条记录` : "无记录"}`;
    cells.push(`<button type="button" data-calendar-day="${key}" title="${label}" aria-label="${label}"
      aria-pressed="${selectedDay === key}" ${key === state.meta?.today ? 'aria-current="date"' : ""}
      ${count ? "" : "disabled"}>${i}</button>`);
  }
  requiredElement(".calendar-grid").innerHTML = cells.join("");
  requiredElement(".calendar-hint").textContent = `本月有 ${counts.size} 个出车日，圆点标记符合筛选的日期`;
  requiredElement<HTMLButtonElement>('[data-month-step="prev"]').disabled = select.selectedIndex >= select.length - 1;
  requiredElement<HTMLButtonElement>('[data-month-step="next"]').disabled = select.selectedIndex <= 0;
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

function locatePriceIssue(select: HTMLSelectElement, index: number) {
  const row = state.dashboard?.rows.find(item => String(item.id) === select.options[index]?.value);
  if (!row || !syncBoardActions()) {
    resetPriceReview();
    toast("筛选条件已修改，请先查询");
    return;
  }
  jumpToDay(row.entry_date || "未填日期");
  select.selectedIndex = index;
  const last = select.options.length - 1;
  requiredElement("#price-locate").textContent = last === 1 ? "定位记录" : index === last ? "回到首条" : "下一条";
  const targets = $$(`#detail-table [data-amount-id="${row.id}"]`);
  for (const element of targets) element.closest("tr, .mob-row")?.classList.add("price-review-target");
  const visible = targets.find(button => button.getClientRects().length) ?? targets[0];
  visible?.focus({ preventScroll: true });
  visible?.scrollIntoView({ block: "center", inline: "nearest" });
}

viewBoard.addEventListener("input", (event) => {
  if (closest(event.target, "#filter-form")) syncBoardActions();
});

viewBoard.addEventListener("change", (event) => {
  const review = closest<HTMLSelectElement>(event.target, "#price-review");
  if (review && review.selectedIndex > 0) return locatePriceIssue(review, review.selectedIndex);
  const jump = closest<HTMLSelectElement>(event.target, "#day-jump");
  if (jump) return jumpToDay(jump.value);
  if (closest(event.target, "#calendar-month")) return renderCalendar();
  if (closest(event.target, "#filter-form")) syncBoardActions();
});

viewBoard.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && $("#board-calendar:not([hidden])")) {
    closeCalendar();
    $("#calendar-toggle")?.focus();
  }
});

viewBoard.addEventListener("click", async (event) => {
  if (closest(event.target, "#retry-business-date")) {
    void checkBusinessDay?.(true);
    return;
  }
  if (closest(event.target, "#price-locate")) {
    const review = requiredElement<HTMLSelectElement>("#price-review");
    return locatePriceIssue(review, review.selectedIndex % (review.options.length - 1) + 1);
  }
  if (closest(event.target, "#calendar-toggle")) {
    const panel = requiredElement("#board-calendar");
    if (!panel.hidden) return closeCalendar();
    const month = requiredElement<HTMLSelectElement>("#calendar-month");
    month.value = selectedDay.slice(0, 7);
    if (!month.value) month.selectedIndex = 0;
    renderCalendar();
    panel.hidden = false;
    requiredElement("#calendar-toggle").setAttribute("aria-expanded", "true");
    month.focus({ preventScroll: true });
    return;
  }
  const step = closest(event.target, "[data-month-step]")?.dataset.monthStep;
  if (step) {
    const month = requiredElement<HTMLSelectElement>("#calendar-month");
    month.selectedIndex += step === "prev" ? 1 : -1;
    renderCalendar();
    return;
  }
  const date = closest(event.target, "[data-calendar-day]")?.dataset.calendarDay;
  if (date) {
    jumpToDay(date);
    $("#calendar-toggle")?.focus();
    return;
  }

  if (closest(event.target, "#filter-toggle")) {
    const open = requiredElement("#filter-fields").hidden;
    if (!open && !requiredElement<HTMLFormElement>("#filter-form").reportValidity()) return;
    expandFilters(open);
    return;
  }
  const reset = closest(event.target, "#filter-reset");
  const quick = closest(event.target, "[data-quick]")?.dataset.quick;
  if (reset || quick) {
    if (reset) {
      requiredElement<HTMLSelectElement>("#f-scope").value = "all";
      requiredElement<HTMLSelectElement>("#f-model").value = "";
      requiredElement<HTMLSelectElement>("#f-customer").value = "";
      requiredElement<HTMLInputElement>("#f-q").value = "";
      selectedDay = "";
      expandFilters(false);
    }
    submitBoardFilters({ ...readFilters(), quick: quick || "lunarYear" });
    return;
  }

  const groupKey = closest(event.target, "[data-group]")?.dataset.group;
  const group = BOARD_GROUPS.find(([key]) => key === groupKey)?.[0];
  if (group) {
    state.groupBy = group;
    $$("#group-tabs button").forEach((button) => {
      button.classList.toggle("is-active", button.dataset.group === group);
      button.setAttribute("aria-pressed", String(button.dataset.group === group));
    });
    renderGroupTable();
    return;
  }

  const metric = closest(event.target, "[data-metric]")?.dataset.metric;
  if (metric === "amount" || metric === "volume") {
    state.chartMetric = metric;
    $$("#chart-metric button").forEach((button) => {
      button.classList.toggle("is-active", button.dataset.metric === metric);
      button.setAttribute("aria-pressed", String(button.dataset.metric === metric));
    });
    renderChart();
    return;
  }

  if (closest(event.target, "#export-btn")) {
    if (usesBusinessDay(state.filters)) void checkBusinessDay?.(true);
    if (!allowedTab("entry") || !syncBoardActions()) return;
    window.location.href = `/api/export.csv?${filterParams()}`;
    return;
  }

  const page = closest(event.target, "#day-nav button[data-page]")?.dataset.page;
  if (page) {
    if (page === "today") {
      void checkBusinessDay?.(true);
      if (dateSync !== "ready") return toast("正在核对日期，请稍后再定位今天");
      return jumpToDay(state.meta?.today || "");
    }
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
    expandFilters(true);
    $("#f-from")?.focus();
    return;
  }
  expandFilters(false);
  submitBoardFilters(filters);
});

/* ---------------------------------------------------------------- 配置页 */

let pricingDirty: (() => boolean) | null = null;

async function refreshConfig() {
  const meta = state.meta;
  if (!meta) return;
  const updated = await api<MetaData>("/api/meta");
  if (state.meta !== meta) return;
  Object.assign(meta, updated);
  renderPriceTable();
  if (state.tab === "board") void loadDashboard();
  if (state.tab === "entry") {
    if (!savingRows) scheduleAmounts(0);
    void refreshRecent();
  }
}

let configSection = "names";

function hasConfigDraft() {
  if (!state.meta) return false;
  const inputs = viewConfig.querySelectorAll<HTMLInputElement>("#price-form input, .inline-add input");
  if (Array.from(inputs).some(input => input.value !== input.defaultValue || input.validity.badInput)) return true;
  return pricingDirty?.() ?? false;
}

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
  if (section === "rules" && !pricingDirty && state.meta) {
    pricingDirty = mountPricing(requiredElement("#pricing-editor"), state.meta, api, refreshConfig);
  }
}

function renderConfig() {
  const meta = state.meta;
  if (!meta) return;
  pricingDirty = null;

  requiredElement("#view-config").innerHTML = `
    <div class="stack">
      <nav class="segmented settings-nav" aria-label="设置分类">
        <button type="button" data-open-settings="names">客户与车型</button>
        <button type="button" data-open-settings="rules">计价规则</button>
        <button type="button" data-open-settings="prices">公式单价表</button>
      </nav>
      <div class="card" data-settings="rules" hidden>
        <div id="pricing-editor"></div>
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
          <p id="price-help" class="card-desc"></p></div>
        </div>
        <div>
          <form id="price-form">
            <div class="form-grid">
              <label class="field"><span>出车类型</span>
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
              <span class="hint">留空或填 * 表示全部。优先匹配客户和车型，其次按客户、车型、默认单价匹配。</span>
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
        <input type="text" id="new-${kind}" aria-label="新增${esc(label)}" placeholder="新增${esc(label)}" />
        <button class="btn btn-sm" type="button" data-add-dict="${kind}">添加</button>
      </div>
    </div>
  `;
}

function renderPriceTable() {
  const wrap = $("#price-table");
  const prices = state.meta?.prices;
  if (!wrap || !prices || !state.meta) return;
  const meta = state.meta;
  requiredElement("#price-help").textContent = meta.scopes.map(({ key, label }) => {
    const v = meta.pricing.versions.filter(item => item.scope === key && item.effective_from <= meta.today)
      .sort((a, b) => b.effective_from.localeCompare(a.effective_from) || b.id - a.id)[0];
    const plan = v?.plan ?? meta.pricing.base[key];
    if (plan.mode === "standard" || !/单价|\bprice\s*[(（]/i.test(plan.amount_formula + " " + plan.volume_formula)) {
      return label + "今日不使用单价表。";
    }
    return label + (plan.prices ? "使用版本保存的单价快照。" : "使用当前单价表。");
  }).join("") + "未发布版本的自定义公式若引用单价，修改这里会影响对应旧账。";

  wrap.innerHTML = prices.length
    ? `<div class="table-wrap stack-wrap">
        <table class="table stack-mobile">
          <thead><tr><th>出车类型</th><th>客户名称</th><th>车型</th><th class="num">单价（元/方）</th><th>备注</th><th class="num">操作</th></tr></thead>
          <tbody>
            ${prices
              .map(
                (price) => `
              <tr>
                <td data-label="类型">${price.scope === "pump" ? "泵车" : "搅拌车"}</td>
                <td data-label="客户">${price.customer_name === "*" ? "全部客户" : esc(price.customer_name)}</td>
                <td data-label="车型">${price.truck_model === "*" ? "全部车型" : esc(price.truck_model)}</td>
                <td data-label="元/方" class="num strong">${fmt(price.price)}</td>
                <td data-label="备注" class="muted wrap">${esc(price.note) || "—"}</td>
                <td><div class="row-actions"><button class="btn btn-sm btn-ghost" type="button" data-del-price="${price.id}">移除</button></div></td>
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

viewConfig.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.isComposing && closest(event.target, ".inline-add input")) {
    event.preventDefault();
    closest(event.target, ".inline-add")?.querySelector<HTMLButtonElement>("button")?.click();
  }
});

viewConfig.addEventListener("click", async (event) => {
  const section = closest(event.target, "[data-open-settings]")?.dataset.openSettings;
  if (section) {
    const hash = sectionHash(section);
    if (location.hash !== hash) history.replaceState(null, "", hash);
    return selectConfigSection(section);
  }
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
    const label = closest(event.target, ".chip")?.firstChild?.textContent || "";
    if (!window.confirm(`从候选项中移除「${label}」？已录入的记录不受影响。`)) return;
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

  const delPrice = closest(event.target, "[data-del-price]")?.dataset.delPrice;
  if (delPrice) {
    const price = state.meta?.prices.find(item => String(item.id) === delPrice);
    if (!price) return;
    const target = [price.scope === "pump" ? "泵车" : "搅拌车",
      price.customer_name === "*" ? "全部客户" : price.customer_name,
      price.truck_model === "*" ? "全部车型" : price.truck_model].join(" · ");
    if (!window.confirm(`确认移除单价？\n${target} · ${fmt(price.price)} 元/方\n使用该单价的历史记录可能会重新计价。`)) return;
    try {
      await api(`/api/prices/${delPrice}`, { method: "DELETE" });
      toast("已删除");
      await refreshConfig();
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
});

viewConfig.addEventListener("submit", async (event) => {
  const form = closest<HTMLFormElement>(event.target, "#price-form");
  if (!form) return;
  event.preventDefault();
  if (form.inert) return;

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
  const previous = state.meta?.prices.find(item => item.scope === body.scope &&
    item.customer_name === body.customer_name && item.truck_model === body.truck_model);
  if (globalPrice || body.price === 0 || (previous && previous.price !== body.price)) {
    const target = globalPrice ? "全部客户的默认单价" : body.customer_name + " / " + body.truck_model;
    const old = previous ? `从 ${previous.price} 元/方改为` : "设为";
    if (!window.confirm(`确认将${body.scope === "pump" ? "泵车" : "搅拌车"}的${target}${old} ${body.price} 元/方？`)) return;
  }

  form.inert = true;
  try {
    await api("/api/prices", { method: "POST", body });
    if (!form.isConnected) return;
    toast("单价已保存");
    form.reset();
    requiredElement<HTMLSelectElement>("#p-scope").value = body.scope;
    await refreshConfig();
  } catch (error) {
    toast(errorMessage(error), true);
  } finally {
    form.inert = false;
  }
});

async function refreshDicts(kind: DictKind) {
  await refreshConfig();
  if (!state.meta) return;
  const column = $(`.dict-column[data-kind="${kind}"]`);
  if (column) column.outerHTML = dictColumnHtml(kind, state.meta);
}

/* ---------------------------------------------------------------- 启动 */

boot().catch((error) => {
  clearAccess(errorMessage(error) || "初始化失败，请稍后重试");
});

function watchForNewBuild() {
  const build = document.querySelector<HTMLMetaElement>('meta[name="app-build"]')?.content.trim();
  if (!build) return;
  const notice = requiredElement("#build-notice");
  const reload = requiredElement<HTMLButtonElement>("#reload-build");
  let checking = false;
  let checkedAt = -Infinity;

  async function check() {
    if (document.hidden || checking || !notice.hidden || Date.now() - checkedAt < 60_000) return;
    checking = true;
    checkedAt = Date.now();
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 8_000);
    try {
      const response = await fetch("/api/health", {
        credentials: "same-origin", cache: "no-store", signal: controller.signal,
      });
      if (!response.ok) return;
      const result = await response.json();
      const latest = typeof result?.build === "string" ? result.build.trim() : "";
      if (result?.ok === true && latest && latest !== build) notice.hidden = false;
    } catch {
      // 断网时不打断录入，下次切换时再检查。
    } finally {
      window.clearTimeout(timeout);
      checking = false;
    }
  }

  document.addEventListener("visibilitychange", check);
  window.addEventListener("pageshow", (event) => { if (event.persisted) void check(); });
  window.addEventListener("hashchange", check);
  requiredElement("#tabs").addEventListener("click", check);
  requiredElement("#go-entry").addEventListener("click", check);
  reload.addEventListener("click", () => {
    if (savingRows || $("#pricing-editor")?.inert || $("#price-form")?.inert) {
      return toast("正在保存，请稍后再刷新");
    }
    if (hasEntryDraft() || hasConfigDraft()) {
      return toast("有未保存的录入或配置，请先保存或撤销更改，再刷新页面");
    }
    reload.disabled = true;
    window.location.reload();
  });
}

watchForNewBuild();
