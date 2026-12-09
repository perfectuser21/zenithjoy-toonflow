import { bigint, boolean, index as mysqlIndex, uniqueIndex as mysqlUniqueIndex, int, json, mysqlEnum, mysqlTable, primaryKey as mysqlPrimaryKey, varchar } from "drizzle-orm/mysql-core";
import { index as sqliteIndex, uniqueIndex as sqliteUniqueIndex, integer, primaryKey as sqlitePrimaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const sqliteAdmin = sqliteTable("multiTenantAdmin", {
  id: integer("id").primaryKey(),
  userName: text("userName").notNull().default("admin"),
  passwordHash: text("passwordHash").notNull(),
  sessionHash: text("sessionHash"),
  sessionExpiresAt: integer("sessionExpiresAt").notNull().default(0),
  failedAttempts: integer("failedAttempts").notNull().default(0),
  lockedUntil: integer("lockedUntil").notNull().default(0),
});

export const mysqlAdmin = mysqlTable("multiTenantAdmin", {
  id: int("id").primaryKey(),
  userName: varchar("userName", { length: 64 }).notNull().default("admin"),
  passwordHash: varchar("passwordHash", { length: 255 }).notNull(),
  sessionHash: varchar("sessionHash", { length: 64 }),
  sessionExpiresAt: bigint("sessionExpiresAt", { mode: "number" }).notNull().default(0),
  failedAttempts: int("failedAttempts").notNull().default(0),
  lockedUntil: bigint("lockedUntil", { mode: "number" }).notNull().default(0),
});

export const sqliteUser = sqliteTable("multiTenantUser", {
  id: text("id").primaryKey(),
  userName: text("userName").notNull(),
  userNameKey: text("userNameKey").notNull().unique(),
  passwordHash: text("passwordHash").notNull(),
  failedAttempts: integer("failedAttempts").notNull().default(0),
  lockedUntil: integer("lockedUntil").notNull().default(0),
  settings: text("settings", { mode: "json" }).$type<Record<string, unknown>>(),
  settingsRevision: integer("settingsRevision").notNull().default(0),
  disabled: integer("disabled", { mode: "boolean" }).notNull().default(false),
  authVersion: integer("authVersion").notNull().default(0),
  createdAt: integer("createdAt").notNull().default(0),
  lastLoginAt: integer("lastLoginAt").notNull().default(0),
});

export const mysqlUser = mysqlTable("multiTenantUser", {
  id: varchar("id", { length: 36 }).primaryKey(),
  userName: varchar("userName", { length: 64 }).notNull(),
  userNameKey: varchar("userNameKey", { length: 64 }).notNull().unique(),
  passwordHash: varchar("passwordHash", { length: 255 }).notNull(),
  failedAttempts: int("failedAttempts").notNull().default(0),
  lockedUntil: bigint("lockedUntil", { mode: "number" }).notNull().default(0),
  settings: json("settings").$type<Record<string, unknown>>(),
  settingsRevision: int("settingsRevision").notNull().default(0),
  disabled: boolean("disabled").notNull().default(false),
  authVersion: int("authVersion").notNull().default(0),
  createdAt: bigint("createdAt", { mode: "number" }).notNull().default(0),
  lastLoginAt: bigint("lastLoginAt", { mode: "number" }).notNull().default(0),
});

export const sqliteWebSession = sqliteTable("multiTenantWebSession", {
  tokenHash: text("tokenHash").primaryKey(),
  userId: text("userId").notNull(),
  role: text("role", { enum: ["admin", "user"] }).notNull(),
  expiresAt: integer("expiresAt").notNull(),
  authVersion: integer("authVersion").notNull().default(0),
});

export const mysqlWebSession = mysqlTable("multiTenantWebSession", {
  tokenHash: varchar("tokenHash", { length: 64 }).primaryKey(),
  userId: varchar("userId", { length: 36 }).notNull(),
  role: mysqlEnum("role", ["admin", "user"]).notNull(),
  expiresAt: bigint("expiresAt", { mode: "number" }).notNull(),
  authVersion: int("authVersion").notNull().default(0),
});

export const sqliteSettings = sqliteTable("multiTenantSettings", {
  id: integer("id").primaryKey(),
  registrationEnabled: integer("registrationEnabled", { mode: "boolean" }).notNull().default(true),
});

export const mysqlSettings = mysqlTable("multiTenantSettings", {
  id: int("id").primaryKey(),
  registrationEnabled: boolean("registrationEnabled").notNull().default(true),
});

export const sqliteSourceMapping = sqliteTable("multiTenantSourceMapping", {
  id: integer("id").primaryKey(),
  mappings: text("mappings", { mode: "json" }).$type<Record<string, unknown>>().notNull(),
  revision: integer("revision").notNull(),
});

export const mysqlSourceMapping = mysqlTable("multiTenantSourceMapping", {
  id: int("id").primaryKey(),
  mappings: json("mappings").$type<Record<string, unknown>>().notNull(),
  revision: int("revision").notNull(),
});

export const sqliteModelRouting = sqliteTable("multiTenantModelRouting", {
  id: integer("id").primaryKey(),
  configuration: text("configuration", { mode: "json" }).$type<Record<string, unknown>>().notNull(),
  revision: integer("revision").notNull(),
});

export const mysqlModelRouting = mysqlTable("multiTenantModelRouting", {
  id: int("id").primaryKey(),
  configuration: json("configuration").$type<Record<string, unknown>>().notNull(),
  revision: int("revision").notNull(),
});

export const sqliteWallet = sqliteTable("multiTenantWallet", {
  userId: text("userId").notNull(),
  currency: text("currency", { enum: ["CNY", "USD"] }).notNull(),
  balanceMicros: integer("balanceMicros").notNull().default(0),
  reservedMicros: integer("reservedMicros").notNull().default(0),
}, table => [sqlitePrimaryKey({ columns: [table.userId, table.currency] })]);

export const mysqlWallet = mysqlTable("multiTenantWallet", {
  userId: varchar("userId", { length: 36 }).notNull(),
  currency: mysqlEnum("currency", ["CNY", "USD"]).notNull(),
  balanceMicros: bigint("balanceMicros", { mode: "number" }).notNull().default(0),
  reservedMicros: bigint("reservedMicros", { mode: "number" }).notNull().default(0),
}, table => [mysqlPrimaryKey({ columns: [table.userId, table.currency] })]);

export const sqliteBillingLedger = sqliteTable("multiTenantBillingLedger", {
  requestId: text("requestId").primaryKey(),
  userId: text("userId").notNull(),
  currency: text("currency", { enum: ["CNY", "USD"] }).notNull(),
  kind: text("kind", { enum: ["credit", "model"] }).notNull(),
  status: text("status", { enum: ["reserved", "settled", "released"] }).notNull(),
  requestHash: text("requestHash").notNull(),
  reservedMicros: integer("reservedMicros").notNull().default(0),
  amountMicros: integer("amountMicros").notNull().default(0),
  details: text("details", { mode: "json" }).$type<Record<string, unknown>>().notNull(),
  usage: text("usage", { mode: "json" }).$type<Record<string, unknown>>(),
  createdAt: integer("createdAt").notNull(),
  updatedAt: integer("updatedAt").notNull(),
}, table => [sqliteIndex("multiTenantBillingLedgerUserCreatedAt").on(table.userId, table.createdAt)]);

export const mysqlBillingLedger = mysqlTable("multiTenantBillingLedger", {
  requestId: varchar("requestId", { length: 36 }).primaryKey(),
  userId: varchar("userId", { length: 36 }).notNull(),
  currency: mysqlEnum("currency", ["CNY", "USD"]).notNull(),
  kind: mysqlEnum("kind", ["credit", "model"]).notNull(),
  status: mysqlEnum("status", ["reserved", "settled", "released"]).notNull(),
  requestHash: varchar("requestHash", { length: 64 }).notNull(),
  reservedMicros: bigint("reservedMicros", { mode: "number" }).notNull().default(0),
  amountMicros: bigint("amountMicros", { mode: "number" }).notNull().default(0),
  details: json("details").$type<Record<string, unknown>>().notNull(),
  usage: json("usage").$type<Record<string, unknown>>(),
  createdAt: bigint("createdAt", { mode: "number" }).notNull(),
  updatedAt: bigint("updatedAt", { mode: "number" }).notNull(),
}, table => [mysqlIndex("multiTenantBillingLedgerUserCreatedAt").on(table.userId, table.createdAt)]);

export const sqliteUserProviderKey = sqliteTable("multiTenantUserProviderKey", {
  userId: text("userId").notNull(), providerId: text("providerId").notNull(),
  cipher: text("cipher").notNull(), revision: integer("revision").notNull(),
}, table => [sqlitePrimaryKey({ columns: [table.userId, table.providerId] })]);
export const mysqlUserProviderKey = mysqlTable("multiTenantUserProviderKey", {
  userId: varchar("userId", { length: 36 }).notNull(), providerId: varchar("providerId", { length: 96 }).notNull(),
  cipher: varchar("cipher", { length: 8192 }).notNull(), revision: int("revision").notNull(),
}, table => [mysqlPrimaryKey({ columns: [table.userId, table.providerId] })]);

export const sqliteUserProviderGuard = sqliteTable("multiTenantUserProviderGuard", {
  id: integer("id").primaryKey(), cipher: text("cipher").notNull(),
});
export const mysqlUserProviderGuard = mysqlTable("multiTenantUserProviderGuard", {
  id: int("id").primaryKey(), cipher: varchar("cipher", { length: 8192 }).notNull(),
});

export const sqliteBackgroundJob = sqliteTable("multiTenantBackgroundJob", {
  jobId: text("jobId").primaryKey(), ownerId: text("ownerId").notNull(), workspaceHash: text("workspaceHash").notNull(),
  payload: text("payload", { mode: "json" }).$type<Record<string, unknown>>().notNull(), revision: integer("revision").notNull(),
  leaseOwner: text("leaseOwner"), leaseUntil: integer("leaseUntil").notNull(), leaseGeneration: integer("leaseGeneration").notNull(),
});
export const mysqlBackgroundJob = mysqlTable("multiTenantBackgroundJob", {
  jobId: varchar("jobId", { length: 36 }).primaryKey(), ownerId: varchar("ownerId", { length: 64 }).notNull(), workspaceHash: varchar("workspaceHash", { length: 64 }).notNull(),
  payload: json("payload").$type<Record<string, unknown>>().notNull(), revision: int("revision").notNull(),
  leaseOwner: varchar("leaseOwner", { length: 36 }), leaseUntil: bigint("leaseUntil", { mode: "number" }).notNull(), leaseGeneration: int("leaseGeneration").notNull(),
});

export const sqliteMaterial = sqliteTable("multiTenantMaterial", {
  id: text("id").primaryKey(), ownerId: text("ownerId").notNull(), recognized: integer("recognized", { mode: "boolean" }).notNull(),
  searchText: text("searchText").notNull(), score: integer("score").notNull(), payload: text("payload", { mode: "json" }).$type<Record<string, unknown>>().notNull(),
}, table => [sqliteIndex("multiTenantMaterialOwnerRecognizedScore").on(table.ownerId, table.recognized, table.score)]);
export const mysqlMaterial = mysqlTable("multiTenantMaterial", {
  id: varchar("id", { length: 36 }).primaryKey(), ownerId: varchar("ownerId", { length: 36 }).notNull(), recognized: boolean("recognized").notNull(),
  searchText: varchar("searchText", { length: 2048 }).notNull(), score: int("score").notNull(), payload: json("payload").$type<Record<string, unknown>>().notNull(),
}, table => [mysqlIndex("multiTenantMaterialOwnerRecognizedScore").on(table.ownerId, table.recognized, table.score)]);

export const sqliteMashupRun = sqliteTable("multiTenantMashupRun", {
  id: text("id").primaryKey(), ownerId: text("ownerId").notNull(),
  selectedMaterialIds: text("selectedMaterialIds", { mode: "json" }).$type<string[]>(),
  payload: text("payload", { mode: "json" }).$type<Record<string, unknown>>().notNull(), createdAt: integer("createdAt").notNull(),
}, table => [sqliteIndex("multiTenantMashupRunOwnerCreatedAt").on(table.ownerId, table.createdAt)]);
export const mysqlMashupRun = mysqlTable("multiTenantMashupRun", {
  id: varchar("id", { length: 36 }).primaryKey(), ownerId: varchar("ownerId", { length: 36 }).notNull(),
  selectedMaterialIds: json("selectedMaterialIds").$type<string[]>(), payload: json("payload").$type<Record<string, unknown>>().notNull(),
  createdAt: bigint("createdAt", { mode: "number" }).notNull(),
}, table => [mysqlIndex("multiTenantMashupRunOwnerCreatedAt").on(table.ownerId, table.createdAt)]);
export const sqliteVoiceCloneProfile = sqliteTable("multiTenantVoiceCloneProfile", {
  id: text("id").primaryKey(), ownerId: text("ownerId").notNull(), workspaceHash: text("workspaceHash").notNull(),
  name: text("name").notNull(), provider: text("provider", { enum: ["volcengine"] }).notNull(), speakerId: text("speakerId").notNull(),
  modelRouteId: text("modelRouteId").notNull(),
  authorizationSource: text("authorizationSource").notNull(), sampleReference: text("sampleReference").notNull(),
  authorizedAt: integer("authorizedAt").notNull(), readyAt: integer("readyAt"), revokedAt: integer("revokedAt"),
  revision: integer("revision").notNull(),
}, table => [sqliteIndex("multiTenantVoiceCloneOwnerWorkspace").on(table.ownerId, table.workspaceHash)]);

export const mysqlVoiceCloneProfile = mysqlTable("multiTenantVoiceCloneProfile", {
  id: varchar("id", { length: 36 }).primaryKey(), ownerId: varchar("ownerId", { length: 64 }).notNull(), workspaceHash: varchar("workspaceHash", { length: 64 }).notNull(),
  name: varchar("name", { length: 128 }).notNull(), provider: mysqlEnum("provider", ["volcengine"]).notNull(), speakerId: varchar("speakerId", { length: 256 }).notNull(),
  modelRouteId: varchar("modelRouteId", { length: 128 }).notNull(),
  authorizationSource: varchar("authorizationSource", { length: 2048 }).notNull(), sampleReference: varchar("sampleReference", { length: 2048 }).notNull(),
  authorizedAt: bigint("authorizedAt", { mode: "number" }).notNull(), readyAt: bigint("readyAt", { mode: "number" }), revokedAt: bigint("revokedAt", { mode: "number" }),
  revision: int("revision").notNull(),
}, table => [mysqlIndex("multiTenantVoiceCloneOwnerWorkspace").on(table.ownerId, table.workspaceHash)]);

const enrollmentStates = ["reserved", "submitting", "ready", "failed", "revoked"] as const;
type EnrollmentState = typeof enrollmentStates[number];
type EnrollmentReference = Pick<VoiceCloneProfileWrite, "name" | "speakerId" | "modelRouteId" | "authorizationSource" | "sampleReference" | "authorizedAt"> & {
  apiKeyHash: string;
  custom?: {
    kind: "design" | "clone";
    targetModel: string;
    endpoint: string;
    prefix: string;
    payloadHash: string;
    vendorRevision?: string;
  };
};

export const sqliteVoiceCloneEnrollment = sqliteTable("multiTenantVoiceCloneEnrollment", {
  id: text("id").primaryKey(),
  ownerId: text("ownerId").notNull(),
  workspaceHash: text("workspaceHash").notNull(),
  sourceSha256: text("sourceSha256").notNull(),
  slotKey: text("slotKey").notNull().unique(),
  reference: text("reference", { mode: "json" }).$type<EnrollmentReference>().notNull(),
  state: text("state", { enum: enrollmentStates }).notNull(),
  submittedAt: integer("submittedAt"),
  remainingBefore: integer("remainingBefore"),
  vendorCreatedAt: integer("vendorCreatedAt"),
  revision: integer("revision").notNull(),
}, table => [sqliteUniqueIndex("multiTenantVoiceCloneEnrollmentSource").on(table.ownerId, table.workspaceHash, table.sourceSha256)]);

export const mysqlVoiceCloneEnrollment = mysqlTable("multiTenantVoiceCloneEnrollment", {
  id: varchar("id", { length: 36 }).primaryKey(),
  ownerId: varchar("ownerId", { length: 64 }).notNull(),
  workspaceHash: varchar("workspaceHash", { length: 64 }).notNull(),
  sourceSha256: varchar("sourceSha256", { length: 64 }).notNull(),
  slotKey: varchar("slotKey", { length: 64 }).notNull().unique(),
  reference: json("reference").$type<EnrollmentReference>().notNull(),
  state: mysqlEnum("state", enrollmentStates).notNull(),
  submittedAt: bigint("submittedAt", { mode: "number" }),
  remainingBefore: int("remainingBefore"),
  vendorCreatedAt: bigint("vendorCreatedAt", { mode: "number" }),
  revision: int("revision").notNull(),
}, table => [mysqlUniqueIndex("multiTenantVoiceCloneEnrollmentSource").on(table.ownerId, table.workspaceHash, table.sourceSha256)]);

export type VoiceCloneEnrollment = typeof sqliteVoiceCloneEnrollment.$inferSelect;
export type VoiceCloneEnrollmentScope = Pick<VoiceCloneEnrollment, "ownerId" | "workspaceHash" | "sourceSha256">;
export type VoiceCloneEnrollmentTransition =
  | { from: "reserved"; to: "submitting"; submittedAt: number; remainingBefore: number }
  | { from: "submitting"; to: "submitting"; speakerId: string }
  | { from: "submitting"; to: "ready"; at: number; vendorCreatedAt: number; vendorRevision?: string }
  | { from: "submitting"; to: "failed" }
  | { from: Exclude<EnrollmentState, "revoked">; to: "revoked"; at: number };

export function normalizeVoiceCloneSpeaker(speakerId: string) {
  return speakerId.trim().toLowerCase();
}

export function enrollmentProfile(record: VoiceCloneEnrollment, readyAt: number): VoiceCloneProfileRecord {
  const { name, speakerId, modelRouteId, authorizationSource, sampleReference, authorizedAt } = record.reference;
  return { id: record.id, ownerId: record.ownerId, workspaceHash: record.workspaceHash,
    name, speakerId, modelRouteId, authorizationSource, sampleReference, authorizedAt,
    provider: "volcengine", readyAt, revokedAt: null, revision: 1 };
}

export type AdminRecord = typeof sqliteAdmin.$inferSelect;
export type AdminUpdate = Partial<Omit<AdminRecord, "id" | "userName" | "passwordHash">>;
export type UserRecord = typeof sqliteUser.$inferSelect;
export type UserUpdate = Pick<UserRecord, "failedAttempts" | "lockedUntil">;
export type WebSessionRecord = typeof sqliteWebSession.$inferSelect;
export type ManagedUser = Pick<UserRecord, "id" | "userName" | "disabled" | "createdAt" | "lastLoginAt">;
export type ListUserOptions = { search: string; page: number; pageSize: number; status: "all" | "enabled" | "disabled" };
export type SourceMappingRecord = { mappings: unknown; revision: number };
export type ModelRoutingRecord = { configuration: unknown; revision: number };
export type OrganizationRecord = { id: string; payload: unknown; revision: number };
export const sqliteOrganization = sqliteTable("multiTenantOrganization", {
  id: text("id").primaryKey(), payload: text("payload", { mode: "json" }).$type<Record<string, unknown>>().notNull(), revision: integer("revision").notNull(),
});
export const mysqlOrganization = mysqlTable("multiTenantOrganization", {
  id: varchar("id", { length: 36 }).primaryKey(), payload: json("payload").$type<Record<string, unknown>>().notNull(), revision: int("revision").notNull(),
});
export const sqliteSkillLibrary = sqliteTable("multiTenantSkillLibrary", {
  id: text("id").primaryKey(),
  libraryKey: text("libraryKey").notNull(),
  revision: integer("revision").notNull(),
  payload: text("payload", { mode: "json" }).$type<Record<string, unknown>>().notNull(),
}, table => [sqliteIndex("skillLibraryScope").on(table.libraryKey)]);
export const mysqlSkillLibrary = mysqlTable("multiTenantSkillLibrary", {
  id: varchar("id", { length: 64 }).primaryKey(),
  libraryKey: varchar("libraryKey", { length: 128 }).notNull(),
  revision: int("revision").notNull(),
  payload: json("payload").$type<Record<string, unknown>>().notNull(),
}, table => [mysqlIndex("skillLibraryScope").on(table.libraryKey)]);
export type SkillLibraryRecord = typeof sqliteSkillLibrary.$inferSelect;
export type WalletRecord = typeof sqliteWallet.$inferSelect;
export type BillingRecord = typeof sqliteBillingLedger.$inferSelect;
export type MaterialRecord = typeof sqliteMaterial.$inferSelect;
export type MashupRunRecord = typeof sqliteMashupRun.$inferSelect;
export type VoiceCloneProfileRecord = typeof sqliteVoiceCloneProfile.$inferSelect;
export type VoiceCloneProfileWrite = Omit<VoiceCloneProfileRecord, "revision">;
export type AdminDatabase = {
  close(): Promise<void>;
  initialize(): Promise<void>;
  initializeSettings(): Promise<void>;
  getRegistrationEnabled(): Promise<boolean>;
  setRegistrationEnabled(enabled: boolean): Promise<void>;
  getSourceMapping(): Promise<SourceMappingRecord | undefined>;
  initializeSourceMapping(): Promise<void>;
  writeSourceMapping(mappings: Record<string, unknown>, expectedRevision: number): Promise<boolean>;
  getModelRouting(): Promise<ModelRoutingRecord | undefined>;
  initializeModelRouting(): Promise<void>;
  writeModelRouting(configuration: Record<string, unknown>, expectedRevision: number): Promise<boolean>;
  initializeOrganizations(): Promise<void>;
  getOrganization(id: string): Promise<OrganizationRecord | undefined>;
  listOrganizations(userId: string): Promise<OrganizationRecord[]>;
  writeOrganization(id: string, payload: Record<string, unknown>, expectedRevision: number): Promise<boolean>;
  initializeSkillLibrary(): Promise<void>;
  listLibrarySkills(keys: string[]): Promise<SkillLibraryRecord[]>;
  getLibrarySkill(id: string, keys: string[]): Promise<SkillLibraryRecord | undefined>;
  writeLibrarySkill(input: SkillLibraryRecord): Promise<boolean>;
  initializeUserProviderGuard(): Promise<void>;
  getUserProviderGuard(): Promise<string | undefined>;
  insertUserProviderGuard(cipher: string): Promise<boolean>;
  hasUserProviderKeys(): Promise<boolean>;
  getUserProviderKey(userId: string, providerId: string): Promise<{ cipher: string; revision: number } | undefined>;
  initializeUserProviderKeys(): Promise<void>;
  writeUserProviderKey(userId: string, providerId: string, cipher: string, expectedRevision: number): Promise<boolean>;
  initializeBackgroundJobs(): Promise<void>;
  createBackgroundJob(input: import("./backgroundJobs").BackgroundJobCreate): Promise<boolean>;
  getBackgroundJob(input: import("./backgroundJobs").BackgroundJobKey): Promise<import("./backgroundJobs").BackgroundJobRecord | undefined>;
  acquireBackgroundJobLease(input: import("./backgroundJobs").BackgroundJobLease): Promise<boolean>;
  renewBackgroundJobLease(input: import("./backgroundJobs").BackgroundJobRenew): Promise<boolean>;
  updateBackgroundJob(input: import("./backgroundJobs").BackgroundJobUpdate): Promise<boolean>;
  releaseBackgroundJobLease(input: import("./backgroundJobs").BackgroundJobRelease): Promise<boolean>;
  initializeVoiceCloneProfiles(): Promise<void>;
  initializeVoiceCloneEnrollments(): Promise<void>;
  getVoiceCloneEnrollment(scope: VoiceCloneEnrollmentScope): Promise<VoiceCloneEnrollment | undefined>;
  getVoiceCloneEnrollmentById(id: string): Promise<VoiceCloneEnrollment | undefined>;
  listReadyVoiceCloneEnrollments(ownerId: string, workspaceHash: string): Promise<VoiceCloneEnrollment[]>;
  hasVoiceCloneEnrollmentForSpeaker(speakerId: string, excludingProfileId?: string): Promise<boolean>;
  hasVoiceCloneProfileSpeaker(speakerId: string): Promise<boolean>;
  createVoiceCloneEnrollment(record: Pick<VoiceCloneEnrollment, "id" | "ownerId" | "workspaceHash" | "sourceSha256" | "slotKey" | "reference">): Promise<boolean>;
  transitionVoiceCloneEnrollment(record: VoiceCloneEnrollment, transition: VoiceCloneEnrollmentTransition): Promise<boolean>;
  getVoiceCloneProfile(id: string): Promise<VoiceCloneProfileRecord | undefined>;
  listVoiceCloneProfiles(ownerId: string, workspaceHash: string): Promise<VoiceCloneProfileRecord[]>;
  writeVoiceCloneProfile(profile: VoiceCloneProfileWrite, expectedRevision: number): Promise<boolean>;
  initializeBilling(): Promise<void>;
  initializeMashupMaterials(): Promise<void>;
  writeMaterial(record: MaterialRecord): Promise<boolean>;
  createMashupRun(record: MashupRunRecord): Promise<"created" | "duplicate" | "invalidMaterialScope">;
  getMashupRun(ownerId: string, id: string): Promise<MashupRunRecord | undefined>;
  listMashupCandidates(ownerId: string, runId: string, query: string, limit: number): Promise<MaterialRecord[]>;
  listProductClips(scope: { ownerId: string; workspaceScope: string; productId: string }, limit: number): Promise<MaterialRecord[]>;
  getWallets(userId: string): Promise<WalletRecord[]>;
  getBillingRecord(requestId: string): Promise<BillingRecord | undefined>;
  listBillingRecords(userId: string, limit: number): Promise<BillingRecord[]>;
  creditWallet(record: Pick<BillingRecord, "requestId" | "userId" | "currency" | "amountMicros" | "requestHash" | "details" | "createdAt">): Promise<"created" | "duplicate">;
  reserveWallet(record: Pick<BillingRecord, "requestId" | "userId" | "currency" | "reservedMicros" | "requestHash" | "details" | "createdAt">): Promise<"created" | "duplicate" | "insufficient">;
  settleWallet(requestId: string, userId: string, amountMicros: number, usage: Record<string, unknown>, at: number): Promise<boolean>;
  releaseWallet(requestId: string, userId: string, at: number, usage?: Record<string, unknown>): Promise<boolean>;
  getAdmin(): Promise<AdminRecord | undefined>;
  createAdmin(userName: string, passwordHash: string): Promise<void>;
  updateAdmin(values: AdminUpdate): Promise<void>;
  getUser(userNameKey: string): Promise<UserRecord | undefined>;
  getUserById(id: string): Promise<UserRecord | undefined>;
  createUser(user: Pick<UserRecord, "id" | "userName" | "userNameKey" | "passwordHash" | "createdAt">): Promise<void>;
  updateUser(id: string, values: UserUpdate, expectedAuthVersion?: number): Promise<void>;
  completeUserLogin(id: string, expectedAuthVersion: number, at: number): Promise<boolean>;
  listUsers(options: ListUserOptions): Promise<{ items: ManagedUser[]; total: number }>;
  setUserDisabled(id: string, disabled: boolean): Promise<boolean>;
  resetUserPassword(id: string, passwordHash: string): Promise<boolean>;
  createWebSession(session: WebSessionRecord): Promise<void>;
  getWebSession(tokenHash: string): Promise<WebSessionRecord | undefined>;
  expireWebSession(tokenHash: string): Promise<void>;
  writeUserSettings(userId: string, settings: Record<string, unknown>, expectedRevision: number): Promise<boolean>;
};
