import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from "mysql2/promise";

import type { Role } from "../shared/types.js";

export interface Account {
  id: number;
  username: string;
  display_name: string;
  role: Role;
  password_hash: string;
  disabled: boolean;
  must_change: boolean;
  revision: number;
}

export interface AccountSession {
  token_hash: string;
  user_id: number;
  device: string;
  created_at: number;
  last_seen: number;
  expires_at: number;
}

export type AccountInput = Omit<Account, "id" | "revision">;
export type AccountPatch = Partial<Omit<AccountInput, "username">>;
type SessionLookup = { account: Account; session: AccountSession };

export interface AccountStore {
  countAccounts(): Promise<number>;
  ensureAdminHash(password_hash: string): Promise<void>;
  findByUsername(username: string): Promise<Account | null>;
  findById(id: number): Promise<Account | null>;
  listAccounts(): Promise<Account[]>;
  createAccount(input: AccountInput): Promise<Account | null>;
  updateAccount(id: number, patch: AccountPatch, expectedRevision: number): Promise<Account | null>;
  createSession(session: AccountSession, expectedRevision: number): Promise<boolean>;
  getSession(hash: string, now: number): Promise<SessionLookup | null>;
  listSessions(userId: number, now: number): Promise<AccountSession[]>;
  deleteSession(hash: string): Promise<boolean>;
  revokeOthers(userId: number, keepHash: string): Promise<number>;
  revokeAll(userId: number): Promise<number>;
}

export class LastAdminError extends Error {
  constructor() {
    super("必须保留至少一个启用的管理员账号");
    this.name = "LastAdminError";
  }
}

const ACTIVITY_INTERVAL = 60_000;

function initialAdmin(password_hash: string): AccountInput {
  return { username: "admin", display_name: "管理员", role: "admin", password_hash, disabled: false, must_change: false };
}

function usernameKey(username: string) {
  return username.trim().toLowerCase();
}

function isAdmin(account: Account) {
  return account.role === "admin" && !account.disabled;
}

function applyPatch(current: Account, patch: AccountPatch, otherAdmin: boolean) {
  const account: Account = {
    id: current.id,
    username: current.username,
    display_name: patch.display_name ?? current.display_name,
    role: patch.role ?? current.role,
    password_hash: patch.password_hash ?? current.password_hash,
    disabled: patch.disabled ?? current.disabled,
    must_change: patch.must_change ?? current.must_change,
    revision: current.revision + 1,
  };
  if (isAdmin(current) && !isAdmin(account) && !otherAdmin) throw new LastAdminError();
  const revoke = account.password_hash !== current.password_hash || account.role !== current.role ||
    account.disabled !== current.disabled || account.must_change !== current.must_change;
  return { account, revoke };
}

function validSession(session: AccountSession) {
  return session.token_hash.length > 0 &&
    [session.created_at, session.last_seen, session.expires_at].every(Number.isSafeInteger) &&
    session.created_at >= 0 && session.created_at <= session.last_seen && session.last_seen < session.expires_at;
}

export class MemoryAccountStore implements AccountStore {
  private readonly accounts = new Map<number, Account>();
  private readonly sessions = new Map<string, AccountSession>();

  async countAccounts() {
    return this.accounts.size;
  }

  async ensureAdminHash(password_hash: string) {
    if (!this.accounts.size) await this.createAccount(initialAdmin(password_hash));
  }

  async findByUsername(username: string) {
    const key = usernameKey(username);
    for (const account of this.accounts.values()) {
      if (account.username === key) return { ...account };
    }
    return null;
  }

  async findById(id: number) {
    const account = this.accounts.get(id);
    return account ? { ...account } : null;
  }

  async listAccounts() {
    return [...this.accounts.values()].map(account => ({ ...account }));
  }

  async createAccount(input: AccountInput) {
    const username = usernameKey(input.username);
    if ([...this.accounts.values()].some(item => item.username === username)) return null;
    const account = { ...input, username, id: this.accounts.size + 1, revision: 1 };
    this.accounts.set(account.id, account);
    return { ...account };
  }

  async updateAccount(id: number, patch: AccountPatch, expectedRevision: number) {
    const current = this.accounts.get(id);
    if (!current || current.revision !== expectedRevision) return null;
    const otherAdmin = [...this.accounts.values()].some(item => item.id !== id && isAdmin(item));
    const { account, revoke } = applyPatch(current, patch, otherAdmin);
    this.accounts.set(id, account);
    if (revoke) this.removeSessions(id);
    return { ...account };
  }

  async createSession(session: AccountSession, expectedRevision: number) {
    const account = this.accounts.get(session.user_id);
    if (!account || account.disabled || account.revision !== expectedRevision ||
        !validSession(session) || this.sessions.has(session.token_hash)) return false;
    this.sessions.set(session.token_hash, { ...session });
    for (const item of this.sessions.values()) {
      if (item.user_id === session.user_id && item.expires_at <= session.created_at) this.sessions.delete(item.token_hash);
    }
    return true;
  }

  async getSession(hash: string, now: number) {
    const session = this.sessions.get(hash);
    if (!session || session.expires_at <= now) return null;
    const account = this.accounts.get(session.user_id);
    if (!account || account.disabled) return null;
    if (now - session.last_seen >= ACTIVITY_INTERVAL) session.last_seen = now;
    return { account: { ...account }, session: { ...session } };
  }

  async listSessions(userId: number, now: number) {
    const account = this.accounts.get(userId);
    if (!account || account.disabled) return [];
    return [...this.sessions.values()].filter(item => item.user_id === userId && item.expires_at > now)
      .sort((a, b) => b.last_seen - a.last_seen || b.created_at - a.created_at || (a.token_hash < b.token_hash ? -1 : 1))
      .map(item => ({ ...item }));
  }

  async deleteSession(hash: string) {
    return this.sessions.delete(hash);
  }

  private removeSessions(userId: number, keepHash?: string) {
    let count = 0;
    for (const item of this.sessions.values()) {
      if (item.user_id === userId && item.token_hash !== keepHash && this.sessions.delete(item.token_hash)) count++;
    }
    return count;
  }

  async revokeOthers(userId: number, keepHash: string) {
    return this.removeSessions(userId, keepHash);
  }

  async revokeAll(userId: number) {
    return this.removeSessions(userId);
  }
}

const ACCOUNT_FIELDS = "id, username, display_name, role, password_hash, disabled, must_change, revision";
const SESSION_FIELDS = "s.token_hash, s.user_id, s.device, s.created_at, s.last_seen, s.expires_at";
const SESSION_JOIN = "FROM account_sessions s JOIN accounts a ON a.id = s.user_id";

function readAccount(row: RowDataPacket): Account {
  return {
    id: Number(row.id), username: row.username, display_name: row.display_name, role: row.role,
    password_hash: row.password_hash, disabled: Boolean(row.disabled), must_change: Boolean(row.must_change),
    revision: Number(row.revision),
  };
}

function readSession(row: RowDataPacket): AccountSession {
  return {
    token_hash: row.token_hash, user_id: Number(row.user_id), device: row.device,
    created_at: Number(row.created_at), last_seen: Number(row.last_seen), expires_at: Number(row.expires_at),
  };
}

function sqlCode(error: unknown) {
  return (error as NodeJS.ErrnoException | null)?.code;
}

async function insertAccount(db: Pool | PoolConnection, input: AccountInput): Promise<Account | null> {
  const account = { ...input, username: usernameKey(input.username) };
  try {
    const [result] = await db.execute<ResultSetHeader>(
      "INSERT INTO accounts (username, display_name, role, password_hash, disabled, must_change) VALUES (?, ?, ?, ?, ?, ?)",
      [account.username, account.display_name, account.role, account.password_hash, account.disabled, account.must_change],
    );
    return { ...account, id: result.insertId, revision: 1 };
  } catch (error) {
    if (sqlCode(error) === "ER_DUP_ENTRY") return null;
    throw error;
  }
}

export class MysqlAccountStore implements AccountStore {
  constructor(private readonly pool: Pool) {}

  private async transaction<T>(work: (connection: PoolConnection) => Promise<T>): Promise<T> {
    const db = await this.pool.getConnection();
    try {
      await db.beginTransaction();
      const result = await work(db);
      await db.commit();
      return result;
    } catch (error) {
      await db.rollback();
      throw error;
    } finally {
      db.release();
    }
  }

  async countAccounts() {
    const [rows] = await this.pool.execute<RowDataPacket[]>("SELECT COUNT(*) AS total FROM accounts");
    return Number(rows[0].total);
  }

  async ensureAdminHash(password_hash: string) {
    const bootstrap = () => this.transaction(async db => {
      const [rows] = await db.execute<RowDataPacket[]>("SELECT id FROM accounts ORDER BY id LIMIT 1 FOR UPDATE");
      if (!rows.length) await insertAccount(db, initialAdmin(password_hash));
    });
    try {
      await bootstrap();
    } catch (error) {
      // 空表并发启动时可能同时持有间隙锁。被回滚的一方重新检查，绝不覆盖已有密码。
      if (sqlCode(error) !== "ER_LOCK_DEADLOCK") throw error;
      await bootstrap();
    }
  }

  async findByUsername(username: string) {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT ${ACCOUNT_FIELDS} FROM accounts WHERE username = ?`, [usernameKey(username)],
    );
    return rows.length ? readAccount(rows[0]) : null;
  }

  async findById(id: number) {
    const [rows] = await this.pool.execute<RowDataPacket[]>(`SELECT ${ACCOUNT_FIELDS} FROM accounts WHERE id = ?`, [id]);
    return rows.length ? readAccount(rows[0]) : null;
  }

  async listAccounts() {
    const [rows] = await this.pool.execute<RowDataPacket[]>(`SELECT ${ACCOUNT_FIELDS} FROM accounts ORDER BY id`);
    return rows.map(readAccount);
  }

  async createAccount(input: AccountInput) {
    return insertAccount(this.pool, input);
  }

  async updateAccount(id: number, patch: AccountPatch, expectedRevision: number) {
    return this.transaction(async db => {
      // 统一先按 id 锁住启用中的管理员，避免两个并发降级请求都认为还有另一名管理员。
      const [admins] = await db.execute<RowDataPacket[]>(
        "SELECT id FROM accounts WHERE role = 'admin' AND disabled = 0 ORDER BY id FOR UPDATE",
      );
      const [rows] = await db.execute<RowDataPacket[]>(`SELECT ${ACCOUNT_FIELDS} FROM accounts WHERE id = ? FOR UPDATE`, [id]);
      if (!rows.length || Number(rows[0].revision) !== expectedRevision) return null;
      const { account, revoke } = applyPatch(readAccount(rows[0]), patch, admins.some(row => Number(row.id) !== id));
      await db.execute(
        `UPDATE accounts SET display_name = ?, role = ?, password_hash = ?, disabled = ?, must_change = ?,
          revision = revision + 1 WHERE id = ?`,
        [account.display_name, account.role, account.password_hash, account.disabled, account.must_change, id],
      );
      if (revoke) await db.execute("DELETE FROM account_sessions WHERE user_id = ?", [id]);
      return account;
    });
  }

  async createSession(session: AccountSession, expectedRevision: number) {
    if (!validSession(session)) return false;
    const { token_hash, user_id, device, created_at, last_seen, expires_at } = session;
    return this.transaction(async db => {
      // 与改密、停用使用同一行锁，防止旧凭据在撤销会话后又创建新会话。
      const [rows] = await db.execute<RowDataPacket[]>(
        "SELECT revision, disabled FROM accounts WHERE id = ? FOR UPDATE", [user_id],
      );
      if (!rows.length || rows[0].disabled || Number(rows[0].revision) !== expectedRevision) return false;
      try {
        await db.execute(
          "INSERT INTO account_sessions (token_hash, user_id, device, created_at, last_seen, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
          [token_hash, user_id, device, created_at, last_seen, expires_at],
        );
      } catch (error) {
        if (sqlCode(error) === "ER_DUP_ENTRY") return false;
        throw error;
      }
      await db.execute("DELETE FROM account_sessions WHERE user_id = ? AND expires_at <= ?", [user_id, created_at]);
      return true;
    });
  }

  private async lookupSession(hash: string, now: number): Promise<SessionLookup | null> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT ${ACCOUNT_FIELDS}, ${SESSION_FIELDS} ${SESSION_JOIN}
       WHERE s.token_hash = ? AND s.expires_at > ? AND a.disabled = 0`,
      [hash, now],
    );
    return rows.length ? { account: readAccount(rows[0]), session: readSession(rows[0]) } : null;
  }

  async getSession(hash: string, now: number) {
    const found = await this.lookupSession(hash, now);
    if (found && now - found.session.last_seen >= ACTIVITY_INTERVAL) {
      const [result] = await this.pool.execute<ResultSetHeader>(
        "UPDATE account_sessions SET last_seen = ? WHERE token_hash = ? AND last_seen <= ? AND expires_at > ?",
        [now, hash, now - ACTIVITY_INTERVAL, now],
      );
      // 并发请求已更新活跃时间，或在本次读取之后会话已被撤销。
      if (!result.affectedRows) return this.lookupSession(hash, now);
      found.session.last_seen = now;
    }
    return found;
  }

  async listSessions(userId: number, now: number) {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT ${SESSION_FIELDS} ${SESSION_JOIN} WHERE s.user_id = ? AND s.expires_at > ? AND a.disabled = 0
       ORDER BY s.last_seen DESC, s.created_at DESC, s.token_hash`,
      [userId, now],
    );
    return rows.map(readSession);
  }

  async deleteSession(hash: string) {
    const [result] = await this.pool.execute<ResultSetHeader>("DELETE FROM account_sessions WHERE token_hash = ?", [hash]);
    return result.affectedRows > 0;
  }

  async revokeOthers(userId: number, keepHash: string) {
    const [result] = await this.pool.execute<ResultSetHeader>(
      "DELETE FROM account_sessions WHERE user_id = ? AND token_hash <> ?", [userId, keepHash],
    );
    return result.affectedRows;
  }

  async revokeAll(userId: number) {
    const [result] = await this.pool.execute<ResultSetHeader>("DELETE FROM account_sessions WHERE user_id = ?", [userId]);
    return result.affectedRows;
  }
}
