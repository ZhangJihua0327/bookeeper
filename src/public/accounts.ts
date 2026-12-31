import type { AccountInfo, Role, SessionData } from "../shared/types.js";

type Request = <T>(path: string, options?: { method?: string; body?: unknown }) => Promise<T>;
type Page = "profile" | "sessions" | "members";
type MemberTask = "create" | "profile" | "reset" | "revoke";
interface Device {
  id: string;
  device: string;
  created_at: number;
  last_seen: number;
  expires_at: number;
  current: boolean;
}

const roles: Record<Role, string> = { admin: "管理员", editor: "记账员", viewer: "只读" };
const permissions: Record<Role, string> = {
  admin: "管理全部记录、计价配置和成员。",
  editor: "查看看板、导出、录入和编辑记录，可识别照片。",
  viewer: "可查账和试算，不能导出或改账。",
};

function escapeText(value: unknown) {
  return String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

function time(ms: number) {
  return new Date(ms).toLocaleString("zh-CN", {
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
  });
}

function reveal(button: HTMLButtonElement, visible?: boolean) {
  const field = document.getElementById(button.dataset.passwordFor || "");
  if (!(field instanceof HTMLInputElement)) return;
  const show = visible ?? field.type === "password";
  field.type = show ? "text" : "password";
  button.textContent = show ? "隐藏" : "显示";
  button.setAttribute("aria-label", show ? "隐藏密码" : "显示密码");
  button.setAttribute("aria-pressed", String(show));
}

// 登录前即可切换显示。应用只读取当前输入值，不持久化密码。
const login = document.querySelector<HTMLFormElement>("#login-form");
const toggle = login?.querySelector<HTMLButtonElement>("[data-password-for]");
if (login && toggle) {
  toggle.addEventListener("click", () => reveal(toggle));
  login.addEventListener("submit", () => reveal(toggle, false));
  login.addEventListener("reset", () => reveal(toggle, false));
}

function password(id: string, name: string, label: string, current = false) {
  return `<div class="field">
    <label for="${id}">${label}</label>
    <div class="password-box">
      <input id="${id}" type="password" name="${name}" required autocomplete="${current ? "current-password" : "new-password"}"
        ${current ? "" : 'minlength="12" placeholder="12 至 128 个字符"'} />
      <button type="button" class="password-toggle" data-password-for="${id}" aria-controls="${id}"
        aria-label="显示密码" aria-pressed="false">显示</button>
    </div>
  </div>`;
}

function identity(user: AccountInfo) {
  return `<div class="account-identity">
    <div><strong>${escapeText(user.display_name)}</strong><span class="badge">${roles[user.role]}</span></div>
    <span class="account-muted">${escapeText(user.username)}</span>
  </div>`;
}

function userForm(user: AccountInfo, expiresAt: number | null) {
  return `${identity(user)}
    <p class="account-note">${user.must_change ? "首次登录或密码已重置。请先设置自己的新密码。" : permissions[user.role] + "所有成员共用同一本账。"}</p>
    ${expiresAt && !user.must_change ? `<p class="account-note">本次登录到期时间 · ${time(expiresAt)}</p>` : ""}
    <form id="account-password-form" method="post">
      <input type="text" name="username" autocomplete="username" value="${escapeText(user.username)}" readonly hidden />
      ${user.must_change ? "" : "<h3>修改密码</h3>"}
      ${password("account-current-password", "current_password", user.must_change ? "当前临时密码" : "当前密码", true)}
      ${password("account-new-password", "new_password", "新密码")}
      ${password("account-confirm-password", "confirm_password", "再次输入新密码")}
      <button type="submit" class="btn btn-primary">${user.must_change ? "设置密码并进入" : "更新密码"}</button>
    </form>`;
}

function devicesHtml(devices: Device[], username: string) {
  const others = devices.filter((item) => !item.current).length;
  const command = "bookeeper login --username " + username + " --base-url " + location.origin;
  return `<div class="account-section">
      <h3>登录会话 · ${devices.length}</h3>
      <button type="button" class="btn btn-sm" data-account-page="sessions">刷新</button>
    </div>
    <p class="account-note">同一设备的不同浏览器可能分开显示。</p>
    <ul id="account-device-list" class="account-list">
      ${[...devices].sort((a, b) => Number(b.current) - Number(a.current) || b.last_seen - a.last_seen).map((item) =>
        `<li><div>
          <strong>${escapeText(item.device || "未知设备")}</strong>${item.current ? ' <span class="badge badge-ok">当前会话</span>' : ""}
          <p>最近使用 ${time(item.last_seen)}</p>
          <p>登录 ${time(item.created_at)} · 到期 ${time(item.expires_at)}</p>
        </div>${item.current ? "" : `<button class="btn btn-sm" type="button" data-revoke-device="${escapeText(item.id)}">退出</button>`}</li>`).join("")}
    </ul>
    ${others ? `<div class="account-section account-action-row">
      <span class="account-muted">保留当前登录，其他 ${others} 个会话需重新登录。</span>
      <button type="button" class="btn btn-danger" data-account-action="revoke-others">退出其他设备</button>
    </div>` : '<p class="account-note">没有其他登录会话。</p>'}
    <details class="account-cli">
      <summary>连接命令行和 Codex</summary>
      <p class="account-note">在已安装 Bookeeper 的电脑上运行下面的命令，按提示输入密码。命令行与网页分别登录。</p>
      <div class="account-section">
        <code id="account-cli-command">${escapeText(command)}</code>
        <button class="btn btn-sm" type="button" data-account-action="copy-login">复制命令</button>
      </div>
      <p class="account-note">装好技能后，可以对 Codex 说「用 $bookeeper 查今天的出车明细」。</p>
    </details>`;
}

function membersHtml(members: AccountInfo[], me: AccountInfo) {
  return `<div class="account-section">
      <h3>账本成员 · ${members.length}</h3>
      <button type="button" class="btn btn-primary btn-sm" data-account-action="create">新建账户</button>
    </div>
    <p class="account-note">所有成员共用同一本账。角色决定查看和操作权限。</p>
    <ul class="account-list" id="account-admin-list">
      ${members.map((item) => `<li>
        <div>${identity(item)}
          ${item.disabled ? '<span class="badge badge-danger">已停用</span>' : item.must_change ? '<span class="badge badge-warn">待改密</span>' : ""}
        </div>
        ${item.id === me.id ? '<span class="account-muted">本人</span>' :
          `<button type="button" class="btn btn-sm" data-account-edit="${item.id}">管理</button>`}
      </li>`).join("")}
    </ul>`;
}

function memberForm(me: AccountInfo, task: MemberTask, target?: AccountInfo) {
  const creating = task === "create";
  const role = target?.role ?? "viewer";
  const submit = { create: "创建账户", profile: "保存成员设置", reset: "重置临时密码", revoke: "退出全部设备" };
  return `<div class="account-section">
      ${target ? identity(target) : "<h3>新建账户</h3>"}
      <button type="button" class="btn btn-ghost btn-sm" data-account-page="members">返回列表</button>
    </div>
    ${target ? `<nav class="segmented member-tabs" aria-label="成员操作">
      ${([["profile", "角色与状态"], ["reset", "重置密码"], ["revoke", "退出设备"]] as const).map(([key, title]) =>
        `<button type="button" data-member-task="${key}" aria-pressed="${task === key}" class="${task === key ? "is-active" : ""}">${title}</button>`).join("")}
    </nav>` : ""}
    <form id="account-member-form" method="post" autocomplete="off">
      ${creating ? `<label class="field"><span>账号</span>
        <input id="member-username" type="text" autocapitalize="none" spellcheck="false" autocomplete="off"
          placeholder="3 至 32 个字符" minlength="3" maxlength="32" required />
        <small>以字母或数字开头，可含英文句点、下划线和短横线。字母统一转为小写。</small>
      </label>` : ""}
      ${creating || task === "profile" ? `<div class="account-pair">
          <label class="field"><span>显示名称</span>
            <input id="member-display" type="text" maxlength="40" value="${escapeText(target?.display_name)}" required />
          </label>
          <label class="field"><span>角色</span>
            <select id="member-role">${(Object.keys(roles) as Role[]).map((key) =>
              `<option value="${key}" ${key === role ? "selected" : ""}>${roles[key]}</option>`).join("")}</select>
          </label>
        </div>
        <p id="member-permissions" class="account-note">${permissions[role]}所有成员共用同一本账。</p>
        ${target ? `<label class="account-check"><input type="checkbox" id="member-disabled" ${target.disabled ? "checked" : ""} />
          停用此账户，禁止登录</label>
          <small>更改角色或启停状态后，该成员的现有登录会话将失效。</small>` : ""}` : ""}
      ${creating || task === "reset" ? `
        ${password("member-password", "password", "临时密码")}
        ${password("member-confirm", "confirm_password", "再次输入临时密码")}
        <p class="account-note">请私下交给成员。下次登录时必须设置新密码。</p>` : ""}
      ${task === "revoke" ? '<p class="account-note">这名成员的所有登录会话将失效，需重新输入密码登录。</p>' : ""}
      <div class="account-verify">
        <input type="text" name="username" autocomplete="username" value="${escapeText(me.username)}" readonly hidden />
        ${password("admin-password", "current_password", "你的管理员密码", true)}
      </div>
      <button type="submit" class="btn ${task === "revoke" ? "btn-danger" : "btn-primary"}">${submit[task]}</button>
    </form>`;
}

export function mountAccounts(
  session: SessionData,
  api: Request,
  onChanged: (next: SessionData) => Promise<void>,
): () => void {
  const opener = document.querySelector<HTMLButtonElement>("#account-btn")!;
  const dialog = document.querySelector<HTMLDialogElement>("#account-dialog")!;
  opener.hidden = !session.user;
  if (!session.user) return () => {};
  const me = session.user;
  const content = dialog.querySelector<HTMLElement>("#account-content")!;
  const feedback = dialog.querySelector<HTMLElement>("#account-feedback")!;
  const tabs = dialog.querySelector<HTMLElement>("#account-tabs")!;
  const close = dialog.querySelector<HTMLButtonElement>('[data-account-action="close"]')!;
  const logout = dialog.querySelector<HTMLButtonElement>('[data-account-action="logout"]')!;
  const title = dialog.querySelector<HTMLElement>("#account-title")!;
  const input = (id: string) => content.querySelector<HTMLInputElement>("#" + id)!;
  const listeners = new AbortController();
  const options = { signal: listeners.signal };
  let busy = false;
  let epoch = 0;
  let page: Page = "profile";
  let task: MemberTask = "create";
  let members: AccountInfo[] = [];
  let target: AccountInfo | undefined;

  function message(text = "", error = false) {
    feedback.hidden = !text;
    feedback.textContent = text;
    feedback.classList.toggle("is-error", error);
  }

  function setBusy(value: boolean) {
    busy = value;
    content.inert = tabs.inert = close.disabled = logout.disabled = value;
    dialog.setAttribute("aria-busy", String(value));
  }

  function reset() {
    ++epoch;
    members = [];
    target = undefined;
    setBusy(false);
    message();
    content.replaceChildren();
  }

  function display(markup: string) {
    content.innerHTML = markup;
    content.scrollTop = 0;
  }

  async function showPage(next: Page, success = "") {
    if (me.must_change && next !== "profile") return;
    if (next === "members" && me.role !== "admin") return;
    const id = ++epoch;
    page = next;
    target = undefined;
    message(success);
    for (const button of tabs.querySelectorAll<HTMLButtonElement>("[data-account-page]")) {
      const selected = button.dataset.accountPage === next;
      button.classList.toggle("is-active", selected);
      button.setAttribute("aria-pressed", String(selected));
      button.hidden = button.dataset.accountPage === "members" && me.role !== "admin";
    }
    if (page === "profile") return display(userForm(me, session.expires_at));
    display('<div class="empty" role="status">正在加载…</div>');
    try {
      if (page === "sessions") {
        const data = await api<{ sessions: Device[] }>("/api/account/sessions");
        if (epoch === id) display(devicesHtml(data.sessions, me.username));
      } else {
        const data = await api<{ accounts: AccountInfo[] }>("/api/accounts");
        if (epoch !== id) return;
        members = data.accounts;
        display(membersHtml(members, me));
      }
    } catch {
      if (epoch === id) display(`<div class="empty">列表加载失败。<button type="button" class="btn btn-sm" data-account-page="${next}">重试</button></div>`);
    }
  }

  function open() {
    if (dialog.open) return;
    tabs.hidden = close.hidden = me.must_change;
    logout.hidden = !me.must_change;
    title.textContent = me.must_change ? "设置新密码" : "账户中心";
    void showPage("profile");
    dialog.showModal();
    if (me.must_change) input("account-current-password").focus();
    else title.focus();
  }

  function editMember(next: MemberTask, member?: AccountInfo) {
    if (page !== "members" || me.role !== "admin" || member?.id === me.id) return;
    if (next !== "create" && !member) return;
    ++epoch;
    message();
    task = next;
    target = member;
    display(memberForm(me, task, target));
    content.querySelector<HTMLInputElement>("input:not([hidden])")?.focus();
  }

  function fail(id: string, text: string): never {
    const el = input(id);
    el.setAttribute("aria-invalid", "true");
    el.focus();
    throw new Error(text);
  }

  function newPassword(id: string, confirmId: string) {
    const value = input(id).value;
    const length = Array.from(value).length;
    if (!value.trim() || length < 12 || length > 128) fail(id, "密码应为 12 至 128 个字符，不能全为空格。");
    if (value !== input(confirmId).value) fail(confirmId, "两次输入的密码不一致。");
    return value;
  }

  function memberRequest() {
    const current_password = input("admin-password").value;
    if (!current_password) fail("admin-password", "请填写你的管理员密码。");
    if (task === "create") {
      const username = input("member-username").value.trim().toLowerCase();
      if (!/^[a-z0-9][a-z0-9._-]{2,31}$/.test(username)) fail("member-username", "请检查账号格式。");
      const display_name = input("member-display").value.trim();
      if (!display_name || display_name.length > 40) fail("member-display", "显示名称应为 1 至 40 个字符。");
      const role = input("member-role").value;
      const password = newPassword("member-password", "member-confirm");
      return {
        path: "/api/accounts", method: "POST",
        body: { username, role, display_name, current_password, password },
        success: "账户已创建。请将临时密码私下交给成员。",
      };
    }
    if (!target || target.id === me.id) throw new Error("请返回列表重新选择成员。");
    const path = `/api/accounts/${target.id}`;
    if (task === "revoke") return {
      path: path + "/revoke", method: "POST", body: { current_password },
      success: "该成员的全部登录会话已退出。",
    };
    const changes: { display_name?: string; role?: string; disabled?: boolean; password?: string } = {};
    if (task === "reset") {
      changes.password = newPassword("member-password", "member-confirm");
    } else {
      const display = input("member-display").value.trim();
      if (!display || display.length > 40) fail("member-display", "显示名称应为 1 至 40 个字符。");
      if (display !== target.display_name) changes.display_name = display;
      if (input("member-role").value !== target.role) changes.role = input("member-role").value;
      if (input("member-disabled").checked !== target.disabled) changes.disabled = !target.disabled;
      if (!Object.keys(changes).length) throw new Error("没有需要保存的更改。");
    }
    return {
      path, method: "PUT", body: { revision: target.revision, current_password, ...changes },
      success: task === "reset" ? "临时密码已重置，成员下次登录时需改密。" : "成员设置已保存。",
    };
  }

  async function submit(form: HTMLFormElement | null, deviceId?: string) {
    if (busy || !dialog.open) return;
    message();
    content.querySelector("[aria-invalid]")?.removeAttribute("aria-invalid");
    let sent = false;
    let updated = false;
    try {
      if (form?.id === "account-password-form" && page === "profile") {
        const current_password = input("account-current-password").value;
        if (!current_password) fail("account-current-password", "请填写当前密码。");
        const new_password = newPassword("account-new-password", "account-confirm-password");
        if (current_password === new_password) fail("account-new-password", "新密码不能与当前密码相同。");
        setBusy(true);
        sent = true;
        const next = await api<SessionData>("/api/account/password", {
          method: "POST", body: { current_password, new_password },
        });
        if (listeners.signal.aborted) return;
        updated = true;
        content.replaceChildren();
        await onChanged(next);
        if (!listeners.signal.aborted) dialog.close();
      } else if (!form && page === "sessions") {
        setBusy(true);
        sent = true;
        const path = deviceId ? "/api/account/sessions/" + deviceId + "/revoke" : "/api/account/revoke-others";
        const result = await api<{ revoked: number }>(path, { method: "POST", body: {} });
        if (!listeners.signal.aborted) void showPage("sessions", deviceId ? "该设备已退出。" : `已退出 ${result.revoked} 个其他登录会话。`);
      } else if (form?.id === "account-member-form" && page === "members" && me.role === "admin") {
        const { path, method, body, success } = memberRequest();
        setBusy(true);
        sent = true;
        await api(path, { method, body });
        if (!listeners.signal.aborted) void showPage("members", success);
      }
    } catch (error) {
      if (listeners.signal.aborted) return;
      if (sent) {
        for (const button of content.querySelectorAll<HTMLButtonElement>("[data-password-for]")) {
          input(button.dataset.passwordFor!).value = "";
          reveal(button, false);
        }
      }
      if (updated) {
        logout.hidden = false;
        message("密码已更新，请退出后用新密码重新登录。", true);
      } else {
        message(error instanceof Error ? error.message : "操作失败，请稍后重试。", true);
      }
    } finally {
      if (!listeners.signal.aborted) setBusy(false);
    }
  }

  opener.addEventListener("click", open, options);
  dialog.addEventListener("cancel", (event) => {
    if (busy || me.must_change) event.preventDefault();
  }, options);
  dialog.addEventListener("close", () => { if (!dialog.open) reset(); }, options);
  dialog.addEventListener("change", (event) => {
    const role = event.target;
    if (role instanceof HTMLSelectElement && role.id === "member-role") {
      content.querySelector("#member-permissions")!.textContent = permissions[role.value as Role] + "所有成员共用同一本账。";
    }
  }, options);
  dialog.addEventListener("submit", (event) => {
    event.preventDefault();
    if (event.target instanceof HTMLFormElement) void submit(event.target);
  }, options);
  dialog.addEventListener("click", (event) => {
    if (busy || !(event.target instanceof Element)) return;
    const button = event.target.closest("button");
    if (!button) return;
    const { accountPage, accountAction, accountEdit, memberTask, passwordFor } = button.dataset;
    if (passwordFor) return reveal(button);
    if (accountAction === "logout") return document.querySelector<HTMLButtonElement>("#logout-btn")?.click();
    if (me.must_change) return;
    if (accountAction === "close") return dialog.close();
    if (accountPage === "profile" || accountPage === "sessions" || accountPage === "members") return void showPage(accountPage);
    if (accountAction === "copy-login") {
      const text = content.querySelector("#account-cli-command")?.textContent;
      if (!text || !navigator.clipboard) return message("请选中命令手动复制。");
      void navigator.clipboard.writeText(text).then(
        () => { if (button.isConnected) button.textContent = "已复制"; },
        () => { if (button.isConnected) message("请选中命令手动复制。"); },
      );
      return;
    }
    if (button.dataset.revokeDevice) return void submit(null, button.dataset.revokeDevice);
    if (accountAction === "revoke-others" && window.confirm("其他设备将需要重新登录，确定退出其他设备？")) return void submit(null);
    if (accountAction === "create") return editMember("create");
    if (accountEdit) return editMember("profile", members.find((member) => member.id === Number(accountEdit)));
    if (memberTask === "profile" || memberTask === "reset" || memberTask === "revoke") return editMember(memberTask, target);
  }, options);
  if (me.must_change) open();
  return () => {
    listeners.abort();
    if (dialog.open) dialog.close();
    reset();
    opener.hidden = true;
  };
}
