#!/usr/bin/env node
// Node 20+，单文件，无第三方依赖。只有 add --commit 会写入账单。
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { emitKeypressEvents } from "node:readline";
import { parseArgs } from "node:util";

const help = [
  "用法  bookeeper <命令> [选项] [--json] [--base-url URL]",
  "  login [--username admin] [--password-stdin]   终端隐藏输入，管道仅接收一行密码",
  "  whoami | sessions                             查看当前身份或已登录设备",
  "  passwd                                        交互式改密，同时退出其他设备",
  "  logout [--others]                             退出本机，或仅退出其他设备",
  "  list [筛选]                                    账单列表，默认最多 5000 笔",
  "  summary [筛选]                                 看板汇总",
  "  export [筛选] --out 路径                       导出 CSV，不覆盖已有文件",
  "  meta | prices                                 字典、计价规则或单价表",
  "  quote (--file 路径 | --stdin)                  试算，不写入",
  "  add (--file 路径 | --stdin) [--commit]         默认仅预览新增账单",
  "",
  "筛选  --scope pump|mixer|all  --from YYYY-MM-DD  --to YYYY-MM-DD",
  "      --customer 客户  --model 车型  --q 关键词  --limit 1至20000",
  "输入  UTF-8 JSON 单笔、数组或 {\"rows\":[...]}，每批 1 至 200 笔，不接受 id。",
  "      scope、entry_date、customer_name，泵车需 truck_model，搅拌车需 remark。",
  "      volume 可按备注算式推算，amount_override 为手填金额，数字均用 JSON 数值。",
  "      先用 add --json 预览，核对后将含 request_id 的完整输出交给 add --commit。",
  "      提交需每笔 expected_volume 和 expected_amount，复算不符整批不会提交。",
  "      提交中断时请先 list 核查，不要直接重试。replayed 为 true 表示返回旧回执，本次未新增。",
  "站点  默认 https://lollipopz.cn，可用 BOOKEEPER_URL 或 --base-url 指定。",
  "      仅支持 HTTPS 或回环地址 HTTP。BOOKEEPER_CONFIG_DIR 可指定会话目录。",
].join("\n");

const filters = ["from", "to", "customer", "model", "scope", "q", "limit"];
const options = {
  login: ["username", "password-stdin"], whoami: [], sessions: [], passwd: [], logout: ["others"], prices: [], meta: [],
  list: filters, summary: filters, export: [...filters, "out"],
  quote: ["file", "stdin"], add: ["file", "stdin", "commit"],
};
const argv = process.argv.slice(2);
const json = argv.includes("--json");
const windows = process.platform === "win32";
const cookieName = "bookeeper_session";
class CliError extends Error {}
function fail(message) { throw new CliError(message); }

function args() {
  const flags = ["json", "help", "password-stdin", "stdin", "commit", "others"];
  const names = ["base-url", ...flags, ...Object.values(options).flat()];
  let parsed;
  try {
    parsed = parseArgs({
      args: argv, allowPositionals: true, tokens: true,
      options: Object.fromEntries(names.map(k => [k, { type: flags.includes(k) ? "boolean" : "string" }])),
    });
  } catch {
    // parseArgs 的原始错误可能包含误传的密码，不能原样打印。
    fail("参数无效。请查看 --help，密码只能通过终端或 --password-stdin 输入。");
  }
  const { positionals, values, tokens } = parsed;
  const command = positionals[0];
  if (positionals.length !== 1 || !Object.hasOwn(options, command)) fail("请选择一个命令，详见 --help。");
  const keys = Object.keys(values);
  if (tokens.filter(t => t.kind === "option").length !== keys.length ||
      keys.some(k => !["base-url", "json", ...options[command]].includes(k) || values[k] === "")) {
    fail("选项重复、值为空或不适用于此命令，请查看 --help。");
  }
  return { command, flags: values };
}

function originOf(value) {
  let url;
  try { url = new URL(value); } catch { fail("站点地址无效。"); }
  const loopback = ["localhost", "[::1]"].includes(url.hostname) || /^127\.\d+\.\d+\.\d+$/.test(url.hostname);
  if (!/^https?:\/\/[^/?#\\\s@]+\/?$/i.test(value) || url.username || url.password ||
      !(url.protocol === "https:" || (url.protocol === "http:" && loopback))) {
    fail("站点须为不带路径、凭据、查询参数的 HTTPS 地址，只有回环地址可使用 HTTP。");
  }
  return url.origin;
}

// 调用 Windows 自带的 DPAPI。数据经标准输入输出传递，绝不拼进子进程命令行。
function dpapi(value, key, protect) {
  const operation = protect ? "Protect" : "Unprotect";
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -AssemblyName System.Security",
    "$bytes = [Convert]::FromBase64String([Console]::In.ReadToEnd())",
    "$salt = [Text.Encoding]::ASCII.GetBytes('" + key + "')",
    "$result = [Security.Cryptography.ProtectedData]::" + operation +
      "($bytes, $salt, [Security.Cryptography.DataProtectionScope]::CurrentUser)",
    "[Console]::Out.Write([Convert]::ToBase64String($result))",
  ].join("\n");
  const exe = join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const result = spawnSync(exe, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], {
    windowsHide: true, timeout: 15000, encoding: "utf8",
    input: protect ? Buffer.from(value).toString("base64") : value,
  });
  if (result.status !== 0 || !result.stdout?.trim()) fail("Windows 会话保护失败，请使用当前 Windows 用户重新登录。");
  return protect ? result.stdout.trim() : Buffer.from(result.stdout.trim(), "base64").toString();
}

function validCookie(value) {
  return typeof value === "string" && /^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]{1,4096}$/.test(value);
}

function sessionStore(origin) {
  const key = createHash("sha256").update(origin).digest("hex");
  let dir = process.env.BOOKEEPER_CONFIG_DIR;
  if (!dir) {
    const base = windows ? process.env.LOCALAPPDATA : process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
    if (!base) fail("找不到用户配置目录，请设置 BOOKEEPER_CONFIG_DIR。");
    dir = join(base, "bookeeper", "cli");
  }
  const path = resolve(dir, key + ".session");
  return {
    async read() {
      const stat = await lstat(path).catch(error => {
        if (error.code !== "ENOENT") fail("无法读取会话文件。");
      });
      if (!stat) return "";
      if (!stat.isFile() || stat.size > 32768 || (!windows && (stat.mode & 0o077))) {
        fail("会话文件无效或权限不安全，请重新登录。");
      }
      const saved = await readFile(path, "utf8");
      const token = windows ? dpapi(saved, key, false) : saved;
      if (!validCookie(token)) fail("会话文件损坏，请重新登录。");
      return token;
    },
    async save(token) {
      const saved = windows ? dpapi(token, key, true) : token;
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const temp = path + "." + randomUUID();
      try {
        await writeFile(temp, saved, { mode: 0o600, flag: "wx" });
        await rename(temp, path);
      } finally {
        await rm(temp, { force: true });
      }
    },
    clear: () => rm(path, { force: true }),
  };
}

function decodeInput(buffer) {
  try { return new TextDecoder("utf-8", { fatal: true }).decode(buffer); }
  catch { fail("输入编码无效，请用 UTF-8。"); }
}

async function stdinText(limit) {
  if (process.stdin.isTTY) fail("请使用管道传入数据，交互式登录请省略 --password-stdin。");
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > limit) fail("输入内容过长。");
    chunks.push(chunk);
  }
  return decodeInput(Buffer.concat(chunks));
}

async function passwordPrompt(origin, label = "登录密码") {
  const { stdin, stderr } = process;
  if (!stdin.isTTY || !stderr.isTTY) fail("非交互式登录须显式使用 --password-stdin。");
  const chars = [];
  const previous = stdin.isRaw;
  stderr.write(origin + " " + label + " ");
  stdin.setRawMode(true);
  emitKeypressEvents(stdin);
  let onKey;
  try {
    return await new Promise((resolve, reject) => {
      onKey = (s, key) => {
        if (key.ctrl && ["c", "d"].includes(key.name)) return reject(new CliError("已取消。"));
        if (key.name === "return" || key.name === "enter") return resolve(chars.join(""));
        if (key.name === "backspace") {
          if (chars.length) { chars.pop(); stderr.write("\b \b"); }
        } else if (s && !key.ctrl && !key.meta && !/[\x00-\x1f\x7f]/.test(s)) {
          chars.push(s);
          stderr.write("*");
        }
      };
      stdin.on("keypress", onKey);
      stdin.resume();
    });
  } finally {
    stdin.off("keypress", onKey);
    stdin.setRawMode(previous);
    stdin.pause();
    stderr.write("\n");
  }
}

function api(origin, token) {
  return async (path, body) => {
    const headers = {};
    if (token) headers.Cookie = cookieName + "=" + token;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const writing = path === "/api/records/batch";
    const uncertain = "提交结果未知，请先用 list 核查，切勿直接重试。";
    let response;
    try {
      response = await fetch(origin + path, {
        method: body === undefined ? "GET" : "POST", headers, body: JSON.stringify(body),
        redirect: "error", signal: AbortSignal.timeout(30000),
      });
    } catch {
      fail(writing ? uncertain : "请求失败，请检查网络和站点地址。不会跟随重定向。");
    }
    const status = response.status;
    if (writing && status >= 500) fail(uncertain);
    if (status === 401) fail(path === "/api/login" ? "登录失败，请核对用户名和密码。" : "请先 login 或重新登录。");
    if (status === 403) fail("无权执行此操作，请检查角色或先运行 bookeeper passwd 修改临时密码。");
    if (status === 429) fail("请求过于频繁，请稍后再试。");
    if (response.ok && path.startsWith("/api/export.csv")) {
      if (!/^text\/csv\b/i.test(response.headers.get("content-type") || "")) fail("服务器没有返回 CSV。");
      return Buffer.from(await response.arrayBuffer());
    }
    const result = await response.json().catch(() => null);
    if (!response.ok || result?.ok !== true || !result.data) {
      if (writing && response.ok) fail(uncertain);
      if (writing && result?.code === "request_id_conflict") {
        fail("该提交编号已用于其他内容。请先用 list 核查原记录，切勿更换编号直接重试。");
      }
      if (writing && result?.code === "invalid_request_id") fail("提交编号格式无效，请核对原预览的 request_id。");
      if (writing && result?.code === "batch_invalid") {
        const index = result.data?.problems?.[0]?.index;
        fail((Number.isInteger(index) ? "第 " + (index + 1) + " 笔" : "批次") + "未通过服务器校验，请重新预览。");
      }
      fail("服务器拒绝请求或响应异常（HTTP " + status + "）。");
    }
    if (path === "/api/login" || path === "/api/account/password") {
      const cookies = response.headers.getSetCookie?.() ?? [response.headers.get("set-cookie") || ""];
      const cookie = cookies.find(item => item.startsWith(cookieName + "="));
      const value = cookie?.split(";", 1)[0].slice(cookieName.length + 1);
      if (result.data.authenticated === false || !validCookie(value)) fail("服务器未返回有效的会话。");
      return { token: value, mustChange: result.data.user?.must_change === true };
    }
    return result.data;
  };
}

function validDate(value) {
  if (typeof value !== "string" || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function query(flags) {
  if (flags.scope && !["pump", "mixer", "all"].includes(flags.scope)) fail("出车类型须为 pump、mixer 或 all。");
  if (flags.limit && (!/^[1-9]\d*$/.test(flags.limit) || Number(flags.limit) > 20000)) fail("条数须为 1 到 20000。");
  if ((flags.from && !validDate(flags.from)) || (flags.to && !validDate(flags.to)) || flags.from > flags.to) {
    fail("请用 YYYY-MM-DD 指定有效日期范围。");
  }
  const params = new URLSearchParams();
  for (const key of filters) if (flags[key]) params.set(key, flags[key]);
  return params.size ? "?" + params : "";
}

async function readRows(flags, add) {
  if (Boolean(flags.file) === Boolean(flags.stdin)) fail("请选择 --file 路径 或 --stdin，二选一。");
  const text = flags.stdin ? await stdinText(1024 * 1024) : decodeInput(await readFile(flags.file));
  let data;
  try { data = JSON.parse(text); }
  catch { fail("输入须为有效的 UTF-8 JSON。"); }
  const rows = Array.isArray(data) ? data : data?.rows ?? [data];
  if (!Array.isArray(rows) || !rows.length || rows.length > 200) fail("每批须有 1 至 200 笔。");
  const requestId = data?.request_id;
  if (requestId !== undefined && (typeof requestId !== "string" ||
      !(/^[a-f0-9]{32}$/.test(requestId) || /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(requestId)))) {
    fail("request_id 必须是 UUID 或 32 位小写十六进制字符串。请核对原预览。");
  }
  const fields = ["scope", "entry_date", "customer_name", "truck_model", "volume", "remark",
    "amount_override", "expected_volume", "expected_amount"];
  rows.forEach((row, index) => {
    const invalid = message => fail("第 " + (index + 1) + " 笔" + message);
    if (!row || typeof row !== "object" || Object.keys(row).some(key => !fields.includes(key))) {
      invalid("含未知字段或 id。只支持新增账单。");
    }
    if (!["pump", "mixer"].includes(row.scope) || !validDate(row.entry_date)) invalid("的类型或日期无效。");
    for (const [name, limit] of [["customer_name", 128], ["truck_model", 64], ["remark", 1000]]) {
      if (row[name] != null && (typeof row[name] !== "string" || row[name].length > limit)) invalid("字段 " + name + " 无效或过长。");
    }
    if (add && (!row.customer_name?.trim() || !(row.scope === "pump" ? row.truck_model : row.remark)?.trim())) {
      invalid("缺少客户、泵车型号或搅拌车备注。");
    }
    for (const key of ["volume", "amount_override", "expected_volume", "expected_amount"]) {
      if (row[key] != null && (!Number.isFinite(row[key]) || row[key] < 0)) invalid("字段 " + key + " 仅接受非负数值。");
    }
    if (flags.commit && (row.expected_amount == null || row.expected_volume == null)) {
      invalid("缺少 expected_volume 或 expected_amount。请先预览并核对。");
    }
  });
  return { rows, requestId };
}

async function quoteOrAdd(request, flags, add) {
  const { rows, requestId } = await readRows(flags, add);
  const inputs = rows.map(({ expected_amount, expected_volume, ...input }) => input);
  const quote = await request("/api/pricing/quote", { rows: inputs });
  if (!Array.isArray(quote.rows) || quote.rows.length !== rows.length) fail("试算返回的笔数不符。");
  const checked = rows.map((row, index) => {
    const item = quote.rows[index];
    const prefix = "第 " + (index + 1) + " 笔";
    if (!item || item.error || item.missing || !Number.isFinite(item.amount) || item.amount < 0 ||
        !Number.isFinite(item.volume) || item.volume < 0 || (add && item.volume === 0)) {
      fail(prefix + "试算失败，请核对方量、算式和单价。");
    }
    if (flags.commit && (row.expected_amount !== item.amount || row.expected_volume !== item.volume)) {
      fail(prefix + "金额或方量已变化，未提交。请重新预览。");
    }
    return { ...inputs[index], expected_amount: item.amount, expected_volume: item.volume };
  });
  if (!flags.commit) {
    const preview = { committed: false, rows: checked, details: quote.rows.map(item => item.detail || "") };
    return add ? { ...preview, request_id: requestId ?? randomUUID() } : preview;
  }
  // 仅透传预览时保存的编号。旧预览不带编号，提交时临时生成无法保护后续重试。
  const result = await request("/api/records/batch", { rows: checked, request_id: requestId });
  if (result.saved !== rows.length) fail("服务器确认的笔数不符，请先用 list 核查，切勿直接重试。");
  const receipt = { committed: true, saved: result.saved, ids: result.ids };
  return result.replayed === true ? { ...receipt, request_id: requestId, replayed: true, added: 0 } : receipt;
}

async function run() {
  const { command, flags } = args();
  const origin = originOf(flags["base-url"] ?? process.env.BOOKEEPER_URL ?? "https://lollipopz.cn");
  const store = sessionStore(origin);
  if (command === "login") {
    const username = (flags.username ?? "admin").trim();
    const password = flags["password-stdin"] ? (await stdinText(4096)).replace(/\r?\n$/, "") : await passwordPrompt(origin);
    if (!username || !password || /[\r\n\0]/.test(password)) fail("用户名和密码不能为空，密码仅接受一行。");
    const previous = await store.read().catch(() => "");
    const auth = await api(origin, previous)("/api/login", { username, password, remember: true, client: "cli" });
    await store.save(auth.token);
    return { authenticated: true, origin, ...(auth.mustChange ? { must_change: true, next: "bookeeper passwd" } : {}) };
  }
  if (command === "logout") {
    if (flags.others) return api(origin, await store.read())("/api/account/revoke-others", {});
    try { await api(origin, await store.read())("/api/logout", {}); }
    catch { fail("服务器注销未确认，本机会话已清除。"); }
    finally { await store.clear(); }
    return { authenticated: false, origin };
  }
  const request = api(origin, await store.read());
  switch (command) {
    case "sessions": return request("/api/account/sessions");
    case "passwd": {
      const session = await request("/api/session");
      if (!session.authenticated) fail("请先运行 bookeeper login。");
      if (!process.stdin.isTTY || !process.stderr.isTTY) fail("请在交互终端运行 bookeeper passwd。");
      const current_password = await passwordPrompt(origin, "当前密码");
      const new_password = await passwordPrompt(origin, "新密码（12 至 128 个字符）");
      if (!new_password.trim() || Array.from(new_password).length < 12 || Array.from(new_password).length > 128 ||
          new_password === current_password) fail("新密码需与当前密码不同，长度 12 至 128 个字符。");
      if (await passwordPrompt(origin, "再次输入新密码") !== new_password) fail("两次输入的新密码不一致。");
      const auth = await request("/api/account/password", { current_password, new_password });
      await store.save(auth.token);
      return { changed: true, authenticated: true, origin };
    }
    case "whoami": {
      const { authenticated, passwordRequired, user: account, expires_at } = await request("/api/session");
      const user = account ? {
        id: account.id, username: account.username, display_name: account.display_name,
        role: account.role, must_change: account.must_change,
      } : null;
      return { authenticated, passwordRequired, user, expires_at, origin };
    }
    case "meta": return request("/api/meta");
    case "prices": return { prices: (await request("/api/meta")).prices };
    case "list": return request("/api/records" + query(flags));
    case "summary": {
      const { rows, ...stats } = await request("/api/dashboard" + query(flags));
      return stats;
    }
    case "export": {
      if (!flags.out) fail("导出须用 --out 指定新文件路径。");
      const data = await request("/api/export.csv" + query(flags));
      await writeFile(flags.out, data, { flag: "wx", mode: 0o600 });
      return { out: resolve(flags.out), bytes: data.length };
    }
    case "quote":
    case "add": return quoteOrAdd(request, flags, command === "add");
  }
}

try {
  if (!argv.length || argv.includes("--help") || argv.includes("-h") || argv[0] === "help") {
    console.log(json ? JSON.stringify({ help }) : help);
  } else {
    const data = await run();
    console.log(JSON.stringify(data, null, json ? 0 : 2));
  }
} catch (error) {
  const message = error instanceof CliError ? error.message : error?.code === "EEXIST" ?
    "目标文件已存在，请指定新的输出路径。" : "操作失败，请检查文件路径和权限。";
  console.error(json ? JSON.stringify({ error: message }) : "错误：" + message);
  process.exitCode = 1;
}
