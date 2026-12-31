import type { MetaData, PricingPlan, PricingPreview, PricingVersion, Scope, UnitPrice } from "../shared/types.js";

type Request = <T>(path: string, options?: { method?: string; body?: unknown }) => Promise<T>;
type ExceptionDraft = { customer: string; from: string; rate: string; minimum: string };
type Sample = {
  entry_date: string; customer_name: string; truck_model: string;
  volume: string; remark: string; amount_override: string;
};
type Draft = {
  from: string;
  mode: PricingPlan["mode"];
  rate: string;
  minimum: string;
  exceptions: ExceptionDraft[];
  decimals: string;
  volumeFormula: string;
  amountFormula: string;
  frozenPrices?: UnitPrice[];
  keepPrices: boolean;
};
type PreviewInput = {
  scope: Scope;
  effective_from: string;
  plan: PricingPlan;
  sample: Omit<Sample, "volume" | "amount_override"> & { volume: number | null; amount_override: number | null };
};

function html(value: unknown) {
  return String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

function number(value: number) {
  return value.toLocaleString("zh-CN", { maximumFractionDigits: 4 });
}

function difference(value: number) {
  return `${value > 0 ? "+" : ""}${number(value)} 元`;
}

function describe(plan: PricingPlan) {
  if (plan.mode === "formula") return "自定义公式";
  return `${number(plan.rate)} 元/方 · ${plan.minimum ? `最低 ${number(plan.minimum)} 元` : "无最低收费"}${
    plan.exceptions.length ? ` · ${plan.exceptions.length} 条客户专价` : ""
  }`;
}

function coverage(start: string, end: string | null) {
  return end ? `${start} 至 ${end}（不含结束日）` : `自 ${start} 起`;
}

function draftFrom(plan: PricingPlan, from: string, fallback: string, previous?: Draft): Draft {
  const standard = plan.mode === "standard";
  return {
    from, mode: plan.mode, decimals: String(plan.amount_decimals), volumeFormula: plan.volume_formula,
    rate: standard ? String(plan.rate) : previous?.rate ?? "",
    minimum: standard ? String(plan.minimum) : previous?.minimum ?? "0",
    exceptions: standard ? plan.exceptions.map((row) => ({
      customer: row.customer, from: row.from, rate: String(row.rate ?? ""), minimum: String(row.minimum ?? ""),
    })) : previous?.exceptions ?? [],
    amountFormula: standard ? previous?.amountFormula ?? fallback : plan.amount_formula,
    frozenPrices: standard ? previous?.frozenPrices : plan.prices,
    keepPrices: standard ? previous?.keepPrices ?? false : Boolean(plan.prices),
  };
}


function feeHint(rate: number, minimum: number) {
  if (!rate) return minimum ? `每次固定收取 ${number(minimum)} 元。` : "当前收费为零元。";
  if (!minimum) return "按实际方量计费，不设起步价。";
  const cutoff = minimum / rate;
  if (Math.abs(cutoff * 1000 - Math.round(cutoff * 1000)) < 1e-7) {
    return `${number(cutoff)} 方以内收 ${number(minimum)} 元，超过 ${number(cutoff)} 方按全部方量计费。`;
  }
  return `方量乘单价，低于 ${number(minimum)} 元时按起步价收。`;
}

function overview(plan: PricingPlan, day: string) {
  if (plan.mode === "formula") return `<div class="price-heading">
      <h3>按自定义规则收费</h3>
      <button type="button" data-pricing-action="edit" class="btn btn-sm">修改规则</button>
    </div>
    <p>输入客户和方量即可试算。点击修改规则可更换计价方式。</p>`;
  const rows = plan.exceptions.map((row, i) => ({ ...row, i }));
  const current = rows.filter(row => row.from <= day &&
    !rows.some(other => other.customer === row.customer && other.from > row.from && other.from <= day));
  const other = rows.filter(row => !current.includes(row));
  const client = (row: typeof rows[number]) => {
    const minimum = row.minimum ?? plan.minimum;
    return `<li class="price-person">
      <div><b>${html(row.customer)}</b>
        <span>${html(row.from)} 起${row.from > day ? " · 待生效" : current.includes(row) ? "" : " · 已替代"}</span>
      </div>
      <div class="price-client-terms">
        <b>${number(row.rate ?? plan.rate)} 元/方</b>
        <span>${minimum ? "起步 " + number(minimum) + " 元" : "无起步价"}</span>
      </div>
      <div class="price-client-actions">
        ${current.includes(row) ? `<button type="button" class="btn btn-sm" data-try-client="${row.i}">试算</button>` : ""}
        <button type="button" class="btn btn-sm" data-edit-client="${row.i}">修改</button>
      </div>
    </li>`;
  };
  return `<div class="price-heading">
      <h3>通用价</h3>
      <button type="button" class="btn btn-sm" data-pricing-action="edit">调整通用价</button>
    </div>
    <div class="price-numbers">
      <div><span>每方单价</span><strong>${number(plan.rate)}</strong> 元</div>
      <div><span>起步价</span>${plan.minimum ? `<strong>${number(plan.minimum)}</strong> 元` : "<strong>无</strong>"}</div>
    </div>
    <p class="price-explain">${feeHint(plan.rate, plan.minimum)}</p>
    <div class="price-heading price-subheading">
      <h3>客户专价</h3>
      <button type="button" class="btn btn-sm btn-ghost" data-pricing-action="add-exception" ${rows.length >= 200 ? "disabled" : ""}>＋ 添加专价</button>
    </div>
    ${current.length ? `<ul class="price-clients">${current.map(client).join("")}</ul>` : "<p>今天所有客户都按通用价收费。</p>"}
    ${other.length ? `<details><summary>其他时段的专价（${other.length}）</summary>
      <ul class="price-clients">${other.map(client).join("")}</ul></details>` : ""}`;
}

function specialPrice(row: ExceptionDraft) {
  return [row.customer.trim() || "新客户", row.from ? row.from + " 起" : "",
    row.rate ? number(Number(row.rate)) + " 元/方" : "",
    row.minimum ? (Number(row.minimum) ? "起步 " + number(Number(row.minimum)) + " 元" : "无起步价") : "",
  ].filter(Boolean).join(" · ");
}

function exceptionHtml(row: ExceptionDraft, index: number) {
  return `<details class="price-client" data-pricing-exception="${index}" ${!row.customer ? "open" : ""}>
    <summary>${html(specialPrice(row))}</summary>
    <div class="price-exception">
    <label class="field"><span>客户名称</span>
      <input type="text" data-field="customer" data-dict="customer" autocomplete="off" value="${html(row.customer)}" placeholder="输入或选择客户" required />
    </label>
    <label class="field"><span>专价起始日</span>
      <input type="date" data-field="from" value="${html(row.from)}" required />
    </label>
    <label class="field"><span>单价（元/方）</span>
      <input type="number" data-field="rate" inputmode="decimal" min="0" step="any" value="${html(row.rate)}" placeholder="跟随通用价" />
    </label>
    <label class="field"><span>起步价（元）</span>
      <input type="number" data-field="minimum" inputmode="decimal" min="0" step="any" value="${html(row.minimum)}" placeholder="跟随通用价" />
    </label>
    <button type="button" class="btn btn-ghost btn-sm" data-pricing-action="remove-exception" aria-label="移除第 ${index + 1} 条专价">移除这条专价</button>
    </div></details>`;
}

function sampleHtml(sample: Sample, day: string) {
  const input = (key: keyof Sample, label: string, attrs: string) =>
    `<label class="field"><span>${label}</span>
      <input data-pricing-sample="${key}" value="${html(sample[key])}" ${attrs} />
    </label>`;
  const expanded = sample.truck_model || sample.remark || sample.amount_override || day !== sample.entry_date;
  return `<div class="price-grid price-pair">
    ${input("volume", "方量（方）", 'type="number" min="0" step="any" inputmode="decimal" placeholder="可按备注算"')}
    ${input("customer_name", "客户", 'type="text" data-dict="customer" autocomplete="off" placeholder="通用价"')}
  </div>
  <details id="pricing-extra" ${expanded ? "open" : ""}>
    <summary>日期、车型、备注和手填金额</summary>
    <div class="price-grid">
      ${input("entry_date", "出车日期", 'type="date" required')}
      ${input("truck_model", "车型", 'type="text" data-dict="truck_model" autocomplete="off" placeholder="可选"')}
      <label class="field"><span>备注</span>
        <textarea data-pricing-sample="remark" rows="1" placeholder="算式可分行填写">${html(sample.remark)}</textarea>
      </label>
      ${input("amount_override", "手填金额（元）", 'type="number" min="0" step="any" inputmode="decimal" placeholder="填写后优先使用"')}
    </div>
  </details>`;
}

function impactHtml(input: PreviewInput, result: PricingPreview) {
  const sample = result.sample;
  const day = input.sample.entry_date;
  const applicable = day >= input.effective_from && (!result.end_before || day < result.end_before);
  const sampleNote = input.sample.amount_override !== null ? "这笔采用手填金额。" : "";
  const cases = result.examples || [];
  return `
    ${sample && !sample.error ? `<div class="price-trial">
      <span>试算金额 · ${number(sample.volume)} 方</span>
      <div><strong>${number(sample.after)} 元</strong><span>${sample.before == null ? "原规则无法试算" :
        `原价 ${number(sample.before)} 元${sample.before_volume != null && sample.before_volume !== sample.volume ? "（" + number(sample.before_volume) + " 方）" : ""}`}</span></div>
      ${sample.after === 0 && input.sample.amount_override === null ? "<p><b>试算为零元，请核对单价和计价规则。</b></p>" : ""}
      ${sampleNote ? `<p>${sampleNote}</p>` : ""}
      ${!applicable ? "<p>这天不在本次调价范围内，试算沿用当天的原价。</p>" : ""}
      ${sample.detail ? `<details><summary>查看计算过程</summary><p>${html(sample.detail)}</p></details>` : ""}
    </div>` : ""}
    <div class="price-impact">
      <h3>历史账单影响</h3>
      <p>${html(coverage(input.effective_from, result.end_before))}</p>
      <div class="price-change">
        <span>${number(result.before)} 元 → ${number(result.after)} 元</span>
        <strong>差额 ${difference(result.delta)}</strong>
      </div>
      <p>共 ${result.affected} 笔，金额变化 <b>${result.changed}</b> 笔。手填 ${result.manual} 笔保持原价，零方量 ${result.zero_volume} 笔。</p>
      ${cases.length < result.changed ? `<p>下方列出最近 ${cases.length} 笔变化，合计包含全部变化。</p>` : ""}
      ${cases.length ? `<ul class="price-examples">${cases.map((item) => `
        <li><div><strong>${html(item.customer || "未填客户")}</strong>
          <span>${html(item.date)} · ${number(item.volume)} 方 · #${item.id}</span></div>
          <b>${number(item.before)} → ${number(item.after)} 元</b></li>`).join("")}</ul>` : ""}
    </div>`;
}

export function mountPricing(root: HTMLElement, meta: MetaData, api: Request, onSaved: () => Promise<void>): () => boolean {
  const field = <T extends HTMLElement = HTMLElement>(selector: string) => root.querySelector<T>(selector)!;
  const versions = (key: Scope) => meta.pricing.versions.filter((item) => item.scope === key)
    .sort((a, b) => b.effective_from.localeCompare(a.effective_from) || b.id - a.id);
  const active = (key: Scope, day: string) => versions(key).find((item) => item.effective_from <= day);
  const initial = (key: Scope) => {
    const base = meta.pricing.base[key];
    const current = active(key, meta.today)?.plan ?? base;
    const formula = meta.formulas[key].amount_formula;
    return draftFrom(current, meta.today, formula, draftFrom(base, meta.today, formula));
  };
  const newSample = (): Sample => ({
    entry_date: meta.today, customer_name: "", truck_model: "", volume: "20", remark: "", amount_override: "",
  });
  const drafts = { pump: initial("pump"), mixer: initial("mixer") };
  const originals = { pump: JSON.stringify(drafts.pump), mixer: JSON.stringify(drafts.mixer) };
  const samples = { pump: newSample(), mixer: newSample() };
  const changed = (key: Scope) => JSON.stringify(drafts[key]) !== originals[key];
  const label = (key: Scope) => meta.scopes.find((item) => item.key === key)?.label ?? key;
  let scope: Scope = "pump";
  let generation = 0;
  let saving = false;
  let pending = false;
  let preview: { input: PreviewInput; result: PricingPreview } | undefined;
  let formulaFocus = "pricing-amount-formula";

  function historyHtml() {
    const current = active(scope, meta.today);
    const list = versions(scope);
    const seen = new Set<string>();
    function versionRow(version?: PricingVersion) {
      const plan = version?.plan ?? meta.pricing.base[scope];
      const date = version?.effective_from;
      const tag = current?.id === version?.id ? "当前执行" : date && seen.has(date)
        ? "同日已替代" : date && date > meta.today ? "待生效" : "";
      if (date) seen.add(date);
      return `<li>
        <div><b>${date ? html(date) : "初始规则"}${version ? ` · #${version.id}` : ""}</b>
          ${tag ? `<span class="badge">${tag}</span>` : ""}
          <p>${html(describe(plan))}</p>
          ${plan.mode === "formula" ? `<details><summary>查看公式</summary><code>${html(plan.amount_formula)}</code></details>` : ""}
        </div>
        <button type="button" class="btn btn-sm" data-pricing-use="${version?.id ?? "base"}">套用为草稿</button>
      </li>`;
    }
    return `<details id="pricing-history">
      <summary>调价记录（${list.length + 1}）</summary>
      <p>套用会保留所选生效日。预览并保存后才会新增版本。</p>
      <ul>${list.map(versionRow).join("")}${versionRow()}</ul>
    </details>`;
  }


  let quoteTimer = 0;
  const editing = { pump: false, mixer: false };

  function quickQuote(delay = 0) {
    window.clearTimeout(quoteTimer);
    const request = ++generation;
    const sample = samples[scope];
    const outlet = field("#pricing-results");
    const valid = () => request === generation && outlet.isConnected && !editing[scope];
    outlet.textContent = "正在试算…";
    const bad = root.querySelectorAll<HTMLInputElement>("[data-pricing-sample]");
    if (Array.from(bad).some(input => !input.validity.valid)) {
      outlet.textContent = "请检查试算金额、方量和出车日期。";
      return;
    }
    const row = { ...sample, scope };
    quoteTimer = window.setTimeout(async () => {
      if (!valid()) return;
      try {
        type Quote = { amount: number; volume: number; detail: string; missing: boolean; error: string };
        const { rows: [q] } = await api<{ rows: Quote[] }>("/api/pricing/quote", { method: "POST", body: { rows: [row] } });
        if (!valid()) return;
        if (q.error || q.missing) throw new Error(q.error || "未匹配到单价，请核对客户和车型");
        const selected = active(row.scope, row.entry_date)?.plan ?? meta.pricing.base[row.scope];
        const term = row.amount_override ? "手填金额" : row.customer_name.trim() || (selected.mode === "standard" ? "通用价" : "按规则计算");
        outlet.innerHTML = `<div class="price-trial">
          <span>${html(term)} · ${number(q.volume)} 方 · ${html(row.entry_date)}</span>
          <div><strong>${number(q.amount)} 元</strong></div>
          <details><summary>查看计算过程</summary><p>${html(q.detail)}</p></details>
        </div>`;
      } catch (error) {
        if (!valid()) return;
        outlet.replaceChildren();
        showError(error instanceof Error ? error.message : String(error));
      }
    }, delay);
  }

  function editor(draft: Draft) {
    const standard = draft.mode === "standard";
    return `<div class="price-heading">
      <h3>调整${html(label(scope))}价格</h3>
      <button type="button" class="btn btn-sm" data-pricing-action="reset">取消修改</button>
    </div>
    <div class="price-grid price-pair" ${standard ? "" : "hidden"}>
      <label class="field"><span>每方单价（元）</span>
        <input id="pricing-rate" data-draft="rate" type="number" inputmode="decimal" min="0" step="any" value="${html(draft.rate)}" required />
      </label>
      <label class="field"><span>起步价（元）</span>
        <input id="pricing-minimum" data-draft="minimum" type="number" inputmode="decimal" min="0" step="any" value="${html(draft.minimum)}" required />
      </label>
    </div>
    <p class="price-explain" ${standard ? "" : "hidden"}></p>
    <label class="field price-date"><span>新价格从哪天开始执行？</span>
      <input id="pricing-from" data-draft="from" type="date" value="${html(draft.from)}" required />
    </label>
    <p class="price-interval" aria-live="polite"></p>
    <div ${standard ? "" : "hidden"}>
      <div class="price-heading price-subheading">
        <h3>客户专价</h3>
        <button type="button" class="btn btn-sm" data-pricing-action="add-exception" ${draft.exceptions.length >= 200 ? "disabled" : ""}>＋ 添加专价</button>
      </div>
      ${draft.exceptions.length ? `<p>只填不同的价格，留空的跟随通用价。新版本生效前的账单不变。</p>
        ${draft.exceptions.map(exceptionHtml).join("")}` : "<p>所有客户都用通用价。</p>"}
    </div>
    <details id="pricing-advanced" ${standard ? "" : "open"}>
      <summary>高级设置</summary>
      <div class="segmented price-modes" aria-label="计价方式">
        <button type="button" class="${standard ? "is-active" : ""}" data-pricing-mode="standard" aria-pressed="${standard}">按方计价</button>
        <button type="button" class="${standard ? "" : "is-active"}" data-pricing-mode="formula" aria-pressed="${!standard}">自定义公式</button>
      </div>
      <div ${standard ? "hidden" : ""}>
        <label class="field"><span>金额公式</span>
          <textarea id="pricing-amount-formula" data-draft="amountFormula" rows="5" spellcheck="false" required>${html(draft.amountFormula)}</textarea>
        </label>
        ${draft.frozenPrices ? `<label class="price-snapshot">
          <input type="checkbox" id="pricing-keep" ${draft.keepPrices ? "checked" : ""} />
          沿用此版本保存的 ${draft.frozenPrices.length} 条单价
        </label>` : ""}
        <p>${draft.frozenPrices ? "取消勾选后，将使用本次保存时的单价表。" : "公式引用的单价以保存时为准。"}后续调价需保存新版本。</p>
        <button type="button" class="btn btn-sm" data-pricing-action="original">填入初始公式</button>
      </div>
      <label class="field price-date"><span>金额精度</span>
        <select id="pricing-decimals" data-draft="decimals">
          ${[0,1,2,3,4].map(n => `<option value="${n}" ${draft.decimals === String(n) ? "selected" : ""}>${n ? `保留 ${n} 位小数` : "取整"}</option>`).join("")}
        </select>
      </label>
      <label class="field price-date"><span>未填方量时执行的公式</span>
        <textarea id="pricing-volume-formula" data-draft="volumeFormula" rows="2" spellcheck="false" required>${html(draft.volumeFormula)}</textarea>
      </label>
      <p>已保存的方量保持原值。</p>
      <div class="price-variables">${meta.variables.map(name =>
        `<button type="button" class="btn btn-sm" data-price-var="${html(name)}">${html(name)}</button>`).join("")}</div>
      <details><summary>函数用法</summary>
        ${meta.functions.map(fn => `<p><code>${html(fn.syntax)}</code> ${html(fn.description)}</p>`).join("")}
      </details>
    </details>`;
  }

  function render() {
    const draft = drafts[scope];
    const plan = active(scope, meta.today)?.plan ?? meta.pricing.base[scope];
    const edit = editing[scope];
    const scheduled = versions(scope).filter(v => v.effective_from > meta.today).at(-1);
    formulaFocus = "pricing-amount-formula";
    root.classList.add("pricing");
    root.innerHTML = `
      <div class="price-top">
        <div class="segmented" aria-label="出车类型">
          ${meta.scopes.map(({ key, label }) => `<button type="button" data-pricing-scope="${key}"
            class="${scope === key ? "is-active" : ""}" aria-pressed="${scope === key}">${html(label)}</button>`).join("")}
        </div>
        <span>${edit ? "当前执行 · " + html(describe(plan)) : "当前执行 · " + html(meta.today)}</span>
      </div>
      <div id="pricing-notice" role="status" hidden></div>
      <div class="price-layout">
        <section class="price-editor">
          ${edit ? editor(draft) : overview(plan, meta.today)}
          ${!edit && scheduled ? `<p class="price-scheduled">${html(scheduled.effective_from)} 起按新价执行，可在调价记录中查看。</p>` : ""}
        </section>
        <section class="price-sandbox" tabindex="-1">
          <div class="price-heading">
            <h3>${edit ? "试算新价格" : "算一笔"}</h3>
            <span>不会记入账本</span>
          </div>
          ${sampleHtml(samples[scope], edit ? draft.from : meta.today)}
          ${edit ? `<button type="button" class="btn btn-primary" data-pricing-action="preview">试算并预览调价影响</button>` : ""}
          <div id="pricing-error" role="alert" hidden></div>
          <div id="pricing-results" aria-live="polite"></div>
          ${edit ? `<div class="price-confirm">
            <span id="pricing-state" role="status"></span>
            <button type="button" class="btn btn-primary" data-pricing-action="save" disabled hidden>确认保存</button>
          </div>` : ""}
        </section>
      </div>
      ${historyHtml()}`;
    updateStatus();
    if (!edit) quickQuote();
  }

  function updateStatus(note = "") {
    for (const el of root.querySelectorAll<HTMLElement>("[data-pricing-scope]")) {
      const key = el.dataset.pricingScope as Scope;
      el.classList.toggle("price-dirty", changed(key));
      el.setAttribute("aria-label", label(key) + (changed(key) ? "（未保存）" : ""));
    }
    const notice = field("#pricing-notice");
    notice.hidden = !note || editing[scope];
    notice.textContent = note;
    if (!editing[scope]) return;
    const draft = drafts[scope];
    const previous = active(scope, draft.from);
    const next = versions(scope).filter((item) => item.effective_from > draft.from).at(-1);
    const same = previous?.effective_from === draft.from;
    field(".price-interval").textContent = draft.from ? [
      same ? "同日已有版本，新版将优先生效。" : "",
      draft.from !== meta.today ? `当日原价为 ${describe(previous?.plan ?? meta.pricing.base[scope])}。` : "",
      next ? `${next.effective_from} 起仍按后续版本执行。` : "",
    ].join("") : "";
    field(".price-explain").textContent = draft.rate && draft.minimum && Number(draft.rate) >= 0 && Number(draft.minimum) >= 0
      ? feeHint(Number(draft.rate), Number(draft.minimum)) : "";
    field('[data-pricing-action="save"]').hidden = !preview;
    field("#pricing-state").textContent = note || (pending ? "正在试算…" : preview ? "请核对生效日期和历史影响" : "预览通过后可保存");
    field<HTMLButtonElement>('[data-pricing-action="preview"]').disabled = pending || saving;
    field<HTMLButtonElement>('[data-pricing-action="save"]').disabled = !preview || saving;
  }

  function showError(message: string) {
    const error = field("#pricing-error");
    error.textContent = message;
    error.hidden = !message;
  }

  function invalidate() {
    window.clearTimeout(quoteTimer);
    ++generation;
    preview = undefined;
    pending = false;
    showError("");
    root.querySelector("[aria-invalid]")?.removeAttribute("aria-invalid");
    root.querySelector(".price-field-error")?.remove();
    field("#pricing-results").replaceChildren();
    updateStatus();
  }

  function readInput(): PreviewInput {
    const draft = drafts[scope];
    const sample = samples[scope];
    function fail(selector: string, message: string): never {
      const target = field(selector);
      const details = target.closest("details");
      if (details) details.open = true;
      target.setAttribute("aria-invalid", "true");
      const explanation = document.createElement("small");
      explanation.className = "price-field-error";
      explanation.textContent = message;
      target.after(explanation);
      target.focus();
      throw new Error(message);
    }
    function amount(value: string, selector: string, optional = false) {
      const el = field<HTMLInputElement>(selector);
      if (!value.trim() && optional && !el.validity.badInput) return null;
      if (!value.trim() || !Number.isFinite(Number(value)) || Number(value) < 0 || el.validity.badInput) {
        fail(selector, "请填写有效的非负数字。");
      }
      const n = Number(value);
      if (!el.dataset.pricingSample && (n > 99999999 || Math.abs(n - Math.round(n * 100) / 100) > 1e-8)) {
        fail(selector, "价格不能超过 99,999,999 元，最多保留两位小数。");
      }
      return n;
    }
    if (!draft.from) fail("#pricing-from", "请选择生效日期。");
    if (!draft.volumeFormula.trim()) fail("#pricing-volume-formula", "方量公式不能为空。");
    const common = { amount_decimals: Number(draft.decimals), volume_formula: draft.volumeFormula.trim() };
    let plan: PricingPlan;
    if (draft.mode === "standard") {
      const rate = amount(draft.rate, "#pricing-rate")!;
      const minimum = amount(draft.minimum, "#pricing-minimum")!;
      const seen = new Set<string>();
      const exceptions = draft.exceptions.map((row, i) => {
        const selector = (key: string) => `[data-pricing-exception="${i}"] [data-field="${key}"]`;
        const customer = row.customer.trim();
        if (!customer || customer === "*" || customer.length > 128) {
          fail(selector("customer"), `第 ${i + 1} 条专价需填写具体客户名称，最多 128 字。`);
        }
        if (!row.from) fail(selector("from"), `请选择第 ${i + 1} 条专价的起始日。`);
        const key = JSON.stringify([customer, row.from]);
        if (seen.has(key)) fail(selector("customer"), `客户「${customer}」在 ${row.from} 已有专价，请合为一条。`);
        seen.add(key);
        const rate = amount(row.rate, selector("rate"), true);
        const minimum = amount(row.minimum, selector("minimum"), true);
        if (rate === null && minimum === null) fail(selector("rate"), "客户专价至少需要填写单价或最低收费。");
        return { customer, from: row.from, rate, minimum };
      });
      plan = { mode: "standard", rate, minimum, exceptions, ...common };
    } else {
      if (!draft.amountFormula.trim()) fail("#pricing-amount-formula", "金额公式不能为空。");
      plan = { mode: "formula", amount_formula: draft.amountFormula.trim(), ...common };
      if (draft.keepPrices && draft.frozenPrices) plan.prices = draft.frozenPrices;
    }
    if (!sample.entry_date) fail('[data-pricing-sample="entry_date"]', "请选择样例出车日期。");
    return {
      scope, effective_from: draft.from, plan,
      sample: {
        ...sample, customer_name: sample.customer_name.trim(), truck_model: sample.truck_model.trim(),
        volume: amount(sample.volume, '[data-pricing-sample="volume"]', true),
        amount_override: amount(sample.amount_override, '[data-pricing-sample="amount_override"]', true),
      },
    };
  }

  async function runPreview() {
    if (pending || saving) return;
    invalidate();
    const request = generation;
    try {
      const input = readInput();
      pending = true;
      updateStatus();
      const result = await api<PricingPreview>("/api/pricing/preview", { method: "POST", body: input });
      if (generation !== request || !root.isConnected) return;
      field("#pricing-results").innerHTML = impactHtml(input, result);
      if (!result.sample || result.sample.error) throw new Error(result.sample?.error || "未取得样例试算结果");
      if (!result.token) throw new Error("未取得有效预览，请重试");
      preview = { input, result };
    } catch (error) {
      if (generation === request) showError(`试算未通过。${error instanceof Error ? error.message : String(error)}`);
    } finally {
      if (generation === request) {
        pending = false;
        updateStatus();
      }
    }
  }

  async function save() {
    if (saving || !preview) return;
    const { input, result } = preview;
    const message = [
      `确认保存${label(scope)}计价规则？`,
      coverage(input.effective_from, result.end_before),
      describe(input.plan),
      `${result.changed} 笔历史账单金额变化，合计 ${difference(result.delta)}。`,
      `${result.manual} 笔手填金额不变。`,
    ].join("\n");
    if (!window.confirm(message)) return;
    saving = true;
    root.inert = true;
    updateStatus("正在保存…");
    let saved: PricingVersion | undefined;
    try {
      saved = await api<PricingVersion>("/api/pricing/versions", { method: "POST", body: { ...input, token: result.token } });
      if (!root.isConnected) return;
      preview = undefined;
      await onSaved();
      if (!root.isConnected) return;
      drafts[scope] = initial(scope);
      originals[scope] = JSON.stringify(drafts[scope]);
      samples[scope] = newSample();
      editing[scope] = false;
      render();
      updateStatus(`已保存版本 #${saved.id}，${saved.effective_from} 起生效`);
    } catch (error) {
      if (!root.isConnected) return;
      invalidate();
      const warning = error instanceof Error ? error.message : String(error);
      if (saved) {
        originals[scope] = JSON.stringify(drafts[scope]);
        showError(`版本 #${saved.id} 已保存，刷新数据失败。请重新加载页面，避免重复保存。${warning}`);
      } else {
        showError(`未能确认保存结果。${warning} 请重新预览。`);
      }
    } finally {
      saving = false;
      root.inert = false;
      if (root.isConnected && editing[scope]) {
        field<HTMLButtonElement>('[data-pricing-action="preview"]').disabled = false;
        if (!saved) updateStatus();
      }
    }
  }

  function change(event: Event) {
    const input = event.target;
    if (saving || !(input instanceof HTMLInputElement || input instanceof HTMLSelectElement || input instanceof HTMLTextAreaElement)) return;
    const draft = drafts[scope];
    const { draft: key, pricingSample, field: column } = input.dataset;
    if (input.id === "pricing-keep" && input instanceof HTMLInputElement) {
      if (draft.keepPrices === input.checked) return;
      draft.keepPrices = input.checked;
    } else if (key === "rate" || key === "minimum" || key === "from" || key === "decimals" || key === "amountFormula" || key === "volumeFormula") {
      if (draft[key] === input.value && !input.validity.badInput) return;
      if (key === "from" && samples[scope].entry_date === draft.from) {
        samples[scope].entry_date = input.value;
        field<HTMLInputElement>('[data-pricing-sample="entry_date"]').value = input.value;
      }
      draft[key] = input.value;
    } else if (pricingSample) {
      const sampleKey = pricingSample as keyof Sample;
      if (samples[scope][sampleKey] === input.value && !input.validity.badInput) return;
      samples[scope][sampleKey] = input.value;
    } else if (column) {
      const row = draft.exceptions[Number(input.closest<HTMLElement>("[data-pricing-exception]")?.dataset.pricingException)];
      const col = column as keyof ExceptionDraft;
      if (!row || (row[col] === input.value && !input.validity.badInput)) return;
      const oldName = row.customer;
      const oldFrom = row.from;
      row[col] = input.value;
      input.closest("details")!.querySelector("summary")!.textContent = specialPrice(row);
      // 试算跟随正在调整的客户。用户另外指定试算对象或日期时予以保留。
      const sample = samples[scope];
      if (!sample.customer_name || sample.customer_name === oldName) {
        sample.customer_name = row.customer;
        field<HTMLInputElement>('[data-pricing-sample="customer_name"]').value = row.customer;
        if (row.from && (sample.entry_date === draft.from || sample.entry_date === oldFrom)) {
          sample.entry_date = row.from > draft.from ? row.from : draft.from;
          field<HTMLInputElement>('[data-pricing-sample="entry_date"]').value = sample.entry_date;
          if (sample.entry_date > draft.from) field<HTMLDetailsElement>("#pricing-extra").open = true;
        }
      }
    } else return;
    invalidate();
    if (!editing[scope]) quickQuote(240);
  }

  root.addEventListener("input", change);
  root.addEventListener("change", change);
  root.addEventListener("focusin", (event) => {
    if (event.target instanceof HTMLTextAreaElement && event.target.dataset.draft) formulaFocus = event.target.id;
  });
  root.addEventListener("click", (event) => {
    if (saving || !(event.target instanceof Element)) return;
    const button = event.target.closest("button");
    if (!button || button.disabled) return;
    const { pricingAction: action, pricingMode: mode, pricingScope: key, pricingUse: version, priceVar } = button.dataset;
    if (action === "preview") return void runPreview();
    if (action === "save") return void save();
    const draft = drafts[scope];
    const { tryClient, editClient } = button.dataset;
    if (tryClient !== undefined) {
      const sample = samples[scope];
      sample.customer_name = draft.exceptions[Number(tryClient)].customer;
      sample.amount_override = "";
      sample.entry_date = meta.today;
      if (!sample.volume && !sample.remark) sample.volume = "20";
      invalidate();
      render();
      field(".price-sandbox").focus({ preventScroll: true });
      field(".price-sandbox").scrollIntoView({ block: "nearest" });
      return;
    }
    // 先让原面板的试算失效，再切换编辑状态或车型。
    if (key === scope || mode === draft.mode) return;
    if (action === "edit" || editClient !== undefined) {
      invalidate();
      editing[scope] = true;
      const client = editClient !== undefined ? draft.exceptions[Number(editClient)] : undefined;
      samples[scope] = { ...newSample(), customer_name: client?.customer ?? "", volume: samples[scope].volume || "20",
        entry_date: client && client.from > draft.from ? client.from : draft.from };
    } else if (key === "pump" || key === "mixer") {
      invalidate();
      scope = key;
    } else if (mode === "standard" || mode === "formula") {
      invalidate();
      draft.mode = mode;
    } else if (action === "add-exception") {
      invalidate();
      samples[scope] = { ...newSample(), entry_date: draft.from, volume: samples[scope].volume || "20" };
      editing[scope] = true;
      draft.exceptions.push({ customer: "", from: draft.from, rate: "", minimum: "" });
    } else if (action === "remove-exception") {
      if (!window.confirm("从本次调价中移除这条专价？预览并保存后才会生效。")) return;
      invalidate();
      draft.exceptions.splice(Number(button.closest<HTMLElement>("[data-pricing-exception]")?.dataset.pricingException), 1);
    } else if (action === "reset") {
      if (changed(scope) && !window.confirm(`放弃${label(scope)}的规则更改，恢复今日执行的版本？`)) return;
      invalidate();
      editing[scope] = false;
      drafts[scope] = initial(scope);
      samples[scope] = newSample();
    } else if (version) {
      const plan = version === "base" ? meta.pricing.base[scope] : versions(scope).find((item) => String(item.id) === version)?.plan;
      if (!plan || (changed(scope) && !window.confirm("用此版本替换当前计价草稿？生效日期会保留。"))) return;
      invalidate();
      editing[scope] = true;
      drafts[scope] = draftFrom(plan, draft.from, meta.formulas[scope].amount_formula, draft);
    } else if (action === "original" || priceVar) {
      if (action === "original") formulaFocus = "pricing-amount-formula";
      const target = field<HTMLTextAreaElement>(draft.mode === "standard" ? "#pricing-volume-formula" : "#" + formulaFocus);
      const details = target.closest("details");
      if (details) details.open = true;
      if (priceVar) target.setRangeText(priceVar, target.selectionStart, target.selectionEnd, "end");
      else target.value = meta.formulas[scope].amount_formula;
      target.dispatchEvent(new Event("input", { bubbles: true }));
      target.focus();
      return;
    } else return;
    render();
    if (action === "edit") {
      field(draft.mode === "standard" ? "#pricing-rate" : "#pricing-amount-formula").focus();
    } else if (editClient !== undefined) {
      const client = field<HTMLDetailsElement>(`[data-pricing-exception="${Number(editClient)}"]`);
      client.open = true;
      client.querySelector<HTMLInputElement>('[data-field="minimum"]')!.focus();
    } else if (action === "add-exception") {
      field(`[data-pricing-exception="${draft.exceptions.length - 1}"] [data-field="customer"]`).focus();
    } else if (version) {
      updateStatus("已套用历史规则，请核对生效日并预览。");
      field("#pricing-from").focus();
    }
  });

  render();
  return () => saving || pending || changed("pump") || changed("mixer");
}
