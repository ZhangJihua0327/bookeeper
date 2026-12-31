import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { pathToFileURL } from "node:url";

import { MysqlAccountStore, type AccountStore } from "./account-store.js";
import { AuthError, hashPassword, matchesPassword, validateNewPassword } from "./auth.js";

export async function resetAdminPassword(store: AccountStore, username: string, password: string) {
  validateNewPassword(password);
  const account = await store.findByUsername(username);
  if (!account || account.disabled || account.role !== "admin") {
    throw new AuthError(403, "只能恢复已启用的管理员账号");
  }
  if (await matchesPassword(password, account.password_hash)) {
    throw new AuthError(400, "新密码需与当前密码不同");
  }
  // 按读取时的版本更新，避免并发停用或降级后仍重置密码。存储层在同一事务撤销所有会话。
  const password_hash = await hashPassword(password);
  const updated = await store.updateAccount(account.id, { password_hash, must_change: false }, account.revision);
  if (!updated) throw new AuthError(409, "账号已被修改，请核实后重新操作");
}

async function promptPassword() {
  const { stdin, stderr } = process;
  if (!stdin.isTTY || !stderr.isTTY) throw new AuthError(400, "请在服务器交互式终端运行，不接受管道输入");

  // 让 readline 处理编辑键，丢弃所有回显，不保留输入历史。
  const output = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const terminal = createInterface({ input: stdin, output, terminal: true, historySize: 0 });
  const cancel = new AbortController();
  terminal.once("SIGINT", () => cancel.abort());
  terminal.once("close", () => cancel.abort());
  try {
    stderr.write("管理员新密码（12 至 128 个字符，输入时不显示） ");
    const password = await terminal.question("", { signal: cancel.signal });
    stderr.write("\n再输入一次新密码 ");
    const confirmation = await terminal.question("", { signal: cancel.signal });
    if (password !== confirmation) throw new AuthError(400, "两次输入的新密码不一致");
    return password;
  } catch (error) {
    if (cancel.signal.aborted) throw new AuthError(400, "已取消恢复");
    throw error;
  } finally {
    terminal.close();
    stderr.write("\n");
  }
}

async function main([username = "admin", ...extra]: string[]) {
  if (extra.length || !/^[a-z0-9][a-z0-9._-]{2,31}$/i.test(username)) {
    throw new AuthError(400, "用法 node dist/src/server/recover-admin.js [管理员账号]，请勿通过参数传递密码");
  }
  const password = await promptPassword();
  const { config } = await import("./config.js");
  const { createPool } = await import("./db.js");
  const pool = createPool(config.db);
  try {
    await resetAdminPassword(new MysqlAccountStore(pool), username, password);
    process.stderr.write("管理员密码已更新，所有设备需重新登录。\n");
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error instanceof AuthError ? error.message : "恢复失败，请检查数据库连接和账号表状态");
    process.exitCode = 1;
  });
}
