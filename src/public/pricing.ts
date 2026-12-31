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
    plan.exceptions.length ? ` · ${plan.exceptions.length} 条客户例外` : ""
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

function exceptionHtml(row: ExceptionDraft, index: number) {
  return `<div class="price-exception" data-pricing-exception="${index}">
    <label class="field"><span>客户名称</span>
      <input type="text" data-field="customer" data-dict="customer" autocomplete="off" value="${html(row.customer)}" placeholder="输入或选择客户" required />
    </label>
    <label class="field"><span>起始日期</span>
      <input type="date" data-field="from" value="${html(row.from)}" required />
    </label>
    <label class="field"><span>单价（元/方）</span>
      <input type="number" data-field="rate" inputmode="decimal" min="0" step="any" value="${html(row.rate)}" placeholder="沿用默认" />
    </label>
    <label class="field"><span>最低收费（元）</span>
      <input type="number" data-field="minimum" inputmode="decimal" min="0" step="any" value="${html(row.minimum)}" placeholder="沿用默认" />
    </label>
    <button type="button" class="btn btn-ghost btn-sm" data-pricing-action="remove-exception" aria-label="移除第 ${index + 1} 条例外">移除</button>
  </div>`;
}

function sampleHtml(sample: Sample) {
  const input = (key: keyof Sample, label: string, attrs: string) =>
    `<label class="field"><span>${label}</span>
      <input data-pricing-sample="${key}" value="${html(sample[key])}" ${attrs} />
    </label>`;
  return `<div class="price-grid">
    ${input("customer_name", "试算客户", 'type="text" data-dict="customer" autocomplete="off" placeholder="按默认价格"')}
    ${input("entry_date", "出车日期", 'type="date" required')}
    ${input("truck_model", "车型", 'type="text" data-dict="truck_model" autocomplete="off" placeholder="可选"')}
    ${input("volume", "方量", 'type="number" min="0" step="any" inputmode="decimal" placeholder="按备注计算"')}
    <label class="field"><span>备注</span>
      <textarea data-pricing-sample="remark" rows="1" placeholder="算式可分行填写">${html(sample.remark)}</textarea>
    </label>
    ${input("amount_override", "手填金额（元）", 'type="number" min="0" step="any" inputmode="decimal" placeholder="可选，优先使用"')}
  </div>`;
}

function impactHtml(input: PreviewInput, result: PricingPreview) {
  const sample = result.sample;
  const day = input.sample.entry_date;
  const applicable = day >= input.effective_from && (!result.end_before || day < result.end_before);
  const sampleNote = input.sample.amount_override !== null
    ? "这笔采用手填金额。" : !applicable && !sample?.detail ? "样例日期在调价范围外，按该日原规则计算。" : "";
  const cases = result.examples || [];
  return `
    ${sample && !sample.error ? `<div class="price-trial">
      <span>试算金额 · ${number(sample.volume)} 方</span>
      <div><strong>${number(sample.after)} 元</strong><span>${sample.before == null ? "原规则无法试算" :
        `原价 ${number(sample.before)} 元${sample.before_volume != null && sample.before_volume !== sample.volume ? "（" + number(sample.before_volume) + " 方）" : ""}`}</span></div>
      ${sample.after === 0 && input.sample.amount_override === null ? "<p><b>试算为零元，请核对单价和计价规则。</b></p>" : ""}
      ${sampleNote ? `<p>${sampleNote}</p>` : ""}${sample.detail ? `<p>${html(sample.detail)}</p>` : ""}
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
      const tag = current?.id === version?.id ? "今日生效" : date && seen.has(date)
        ? "同日已替代" : date && date > meta.today ? "待生效" : "";
      if (date) seen.add(date);
      return `<li>
        <div><b>${date ? html(date) : "初始规则"}${version ? ` · #${version.id}` : ""}</b>
          ${tag ? `<span class="badge">${tag}</span>` : ""}
          <p>${html(describe(plan))}</p>
          ${plan.mode === "formula" ? `<code>${html(plan.amount_formula)}</code>` : ""}
        </div>
        <button type="button" class="btn btn-sm" data-pricing-use="${version?.id ?? "base"}">套用为草稿</button>
      </li>`;
    }
    return `<details id="pricing-history">
      <summary>历史版本（${list.length + 1}）</summary>
      <p>套用会保留所选生效日。预览并保存后才会新增版本。</p>
      <ul>${list.map(versionRow).join("")}${versionRow()}</ul>
    </details>`;
  }

  function render() {
    const draft = drafts[scope];
    const current = active(scope, meta.today);
    const plan = current?.plan ?? meta.pricing.base[scope];
    const original = meta.formulas[scope].amount_formula;
    const standard = draft.mode === "standard";
    formulaFocus = "pricing-amount-formula";
    root.classList.add("pricing");
    root.innerHTML = `
      <div class="price-top">
        <div class="segmented" aria-label="出车类型">
          ${meta.scopes.map(({ key, label }) => `<button type="button" data-pricing-scope="${key}"
            class="${scope === key ? "is-active" : ""}" aria-pressed="${scope === key}">${html(label)}</button>`).join("")}
        </div>
        <div class="price-current">
          <span>今日执行 · ${html(meta.today)}</span>
          <b>${html(describe(plan))}</b>
          ${plan.mode === "formula" ? `<code>${html(plan.amount_formula)}</code>` : ""}
        </div>
      </div>
      <div class="price-layout">
        <section class="price-editor">
          <div class="price-heading">
            <h3>调整计价</h3>
            <button type="button" class="btn btn-sm btn-ghost" data-pricing-action="reset">撤销更改</button>
          </div>
          <div class="price-grid">
            <label class="field"><span>生效日期</span>
              <input id="pricing-from" data-draft="from" type="date" value="${html(draft.from)}" required />
            </label>
            <label class="field"><span>金额精度</span>
              <select id="pricing-decimals" data-draft="decimals">
                ${[0,1,2,3,4].map((n) => `<option value="${n}" ${draft.decimals === String(n) ? "selected" : ""}>${n ? `保留 ${n} 位小数` : "取整"}</option>`).join("")}
              </select>
            </label>
          </div>
          <p class="price-interval" aria-live="polite"></p>
          <div class="segmented price-modes" aria-label="计价方式">
            <button type="button" class="${standard ? "is-active" : ""}" data-pricing-mode="standard" aria-pressed="${standard}">按方计价</button>
            <button type="button" class="${standard ? "" : "is-active"}" data-pricing-mode="formula" aria-pressed="${!standard}">自定义公式</button>
          </div>
          <div ${standard ? "" : "hidden"}>
            <div class="price-grid">
              <label class="field"><span>每方单价（元）</span>
                <input id="pricing-rate" data-draft="rate" type="number" inputmode="decimal" min="0" step="any" value="${html(draft.rate)}" required />
              </label>
              <label class="field"><span>最低收费（元）</span>
                <input id="pricing-minimum" data-draft="minimum" type="number" inputmode="decimal" min="0" step="any" value="${html(draft.minimum)}" required />
              </label>
            </div>
            <p>按方量乘单价计费，低于最低收费时按最低收费计。没有起步价可填 0。</p>
            <div class="price-heading price-subheading">
              <h3>客户例外</h3>
              <button type="button" class="btn btn-sm" data-pricing-action="add-exception" ${draft.exceptions.length >= 200 ? "disabled" : ""}>＋ 添加例外</button>
            </div>
            ${draft.exceptions.length ? `<p>留空的价格沿用默认值。同一客户可分期设置。</p>
              ${draft.exceptions.map(exceptionHtml).join("")}` : "<p>目前所有客户使用默认价。</p>"}
          </div>
          <div ${standard ? "hidden" : ""}>
            <label class="field"><span>金额公式</span>
              <textarea id="pricing-amount-formula" data-draft="amountFormula" rows="4" spellcheck="false" required>${html(draft.amountFormula)}</textarea>
            </label>
            ${draft.frozenPrices ? `<label class="price-snapshot">
              <input type="checkbox" id="pricing-keep" ${draft.keepPrices ? "checked" : ""} />
              沿用此版本保存的 ${draft.frozenPrices.length} 条单价
            </label>` : ""}
            <p>${draft.frozenPrices ? "取消勾选后，将使用本次保存时的单价表。" : "公式引用的单价以保存时为准。"}后续调价需保存新版本。</p>
            <details><summary>参考原金额公式</summary>
              <code>${html(original)}</code>
              <button type="button" class="btn btn-sm" data-pricing-action="original">填入原公式</button>
            </details>
          </div>
          <details id="pricing-advanced" ${standard ? "" : "open"}>
            <summary>方量公式与常用变量</summary>
            <p>只在录入时方量留空的情况下使用。已保存的方量保持原值。</p>
            <label class="field"><span>未填方量时使用</span>
              <textarea id="pricing-volume-formula" data-draft="volumeFormula" rows="2" spellcheck="false" required>${html(draft.volumeFormula)}</textarea>
            </label>
            <div class="price-variables">${meta.variables.map((name) =>
              `<button type="button" class="btn btn-sm" data-price-var="${html(name)}">${html(name)}</button>`).join("")}</div>
            <details><summary>函数用法</summary>
              ${meta.functions.map((fn) => `<p><code>${html(fn.syntax)}</code> ${html(fn.description)}</p>`).join("")}
            </details>
          </details>
        </section>
        <section class="price-sandbox">
          <h3>单笔试算</h3>
          ${sampleHtml(samples[scope])}
          <button type="button" class="btn btn-primary" data-pricing-action="preview">试算并预览影响</button>
          <div id="pricing-error" role="alert" hidden></div>
          <div id="pricing-results" aria-live="polite"></div>
          <div class="price-confirm">
            <span id="pricing-state" role="status"></span>
            <button type="button" class="btn btn-primary" data-pricing-action="save" disabled>确认保存</button>
          </div>
        </section>
      </div>
      ${historyHtml()}`;
    updateStatus();
  }

  function updateStatus(note = "") {
    const draft = drafts[scope];
    const previous = active(scope, draft.from);
    const next = versions(scope).filter((item) => item.effective_from > draft.from).at(-1);
    const same = previous?.effective_from === draft.from;
    field(".price-interval").textContent = draft.from ? [
      same ? "同日已有版本，新版将优先生效。" : "",
      draft.from !== meta.today ? `当日原价为 ${describe(previous?.plan ?? meta.pricing.base[scope])}。` : "",
      next ? `${next.effective_from} 起仍按后续版本执行。` : "",
    ].join("") : "";
    for (const el of root.querySelectorAll<HTMLElement>("[data-pricing-scope]")) {
      const key = el.dataset.pricingScope as Scope;
      el.classList.toggle("price-dirty", changed(key));
      el.setAttribute("aria-label", label(key) + (changed(key) ? "（未保存）" : ""));
    }
    field("#pricing-state").textContent = note || (pending ? "正在试算…" : preview ? "请核对生效日期和历史影响" : "预览通过后可保存");
    field<HTMLButtonElement>('[data-pricing-action="preview"]').disabled = pending || saving;
    field<HTMLButtonElement>('[data-pricing-action="save"]').disabled = !preview || saving;
    field<HTMLButtonElement>('[data-pricing-action="reset"]').disabled = !changed(scope);
  }

  function showError(message: string) {
    const error = field("#pricing-error");
    error.textContent = message;
    error.hidden = !message;
  }

  function invalidate() {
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
          fail(selector("customer"), `第 ${i + 1} 条例外需填写具体客户名称，最多 128 字。`);
        }
        if (!row.from) fail(selector("from"), `请选择第 ${i + 1} 条例外的起始日期。`);
        const key = JSON.stringify([customer, row.from]);
        if (seen.has(key)) fail(selector("customer"), `客户「${customer}」在 ${row.from} 已有例外，请合为一条。`);
        seen.add(key);
        const rate = amount(row.rate, selector("rate"), true);
        const minimum = amount(row.minimum, selector("minimum"), true);
        if (rate === null && minimum === null) fail(selector("rate"), "客户例外至少需要填写单价或最低收费。");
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
      if (root.isConnected) {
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
      row[col] = input.value;
    } else return;
    invalidate();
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
    if (key === "pump" || key === "mixer") {
      if (scope === key) return;
      scope = key;
    } else if (mode === "standard" || mode === "formula") {
      if (draft.mode === mode) return;
      draft.mode = mode;
    } else if (action === "add-exception") {
      draft.exceptions.push({ customer: "", from: draft.from, rate: "", minimum: "" });
    } else if (action === "remove-exception") {
      draft.exceptions.splice(Number(button.closest<HTMLElement>("[data-pricing-exception]")?.dataset.pricingException), 1);
    } else if (action === "reset") {
      if (!window.confirm(`放弃${label(scope)}的规则更改，恢复今日执行的版本？`)) return;
      drafts[scope] = initial(scope);
      samples[scope] = newSample();
    } else if (version) {
      const plan = version === "base" ? meta.pricing.base[scope] : versions(scope).find((item) => String(item.id) === version)?.plan;
      if (!plan || (changed(scope) && !window.confirm("用此版本替换当前计价草稿？生效日期会保留。"))) return;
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
    invalidate();
    render();
    if (action === "add-exception") {
      field(`[data-pricing-exception="${draft.exceptions.length - 1}"] [data-field="customer"]`).focus();
    } else if (version) {
      updateStatus("已套用历史规则，请核对生效日并预览。");
      field("#pricing-from").focus();
    }
  });

  render();
  return () => saving || pending || Boolean(preview) || changed("pump") || changed("mixer")
    || Object.values(samples).some(sample => JSON.stringify(sample) !== JSON.stringify(newSample()));
}
