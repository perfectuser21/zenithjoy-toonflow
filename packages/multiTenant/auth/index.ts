import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { openDatabase } from "@toonflow/multi-tenant-db";
import type { AdminDatabase, ListUserOptions, ManagedUser, UserRecord } from "@toonflow/multi-tenant-db";

export type { ListUserOptions, ManagedUser } from "@toonflow/multi-tenant-db";

export const adminAccountSchema = z.string().trim().transform(value => value.normalize("NFKC"))
  .pipe(z.string().min(1).max(64).regex(/^[^\s\u0000-\u001f\u007f]+$/))
  .refine(value => value.toLowerCase().length <= 64);
export const passwordSchema = z.string().min(8).max(128);
export const userIdSchema = z.uuid();
export const userListSchema = z.object({
  search: z.string().trim().max(64).transform(value => accountKey(value)).pipe(z.string().max(64)),
  page: z.number().int().min(1).max(100000000),
  pageSize: z.number().int().min(1).max(100),
  status: z.enum(["all", "enabled", "disabled"]),
});
export type AuthIdentity = { id: string; userName: string; role: "admin" | "user" };
export const adminWebSessionLifetimeMs = 8 * 60 * 60 * 1000;
const browserSessionExpiry = -1;

function digest(value: string) { return createHash("sha256").update(value).digest("hex"); }
function fail(message: string, status: number): never { throw Object.assign(new Error(message), { status }); }
function accountKey(value: string) { return value.normalize("NFKC").toLowerCase(); }

function platformAdminIds() {
  const ids = (process.env.TOONFLOW_PLATFORM_ADMIN_USER_IDS ?? "").split(",").map(id => id.trim());
  return new Set(ids.filter(id => userIdSchema.safeParse(id).success));
}

export function isNamedPlatformAdminId(userId: string) {
  return platformAdminIds().has(userId);
}

function failedLogin(user: { failedAttempts: number; lockedUntil: number }, now: number) {
  const failedAttempts = user.lockedUntil ? 1 : user.failedAttempts + 1;
  return { failedAttempts, lockedUntil: failedAttempts >= 5 ? now + 60000 : 0 };
}

async function completeOrdinaryLogin(db: AdminDatabase, user: UserRecord, password: string) {
  const now = Date.now();
  if (user.disabled) fail("账号已禁用", 403);
  if (user.lockedUntil > now) fail("尝试次数过多，请稍后重试", 429);
  if (!await Bun.password.verify(password, user.passwordHash)) {
    await db.updateUser(user.id, failedLogin(user, now), user.authVersion);
    fail("账号或密码错误", 401);
  }
  if (!await db.completeUserLogin(user.id, user.authVersion, Date.now())) fail("账号状态已变更，请重新登录", 401);
}

export function createMultiTenant(dataDirectory: string) {
  let database: Promise<AdminDatabase | undefined> | undefined;
  let queue = Promise.resolve();
  let adminSessionHash: string | undefined;
  const platformAdminSessionKey = randomBytes(32);
  // 会话摘要使用本次进程密钥，管理令牌无法用于创作端，重启后需重新登录。
  function platformAdminSessionHash(token: string) {
    return createHmac("sha256", platformAdminSessionKey).update(token).digest("hex");
  }
  async function getDatabase(create = false) {
    if (database) {
      const current = await database;
      if (current) return current;
    }
    const opening = openDatabase(dataDirectory, create);
    database = opening;
    try {
      const current = await opening;
      if (!current && database === opening) database = undefined;
      return current;
    } catch (error) {
      if (database === opening) database = undefined;
      throw error;
    }
  }
  function serial<T>(action: () => Promise<T>) {
    const current = queue.then(action);
    queue = current.then(() => {}, () => {});
    return current;
  }
  async function createWebSession(db: AdminDatabase, user: AuthIdentity, authVersion = 0) {
    const token = randomBytes(32).toString("hex");
    const expiresAt = user.role === "user" ? browserSessionExpiry : Date.now() + adminWebSessionLifetimeMs;
    await db.createWebSession({ tokenHash: digest(token), userId: user.id, role: user.role, expiresAt, authVersion });
    return { token, user };
  }
  async function createNamedAdminSession(db: AdminDatabase, user: UserRecord, password: string) {
    await completeOrdinaryLogin(db, user, password);
    const token = randomBytes(32).toString("hex");
    await db.createWebSession({ tokenHash: platformAdminSessionHash(token), userId: user.id, role: "admin",
      expiresAt: Date.now() + adminWebSessionLifetimeMs, authVersion: user.authVersion });
    return token;
  }
  async function authorizeNamedAdmin(token: string): Promise<AuthIdentity> {
    if (!/^[a-f0-9]{64}$/.test(token)) fail("请先登录多租户管理后台", 401);
    const adminIds = platformAdminIds();
    if (!adminIds.size) fail("管理会话已失效，请重新登录", 401);
    const db = await getDatabase();
    if (!db) fail("管理会话已失效，请重新登录", 401);
    const session = await db.getWebSession(platformAdminSessionHash(token));
    if (session?.role !== "admin" || session.expiresAt <= Date.now() || !adminIds.has(session.userId)) {
      fail("管理会话已失效，请重新登录", 401);
    }
    const user = await db.getUserById(session.userId);
    if (!user || user.disabled || user.authVersion !== session.authVersion) fail("管理会话已失效，请重新登录", 401);
    return { id: user.id, userName: user.userName, role: "admin" };
  }
  async function addUser(db: AdminDatabase, account: string, password: string, selfRegistration = false) {
    const admin = await db.getAdmin();
    if (!admin) fail("请先设置超级管理员账号", 409);
    await db.initialize();
    const userNameKey = accountKey(account);
    if (userNameKey === accountKey(admin.userName) || await db.getUser(userNameKey)) fail("账号已存在，请使用其他账号", 409);
    const passwordHash = await Bun.password.hash(password, { algorithm: "argon2id" });
    const user = { id: randomUUID(), userName: account, userNameKey, passwordHash, createdAt: Date.now() };
    if (selfRegistration && !await db.getRegistrationEnabled()) fail("当前已关闭注册，请联系管理员创建账号", 403);
    try { await db.createUser(user); }
    catch (error) {
      if (await db.getUser(userNameKey)) fail("账号已存在，请使用其他账号", 409);
      throw error;
    }
    return user;
  }
  return {
    async isConfigured() {
      const db = await getDatabase();
      return !!(await db?.getAdmin());
    },
    async getRegistrationEnabled() {
      const db = await getDatabase();
      return db ? db.getRegistrationEnabled() : true;
    },
    async setRegistrationEnabled(enabled: boolean) {
      const value = z.boolean().parse(enabled);
      const db = await getDatabase();
      if (!db) fail("请先设置超级管理员账号", 409);
      await db.initializeSettings();
      await db.setRegistrationEnabled(value);
      return value;
    },
    async getAdminIdentity(): Promise<AuthIdentity | null> {
      const db = await getDatabase();
      const admin = await db?.getAdmin();
      return admin ? { id: "admin", userName: admin.userName, role: "admin" } : null;
    },
    setup(userName: string, password: string) {
      const account = adminAccountSchema.parse(userName);
      passwordSchema.parse(password);
      return serial(async () => {
        const db = await getDatabase(true);
        if (!db) fail("多租户数据库尚未初始化", 503);
        await db.initialize();
        await db.initializeSettings();
        if (await db.getAdmin()) fail("超级管理员账号已设置，请登录管理后台", 409);
        await db.initializeOrganizations();
        await db.initializeSkillLibrary();
        const passwordHash = await Bun.password.hash(password, { algorithm: "argon2id" });
        try { await db.createAdmin(account, passwordHash); }
        catch {
          if (await db.getAdmin()) fail("超级管理员账号已设置，请登录管理后台", 409);
          fail("超级管理员账号保存失败", 500);
        }
      });
    },
    loginNamedAdmin(userName: string, password: string) {
      const key = accountKey(adminAccountSchema.parse(userName));
      passwordSchema.parse(password);
      return serial(async () => {
        const db = await getDatabase();
        if (!db) fail("请先设置超级管理员账号", 409);
        await db.initialize();
        const admin = await db.getAdmin();
        if (!admin) fail("请先设置超级管理员账号", 409);
        const adminIds = platformAdminIds();
        const user = adminIds.size && key !== accountKey(admin.userName) ? await db.getUser(key) : undefined;
        if (!user || !adminIds.has(user.id)) {
          await Bun.password.verify(password, admin.passwordHash);
          fail("超级管理员账号或密码错误", 401);
        }
        return createNamedAdminSession(db, user, password);
      });
    },
    login(userName: string, password: string) {
      const account = adminAccountSchema.parse(userName);
      passwordSchema.parse(password);
      return serial(async () => {
        const db = await getDatabase();
        if (!db) fail("请先设置超级管理员账号", 409);
        await db.initialize();
        const admin = await db.getAdmin();
        if (!admin) fail("请先设置超级管理员账号", 409);
        const key = accountKey(account);
        const isRoot = key === accountKey(admin.userName);
        const adminIds = platformAdminIds();
        if (!isRoot && adminIds.size) {
          const user = await db.getUser(key);
          if (user && adminIds.has(user.id)) return createNamedAdminSession(db, user, password);
        }
        const now = Date.now();
        if (admin.lockedUntil > now) fail("尝试次数过多，请稍后重试", 429);
        const passwordMatches = await Bun.password.verify(password, admin.passwordHash);
        if (!isRoot || !passwordMatches) {
          await db.updateAdmin(failedLogin(admin, now));
          fail("超级管理员账号或密码错误", 401);
        }
        const token = randomBytes(32).toString("hex");
        await db.updateAdmin({ sessionHash: digest(token), sessionExpiresAt: now + adminWebSessionLifetimeMs, failedAttempts: 0, lockedUntil: 0 });
        adminSessionHash = digest(token);
        return token;
      });
    },
    authorizeNamedAdmin,
    async authorize(token: string): Promise<AuthIdentity> {
      if (!/^[a-f0-9]{64}$/.test(token)) fail("请先登录多租户管理后台", 401);
      const tokenHash = digest(token);
      if (adminSessionHash === tokenHash) {
        const db = await getDatabase();
        const admin = await db?.getAdmin();
        if (!admin?.sessionHash || admin.sessionExpiresAt <= Date.now()) fail("管理会话已失效，请重新登录", 401);
        const actual = Buffer.from(tokenHash, "hex");
        const expected = Buffer.from(admin.sessionHash, "hex");
        if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) fail("管理会话已失效，请重新登录", 401);
        return { id: "admin", userName: admin.userName, role: "admin" };
      }
      return authorizeNamedAdmin(token);
    },
    logout(token: string) {
      return serial(async () => {
        if (!/^[a-f0-9]{64}$/.test(token)) return;
        const db = await getDatabase();
        if (adminSessionHash === digest(token)) {
          await db?.updateAdmin({ sessionHash: null, sessionExpiresAt: 0 });
          adminSessionHash = undefined;
          return;
        }
        const tokenHash = platformAdminSessionHash(token);
        if ((await db?.getWebSession(tokenHash))?.role === "admin") await db?.expireWebSession(tokenHash);
      });
    },
    register(userName: string, password: string) {
      const account = adminAccountSchema.parse(userName);
      passwordSchema.parse(password);
      return serial(async () => {
        const db = await getDatabase();
        if (!db) fail("请先设置超级管理员账号", 409);
        if (!await db.getRegistrationEnabled()) fail("当前已关闭注册，请联系管理员创建账号", 403);
        const user = await addUser(db, account, password, true);
        if (!await db.completeUserLogin(user.id, 0, Date.now())) fail("账号状态已变更，请重新登录", 401);
        return createWebSession(db, { id: user.id, userName: user.userName, role: "user" });
      });
    },
    async listUsers(options: ListUserOptions) {
      const input = userListSchema.parse(options);
      const db = await getDatabase();
      if (!db) fail("请先设置超级管理员账号", 409);
      await db.initialize();
      return { ...await db.listUsers(input), page: input.page, pageSize: input.pageSize };
    },
    createUser(userName: string, password: string): Promise<ManagedUser> {
      const account = adminAccountSchema.parse(userName);
      passwordSchema.parse(password);
      return serial(async () => {
        const db = await getDatabase();
        if (!db) fail("请先设置超级管理员账号", 409);
        const user = await addUser(db, account, password);
        return { id: user.id, userName: user.userName, disabled: false, createdAt: user.createdAt, lastLoginAt: 0 };
      });
    },
    setUserDisabled(id: string, disabled: boolean) {
      const userId = userIdSchema.parse(id);
      const value = z.boolean().parse(disabled);
      return serial(async () => {
        const db = await getDatabase();
        if (!db) fail("账号不存在", 404);
        await db.initialize();
        if (!await db.setUserDisabled(userId, value)) fail("账号不存在", 404);
      });
    },
    resetUserPassword(id: string, password: string) {
      const userId = userIdSchema.parse(id);
      passwordSchema.parse(password);
      return serial(async () => {
        const db = await getDatabase();
        if (!db) fail("账号不存在", 404);
        await db.initialize();
        const passwordHash = await Bun.password.hash(password, { algorithm: "argon2id" });
        if (!await db.resetUserPassword(userId, passwordHash)) fail("账号不存在", 404);
      });
    },
    loginWeb(userName: string, password: string) {
      const account = adminAccountSchema.parse(userName);
      passwordSchema.parse(password);
      return serial(async () => {
        const db = await getDatabase();
        if (!db) fail("请先设置超级管理员账号", 409);
        await db.initialize();
        const admin = await db.getAdmin();
        if (!admin) fail("请先设置超级管理员账号", 409);
        const key = accountKey(account);
        if (key !== accountKey(admin.userName)) {
          const user = await db.getUser(key);
          if (!user) {
            await Bun.password.verify(password, admin.passwordHash);
            fail("账号或密码错误", 401);
          }
          await completeOrdinaryLogin(db, user, password);
          return createWebSession(db, { id: user.id, userName: user.userName, role: "user" }, user.authVersion);
        }
        const now = Date.now();
        if (admin.lockedUntil > now) fail("尝试次数过多，请稍后重试", 429);
        if (!await Bun.password.verify(password, admin.passwordHash)) {
          await db.updateAdmin(failedLogin(admin, now));
          fail("账号或密码错误", 401);
        }
        await db.updateAdmin({ failedAttempts: 0, lockedUntil: 0 });
        return createWebSession(db, { id: "admin", userName: admin.userName, role: "admin" });
      });
    },
    async authenticateWeb(token: string): Promise<AuthIdentity | null> {
      if (!/^[a-f0-9]{64}$/.test(token)) return null;
      const db = await getDatabase();
      if (!db) return null;
      // ACT: 单实例阶段在已有 Cookie 首次鉴权时只做幂等建表、补列，保证旧会话升级后仍能读取。
      await db.initialize();
      const session = await db.getWebSession(digest(token));
      if (!session) return null;
      const isBrowserSession = session.role === "user" && session.expiresAt === browserSessionExpiry;
      if (!isBrowserSession && session.expiresAt <= Date.now()) return null;
      if (session.role === "admin" && session.userId === "admin") {
        const admin = await db.getAdmin();
        return admin ? { id: "admin", userName: admin.userName, role: "admin" } : null;
      }
      if (session.role !== "user") return null;
      const user = await db.getUserById(session.userId);
      return user && !user.disabled && user.authVersion === session.authVersion ? { id: user.id, userName: user.userName, role: "user" } : null;
    },
    async loginHostWeb() {
      const db = await getDatabase();
      const admin = await db?.getAdmin();
      if (!db || !admin) fail("请先设置超级管理员账号", 409);
      await db.initialize();
      return createWebSession(db, { id: "admin", userName: admin.userName, role: "admin" });
    },
    async readUserSettings(userId: string) {
      const db = await getDatabase();
      if (!db) fail("账号不存在", 404);
      await db.initialize();
      const user = await db.getUserById(userId);
      if (!user) fail("账号不存在", 404);
      return { settings: user.settings ?? {}, revision: user.settingsRevision };
    },
    async writeUserSettings(userId: string, settings: Record<string, unknown>, expectedRevision: number) {
      z.number().int().min(0).max(2147483646).parse(expectedRevision);
      const data = z.record(z.string(), z.json()).parse(settings);
      if (Buffer.byteLength(JSON.stringify(data)) > 1024 * 1024) fail("设置内容过大", 413);
      const db = await getDatabase();
      if (!db) fail("账号不存在", 404);
      await db.initialize();
      if (!await db.writeUserSettings(userId, data, expectedRevision)) fail("设置已更新，请重新读取后保存", 409);
      return { settings: data, revision: expectedRevision + 1 };
    },
    async logoutWeb(token: string) {
      if (!/^[a-f0-9]{64}$/.test(token)) return;
      const db = await getDatabase();
      if (!db) return;
      await db.initialize();
      if (await db.getWebSession(digest(token))) await db.expireWebSession(digest(token));
    },
  };
}
