import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { and, asc, count, desc, eq, getTableColumns, inArray, like, ne, or, sql } from "drizzle-orm";
import { sqliteAdmin, sqliteBackgroundJob, sqliteBillingLedger, sqliteMashupRun, sqliteMaterial, sqliteModelRouting, sqliteOrganization, sqliteSettings, sqliteSkillLibrary, sqliteSourceMapping, sqliteUser, sqliteUserProviderGuard, sqliteUserProviderKey, sqliteVoiceCloneEnrollment, sqliteVoiceCloneProfile, enrollmentProfile, normalizeVoiceCloneSpeaker, sqliteWallet, sqliteWebSession } from "./schema";
import type { AdminDatabase, VoiceCloneEnrollment } from "./schema";
import { backgroundJobKeySchema, backgroundJobCreateSchema, backgroundJobLeaseSchema, backgroundJobRenewSchema, backgroundJobUpdateSchema, backgroundJobReleaseSchema } from "./backgroundJobs";
import { maxWalletMicros, validateWalletAmount, walletBalanceOverflow, walletSettlementExceeded, walletStateConflict } from "./billing";

export function connectSqlite(file: string): AdminDatabase {
  const client = new Database(file, { create: false, strict: true });
  const db = drizzle(client);
  let accountColumn: boolean | undefined;
  let initialized = false;
  function columns() { return db.all<{ name: string }>(sql`PRAGMA table_info("multiTenantAdmin")`); }
  const insufficientWallet = Symbol("insufficientWallet");
  function readWallet(userId: string, currency: "CNY" | "USD") {
    const wallet = db.select().from(sqliteWallet).where(and(eq(sqliteWallet.userId, userId), eq(sqliteWallet.currency, currency))).get();
    if (!wallet || !Number.isSafeInteger(wallet.balanceMicros) || !Number.isSafeInteger(wallet.reservedMicros)
      || wallet.reservedMicros < 0 || wallet.balanceMicros < wallet.reservedMicros || wallet.balanceMicros > maxWalletMicros) walletStateConflict();
    return wallet;
  }
  const backgroundNow = sql`CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)`;
  function backgroundIdentity(input: { jobId: string; ownerId: string; workspaceHash: string }) {
    return and(eq(sqliteBackgroundJob.jobId, input.jobId), eq(sqliteBackgroundJob.ownerId, input.ownerId), eq(sqliteBackgroundJob.workspaceHash, input.workspaceHash));
  }
  function backgroundLease(input: { jobId: string; ownerId: string; workspaceHash: string; leaseOwner: string; generation: number }) {
    return and(backgroundIdentity(input), eq(sqliteBackgroundJob.leaseOwner, input.leaseOwner), eq(sqliteBackgroundJob.leaseGeneration, input.generation), sql`${sqliteBackgroundJob.leaseUntil} > ${backgroundNow}`);
  }
  async function initializeVoiceCloneEnrollments() {
    db.run(sql`CREATE TABLE IF NOT EXISTS "multiTenantVoiceCloneEnrollment" (
      "id" TEXT PRIMARY KEY NOT NULL, "ownerId" TEXT NOT NULL, "workspaceHash" TEXT NOT NULL,
      "sourceSha256" TEXT NOT NULL, "slotKey" TEXT NOT NULL UNIQUE, "reference" TEXT NOT NULL,
      "state" TEXT NOT NULL, "revision" INTEGER NOT NULL,
      "submittedAt" INTEGER, "remainingBefore" INTEGER, "vendorCreatedAt" INTEGER
    )`);
    db.run(sql`CREATE UNIQUE INDEX IF NOT EXISTS "multiTenantVoiceCloneEnrollmentSource"
      ON "multiTenantVoiceCloneEnrollment" ("ownerId", "workspaceHash", "sourceSha256")`);
  }
  function enrolledSpeaker(speakerId: string) {
    return sql`LOWER(TRIM(json_extract(${sqliteVoiceCloneEnrollment.reference}, '$.speakerId'))) = ${normalizeVoiceCloneSpeaker(speakerId)}`;
  }
  function profileSpeaker(speakerId: string) {
    return sql`LOWER(TRIM(${sqliteVoiceCloneProfile.speakerId})) = ${normalizeVoiceCloneSpeaker(speakerId)}`;
  }
  function missingVoiceTable(error: unknown, table: string) {
    const failure = error as { message?: string; cause?: { message?: string } };
    return (failure.cause?.message ?? failure.message)?.includes("no such table: " + table);
  }
  return {
    async initializeMashupMaterials() {
      db.run(sql`CREATE TABLE IF NOT EXISTS "multiTenantMaterial" (
        "id" TEXT PRIMARY KEY NOT NULL, "ownerId" TEXT NOT NULL, "recognized" INTEGER NOT NULL,
        "searchText" TEXT NOT NULL, "score" INTEGER NOT NULL, "payload" TEXT NOT NULL
      )`);
      db.run(sql`CREATE INDEX IF NOT EXISTS "multiTenantMaterialOwnerRecognizedScore" ON "multiTenantMaterial" ("ownerId", "recognized", "score")`);
      db.run(sql`CREATE TABLE IF NOT EXISTS "multiTenantMashupRun" (
        "id" TEXT PRIMARY KEY NOT NULL, "ownerId" TEXT NOT NULL, "selectedMaterialIds" TEXT,
        "payload" TEXT NOT NULL, "createdAt" INTEGER NOT NULL
      )`);
      db.run(sql`CREATE INDEX IF NOT EXISTS "multiTenantMashupRunOwnerCreatedAt" ON "multiTenantMashupRun" ("ownerId", "createdAt")`);
    },
    async writeMaterial(record) {
      return client.transaction(() => {
        const existing = db.select({ ownerId: sqliteMaterial.ownerId }).from(sqliteMaterial).where(eq(sqliteMaterial.id, record.id)).get();
        if (existing && existing.ownerId !== record.ownerId) return false;
        db.insert(sqliteMaterial).values(record).onConflictDoUpdate({ target: sqliteMaterial.id, set: {
          recognized: record.recognized, searchText: record.searchText, score: record.score, payload: record.payload,
        } }).run();
        return true;
      }).immediate();
    },
    async createMashupRun(record) {
      return client.transaction(() => {
        if (record.selectedMaterialIds !== null) {
          const found = record.selectedMaterialIds.length === 0 ? [] : db.select({ id: sqliteMaterial.id }).from(sqliteMaterial)
            .where(and(eq(sqliteMaterial.ownerId, record.ownerId), inArray(sqliteMaterial.id, record.selectedMaterialIds))).all();
          if (found.length !== record.selectedMaterialIds.length) return "invalidMaterialScope" as const;
        }
        const inserted = db.insert(sqliteMashupRun).values(record).onConflictDoNothing({ target: sqliteMashupRun.id })
          .returning({ id: sqliteMashupRun.id }).get();
        return inserted ? "created" as const : "duplicate" as const;
      }).immediate();
    },
    async getMashupRun(ownerId, id) {
      return db.select().from(sqliteMashupRun).where(and(eq(sqliteMashupRun.ownerId, ownerId), eq(sqliteMashupRun.id, id))).get();
    },
    async listMashupCandidates(ownerId, runId, query, limit) {
      const run = db.select().from(sqliteMashupRun).where(and(eq(sqliteMashupRun.ownerId, ownerId), eq(sqliteMashupRun.id, runId))).get();
      if (!run) return [];
      if (run.selectedMaterialIds?.length === 0) return [];
      return db.select().from(sqliteMaterial).where(and(eq(sqliteMaterial.ownerId, ownerId), eq(sqliteMaterial.recognized, true),
        query ? like(sqliteMaterial.searchText, `%${query}%`) : undefined,
        run.selectedMaterialIds === null ? undefined : inArray(sqliteMaterial.id, run.selectedMaterialIds)))
        .orderBy(desc(sqliteMaterial.score), asc(sqliteMaterial.id)).limit(limit).all();
    },
    async listProductClips(scope, limit) {
      return db.select().from(sqliteMaterial).where(and(
        eq(sqliteMaterial.ownerId, scope.ownerId), eq(sqliteMaterial.recognized, true),
        sql`json_extract(${sqliteMaterial.payload}, '$.kind') = 'productVideoClip'`,
        sql`json_extract(${sqliteMaterial.payload}, '$.workspaceScope') = ${scope.workspaceScope}`,
        sql`json_extract(${sqliteMaterial.payload}, '$.productId') = ${scope.productId}`,
      )).orderBy(desc(sqliteMaterial.score), asc(sqliteMaterial.id)).limit(limit).all();
    },
    async initializeVoiceCloneProfiles() {
      db.run(sql`CREATE TABLE IF NOT EXISTS "multiTenantVoiceCloneProfile" (
        "id" TEXT PRIMARY KEY NOT NULL, "ownerId" TEXT NOT NULL, "workspaceHash" TEXT NOT NULL,
        "name" TEXT NOT NULL, "provider" TEXT NOT NULL CHECK ("provider" = 'volcengine'), "speakerId" TEXT NOT NULL,
        "modelRouteId" TEXT NOT NULL,
        "authorizationSource" TEXT NOT NULL, "sampleReference" TEXT NOT NULL, "authorizedAt" INTEGER NOT NULL,
        "readyAt" INTEGER, "revokedAt" INTEGER, "revision" INTEGER NOT NULL
      )`);
      db.run(sql`CREATE INDEX IF NOT EXISTS "multiTenantVoiceCloneOwnerWorkspace"
        ON "multiTenantVoiceCloneProfile" ("ownerId", "workspaceHash")`);
    },
    initializeVoiceCloneEnrollments,
    async getVoiceCloneEnrollment(scope) {
      const scopeFilter = and(eq(sqliteVoiceCloneEnrollment.ownerId, scope.ownerId),
        eq(sqliteVoiceCloneEnrollment.workspaceHash, scope.workspaceHash), eq(sqliteVoiceCloneEnrollment.sourceSha256, scope.sourceSha256));
      return db.select().from(sqliteVoiceCloneEnrollment).where(scopeFilter).get();
    },
    async getVoiceCloneEnrollmentById(id) {
      try { return db.select().from(sqliteVoiceCloneEnrollment).where(eq(sqliteVoiceCloneEnrollment.id, id)).get(); }
      catch (error) { if (!missingVoiceTable(error, "multiTenantVoiceCloneEnrollment")) throw error; }
    },
    async listReadyVoiceCloneEnrollments(ownerId, workspaceHash) {
      try {
        return db.select().from(sqliteVoiceCloneEnrollment).where(and(eq(sqliteVoiceCloneEnrollment.ownerId, ownerId),
          eq(sqliteVoiceCloneEnrollment.workspaceHash, workspaceHash), eq(sqliteVoiceCloneEnrollment.state, "ready"))).all();
      } catch (error) {
        if (!missingVoiceTable(error, "multiTenantVoiceCloneEnrollment")) throw error;
        return [];
      }
    },
    async hasVoiceCloneEnrollmentForSpeaker(speakerId, excludingProfileId) {
      const filter = and(enrolledSpeaker(speakerId), excludingProfileId ? ne(sqliteVoiceCloneEnrollment.id, excludingProfileId) : undefined);
      try { return !!db.select({ id: sqliteVoiceCloneEnrollment.id }).from(sqliteVoiceCloneEnrollment).where(filter).get(); }
      catch (error) {
        if (!missingVoiceTable(error, "multiTenantVoiceCloneEnrollment")) throw error;
        return false;
      }
    },
    async hasVoiceCloneProfileSpeaker(speakerId) {
      try { return !!db.select({ id: sqliteVoiceCloneProfile.id }).from(sqliteVoiceCloneProfile).where(profileSpeaker(speakerId)).get(); }
      catch (error) {
        if (!missingVoiceTable(error, "multiTenantVoiceCloneProfile")) throw error;
        return false;
      }
    },
    async createVoiceCloneEnrollment(record) {
      const speakerId = record.reference.speakerId;
      return db.transaction(tx => {
        const legacy = tx.select({ id: sqliteVoiceCloneProfile.id }).from(sqliteVoiceCloneProfile).where(profileSpeaker(speakerId)).get();
        const enrolled = tx.select({ id: sqliteVoiceCloneEnrollment.id }).from(sqliteVoiceCloneEnrollment).where(enrolledSpeaker(speakerId)).get();
        if (legacy || enrolled) return false;
        return !!tx.insert(sqliteVoiceCloneEnrollment).values({ ...record, state: "reserved", revision: 1 })
          .onConflictDoNothing().returning({ id: sqliteVoiceCloneEnrollment.id }).get();
      }, { behavior: "immediate" });
    },
    async transitionVoiceCloneEnrollment(record, transition) {
      const custom = record.reference.custom;
      let checkpoint: Partial<VoiceCloneEnrollment> = {};
      if (transition.from === "reserved" && transition.to === "submitting") {
        checkpoint = { submittedAt: transition.submittedAt, remainingBefore: transition.remainingBefore };
      } else if (transition.to === "submitting" && transition.from === "submitting" && custom) {
        checkpoint = { reference: { ...record.reference, speakerId: transition.speakerId } };
      } else if (transition.to === "ready") {
        checkpoint = { vendorCreatedAt: transition.vendorCreatedAt };
        if (custom) checkpoint.reference = { ...record.reference, custom: { ...custom, vendorRevision: transition.vendorRevision } };
      }
      return db.transaction(tx => {
        const advanced = tx.update(sqliteVoiceCloneEnrollment).set({ state: transition.to, revision: record.revision + 1, ...checkpoint })
          .where(and(eq(sqliteVoiceCloneEnrollment.id, record.id), eq(sqliteVoiceCloneEnrollment.revision, record.revision),
            eq(sqliteVoiceCloneEnrollment.state, transition.from))).returning({ id: sqliteVoiceCloneEnrollment.id }).get();
        if (!advanced) return false;
        if (transition.to === "ready" && !custom) tx.insert(sqliteVoiceCloneProfile).values(enrollmentProfile(record, transition.at)).run();
        if (transition.to === "revoked" && transition.from === "ready" && !custom) {
          tx.update(sqliteVoiceCloneProfile).set({ revokedAt: transition.at, revision: sql`${sqliteVoiceCloneProfile.revision} + 1` })
            .where(eq(sqliteVoiceCloneProfile.id, record.id)).run();
        }
        return true;
      }, { behavior: "immediate" });
    },
    async getVoiceCloneProfile(id) {
      try { return db.select().from(sqliteVoiceCloneProfile).where(eq(sqliteVoiceCloneProfile.id, id)).get(); }
      catch (error) { if (!missingVoiceTable(error, "multiTenantVoiceCloneProfile")) throw error; }
    },
    async listVoiceCloneProfiles(ownerId, workspaceHash) {
      try {
        return db.select().from(sqliteVoiceCloneProfile).where(and(
          eq(sqliteVoiceCloneProfile.ownerId, ownerId), eq(sqliteVoiceCloneProfile.workspaceHash, workspaceHash),
        )).orderBy(asc(sqliteVoiceCloneProfile.name), asc(sqliteVoiceCloneProfile.id)).all();
      } catch (error) {
        if (!missingVoiceTable(error, "multiTenantVoiceCloneProfile")) throw error;
        return [];
      }
    },
    async writeVoiceCloneProfile(profile, expectedRevision) {
      await initializeVoiceCloneEnrollments();
      return db.transaction(tx => {
        const enrolled = tx.select({ id: sqliteVoiceCloneEnrollment.id }).from(sqliteVoiceCloneEnrollment)
          .where(or(eq(sqliteVoiceCloneEnrollment.id, profile.id), enrolledSpeaker(profile.speakerId))).get();
        if (enrolled) return false;
        if (expectedRevision === 0) {
          return tx.insert(sqliteVoiceCloneProfile).values({ ...profile, revision: 1 }).onConflictDoNothing({ target: sqliteVoiceCloneProfile.id })
            .returning({ id: sqliteVoiceCloneProfile.id }).get() !== undefined;
        }
        return tx.update(sqliteVoiceCloneProfile).set({ ...profile, revision: expectedRevision + 1 })
          .where(and(eq(sqliteVoiceCloneProfile.id, profile.id), eq(sqliteVoiceCloneProfile.revision, expectedRevision)))
          .returning({ id: sqliteVoiceCloneProfile.id }).get() !== undefined;
      }, { behavior: "immediate" });
    },
    async initializeBackgroundJobs() {
      db.run(sql`CREATE TABLE IF NOT EXISTS "multiTenantBackgroundJob" (
        "jobId" TEXT PRIMARY KEY NOT NULL, "ownerId" TEXT NOT NULL, "workspaceHash" TEXT NOT NULL, "payload" TEXT NOT NULL,
        "revision" INTEGER NOT NULL, "leaseOwner" TEXT, "leaseUntil" INTEGER NOT NULL, "leaseGeneration" INTEGER NOT NULL
      )`);
    },
    async createBackgroundJob(input) {
      const value = backgroundJobCreateSchema.parse(input);
      return db.insert(sqliteBackgroundJob).values({ ...value, revision: 1, leaseOwner: null, leaseUntil: 0, leaseGeneration: 0 })
        .onConflictDoNothing({ target: sqliteBackgroundJob.jobId }).returning({ jobId: sqliteBackgroundJob.jobId }).get() !== undefined;
    },
    async getBackgroundJob(input) {
      const value = backgroundJobKeySchema.parse(input);
      return db.select().from(sqliteBackgroundJob).where(backgroundIdentity(value)).get();
    },
    async acquireBackgroundJobLease(input) {
      const value = backgroundJobLeaseSchema.parse(input);
      try {
        return db.update(sqliteBackgroundJob).set({ leaseOwner: value.leaseOwner, leaseUntil: sql`${backgroundNow} + ${value.ttlMs}`, leaseGeneration: sql`${sqliteBackgroundJob.leaseGeneration} + 1` })
          .where(and(backgroundIdentity(value), sql`${sqliteBackgroundJob.leaseUntil} <= ${backgroundNow}`, sql`${sqliteBackgroundJob.leaseGeneration} < 2147483646`))
          .returning({ jobId: sqliteBackgroundJob.jobId }).get() !== undefined;
      } catch (error) {
        // SQLite did not execute the atomic statement when another writer holds its lock.
        // Treat this as contention, never as an acquired lease.
        const failure = error as { code?: string; cause?: { code?: string } };
        if ([failure.code, failure.cause?.code].some((code) => code === "SQLITE_BUSY" || code === "SQLITE_LOCKED")) return false;
        throw error;
      }
    },
    async renewBackgroundJobLease(input) {
      const value = backgroundJobRenewSchema.parse(input);
      return db.update(sqliteBackgroundJob).set({ leaseUntil: sql`${backgroundNow} + ${value.ttlMs}` }).where(backgroundLease(value))
        .returning({ jobId: sqliteBackgroundJob.jobId }).get() !== undefined;
    },
    async updateBackgroundJob(input) {
      const value = backgroundJobUpdateSchema.parse(input);
      return db.update(sqliteBackgroundJob).set({ payload: value.payload, revision: sql`${sqliteBackgroundJob.revision} + 1` })
        .where(and(backgroundLease(value), eq(sqliteBackgroundJob.revision, value.expectedRevision)))
        .returning({ jobId: sqliteBackgroundJob.jobId }).get() !== undefined;
    },
    async releaseBackgroundJobLease(input) {
      const value = backgroundJobReleaseSchema.parse(input);
      return db.update(sqliteBackgroundJob).set({ leaseOwner: null, leaseUntil: 0 }).where(backgroundLease(value))
        .returning({ jobId: sqliteBackgroundJob.jobId }).get() !== undefined;
    },
    async close() { client.close(); },
    async initializeSettings() {
      // 平台策略只在显式初始化或保存时创建；读取旧库不补表，也不覆盖已有关闭状态。
      db.run(sql`CREATE TABLE IF NOT EXISTS "multiTenantSettings" (
        "id" INTEGER PRIMARY KEY,
        "registrationEnabled" INTEGER NOT NULL DEFAULT 1
      )`);
      db.insert(sqliteSettings).values({ id: 1, registrationEnabled: true }).onConflictDoNothing().run();
    },
    async getRegistrationEnabled() {
      try { return db.select({ enabled: sqliteSettings.registrationEnabled }).from(sqliteSettings).where(eq(sqliteSettings.id, 1)).get()?.enabled ?? true; }
      catch (error) {
        const failure = error as { message?: string; cause?: { message?: string } };
        if ((failure.cause?.message ?? failure.message)?.includes("no such table: multiTenantSettings")) return true;
        throw error;
      }
    },
    async setRegistrationEnabled(enabled) {
      db.insert(sqliteSettings).values({ id: 1, registrationEnabled: enabled })
        .onConflictDoUpdate({ target: sqliteSettings.id, set: { registrationEnabled: enabled } }).run();
    },
    async initializeOrganizations() {
      db.run(sql`CREATE TABLE IF NOT EXISTS "multiTenantOrganization" (
        "id" TEXT PRIMARY KEY NOT NULL, "payload" TEXT NOT NULL, "revision" INTEGER NOT NULL
      )`);
    },
    async getOrganization(id) {
      return db.select().from(sqliteOrganization).where(eq(sqliteOrganization.id, id)).get();
    },
    async listOrganizations(userId) {
      return db.select().from(sqliteOrganization).where(sql`json_extract(${sqliteOrganization.payload}, '$.ownerId') = ${userId}
        OR EXISTS (SELECT 1 FROM json_each(${sqliteOrganization.payload}, '$.members')
          WHERE json_extract(value, '$.userId') = ${userId} AND json_extract(value, '$.revokedAt') IS NULL)`);
    },
    async writeOrganization(id, payload, expectedRevision) {
      if (expectedRevision === 0) {
        return db.insert(sqliteOrganization).values({ id, payload, revision: 1 })
          .onConflictDoNothing({ target: sqliteOrganization.id }).returning({ id: sqliteOrganization.id }).get() !== undefined;
      }
      return db.update(sqliteOrganization).set({ payload, revision: expectedRevision + 1 })
        .where(and(eq(sqliteOrganization.id, id), eq(sqliteOrganization.revision, expectedRevision)))
        .returning({ id: sqliteOrganization.id }).get() !== undefined;
    },
    async initializeSkillLibrary() {
      db.run(sql`CREATE TABLE IF NOT EXISTS "multiTenantSkillLibrary" (
        "id" TEXT PRIMARY KEY NOT NULL, "libraryKey" TEXT NOT NULL, "revision" INTEGER NOT NULL, "payload" TEXT NOT NULL
      )`);
      db.run(sql`CREATE INDEX IF NOT EXISTS "skillLibraryScope" ON "multiTenantSkillLibrary" ("libraryKey")`);
    },
    async listLibrarySkills(keys) {
      return db.select().from(sqliteSkillLibrary).where(inArray(sqliteSkillLibrary.libraryKey, keys));
    },
    async getLibrarySkill(id, keys) {
      return db.select().from(sqliteSkillLibrary).where(and(eq(sqliteSkillLibrary.id, id), inArray(sqliteSkillLibrary.libraryKey, keys))).get();
    },
    async writeLibrarySkill({ id, libraryKey, revision, payload }) {
      if (revision === 0) {
        return db.insert(sqliteSkillLibrary).values({ id, libraryKey, revision: 1, payload })
          .onConflictDoNothing({ target: sqliteSkillLibrary.id }).returning({ id: sqliteSkillLibrary.id }).get() !== undefined;
      }
      return db.update(sqliteSkillLibrary).set({ payload, revision: revision + 1 })
        .where(and(eq(sqliteSkillLibrary.id, id), eq(sqliteSkillLibrary.libraryKey, libraryKey), eq(sqliteSkillLibrary.revision, revision)))
        .returning({ id: sqliteSkillLibrary.id }).get() !== undefined;
    },
    async getSourceMapping() {
      try {
        return db.select({ mappings: sqliteSourceMapping.mappings, revision: sqliteSourceMapping.revision })
          .from(sqliteSourceMapping).where(eq(sqliteSourceMapping.id, 1)).get();
      } catch (error) {
        const failure = error as { message?: string; cause?: { message?: string } };
        if ((failure.cause?.message ?? failure.message) === "no such table: multiTenantSourceMapping") return;
        throw error;
      }
    },
    async initializeSourceMapping() {
      db.run(sql`CREATE TABLE IF NOT EXISTS "multiTenantSourceMapping" (
        "id" INTEGER PRIMARY KEY,
        "mappings" TEXT NOT NULL,
        "revision" INTEGER NOT NULL
      )`);
    },
    async writeSourceMapping(mappings, expectedRevision) {
      if (expectedRevision === 0) {
        return db.insert(sqliteSourceMapping).values({ id: 1, mappings, revision: 1 })
          .onConflictDoNothing({ target: sqliteSourceMapping.id }).returning({ id: sqliteSourceMapping.id }).get() !== undefined;
      }
      return db.update(sqliteSourceMapping).set({ mappings, revision: expectedRevision + 1 })
        .where(and(eq(sqliteSourceMapping.id, 1), eq(sqliteSourceMapping.revision, expectedRevision)))
        .returning({ id: sqliteSourceMapping.id }).get() !== undefined;
    },
    async getModelRouting() {
      try {
        return db.select({ configuration: sqliteModelRouting.configuration, revision: sqliteModelRouting.revision })
          .from(sqliteModelRouting).where(eq(sqliteModelRouting.id, 1)).get();
      } catch (error) {
        const failure = error as { message?: string; cause?: { message?: string } };
        if ((failure.cause?.message ?? failure.message) === "no such table: multiTenantModelRouting") return;
        throw error;
      }
    },
    async initializeModelRouting() {
      db.run(sql`CREATE TABLE IF NOT EXISTS "multiTenantModelRouting" (
        "id" INTEGER PRIMARY KEY,
        "configuration" TEXT NOT NULL,
        "revision" INTEGER NOT NULL
      )`);
    },
    async writeModelRouting(configuration, expectedRevision) {
      if (expectedRevision === 0) {
        return db.insert(sqliteModelRouting).values({ id: 1, configuration, revision: 1 })
          .onConflictDoNothing({ target: sqliteModelRouting.id }).returning({ id: sqliteModelRouting.id }).get() !== undefined;
      }
      return db.update(sqliteModelRouting).set({ configuration, revision: expectedRevision + 1 })
        .where(and(eq(sqliteModelRouting.id, 1), eq(sqliteModelRouting.revision, expectedRevision)))
        .returning({ id: sqliteModelRouting.id }).get() !== undefined;
    },
    async initializeUserProviderGuard() {
      db.run(sql`CREATE TABLE IF NOT EXISTS "multiTenantUserProviderGuard" ("id" INTEGER PRIMARY KEY, "cipher" TEXT NOT NULL)`);
    },
    async getUserProviderGuard() {
      return db.select({ cipher: sqliteUserProviderGuard.cipher }).from(sqliteUserProviderGuard).where(eq(sqliteUserProviderGuard.id, 1)).get()?.cipher;
    },
    async insertUserProviderGuard(cipher) {
      return db.insert(sqliteUserProviderGuard).values({ id: 1, cipher }).onConflictDoNothing({ target: sqliteUserProviderGuard.id })
        .returning({ id: sqliteUserProviderGuard.id }).get() !== undefined;
    },
    async hasUserProviderKeys() {
      return db.select({ userId: sqliteUserProviderKey.userId }).from(sqliteUserProviderKey).limit(1).get() !== undefined;
    },
    async getUserProviderKey(userId, providerId) {
      return db.select({ cipher: sqliteUserProviderKey.cipher, revision: sqliteUserProviderKey.revision }).from(sqliteUserProviderKey)
        .where(and(eq(sqliteUserProviderKey.userId, userId), eq(sqliteUserProviderKey.providerId, providerId))).get();
    },
    async initializeUserProviderKeys() {
      db.run(sql`CREATE TABLE IF NOT EXISTS "multiTenantUserProviderKey" (
        "userId" TEXT NOT NULL, "providerId" TEXT NOT NULL, "cipher" TEXT NOT NULL, "revision" INTEGER NOT NULL,
        PRIMARY KEY ("userId", "providerId")
      )`);
    },
    async writeUserProviderKey(userId, providerId, cipher, expectedRevision) {
      if (expectedRevision === 0) return db.insert(sqliteUserProviderKey).values({ userId, providerId, cipher, revision: 1 })
        .onConflictDoNothing({ target: [sqliteUserProviderKey.userId, sqliteUserProviderKey.providerId] })
        .returning({ userId: sqliteUserProviderKey.userId }).get() !== undefined;
      return db.update(sqliteUserProviderKey).set({ cipher, revision: expectedRevision + 1 })
        .where(and(eq(sqliteUserProviderKey.userId, userId), eq(sqliteUserProviderKey.providerId, providerId), eq(sqliteUserProviderKey.revision, expectedRevision)))
        .returning({ userId: sqliteUserProviderKey.userId }).get() !== undefined;
    },
    async initializeBilling() {
      db.run(sql`CREATE TABLE IF NOT EXISTS "multiTenantWallet" (
        "userId" TEXT NOT NULL,
        "currency" TEXT NOT NULL CHECK ("currency" IN ('CNY', 'USD')),
        "balanceMicros" INTEGER NOT NULL DEFAULT 0 CHECK ("balanceMicros" BETWEEN 0 AND 9007199254740991),
        "reservedMicros" INTEGER NOT NULL DEFAULT 0 CHECK ("reservedMicros" >= 0 AND "reservedMicros" <= "balanceMicros"),
        PRIMARY KEY ("userId", "currency")
      )`);
      db.run(sql`CREATE TABLE IF NOT EXISTS "multiTenantBillingLedger" (
        "requestId" TEXT PRIMARY KEY NOT NULL,
        "userId" TEXT NOT NULL,
        "currency" TEXT NOT NULL CHECK ("currency" IN ('CNY', 'USD')),
        "kind" TEXT NOT NULL CHECK ("kind" IN ('credit', 'model')),
        "status" TEXT NOT NULL CHECK ("status" IN ('reserved', 'settled', 'released')),
        "requestHash" TEXT NOT NULL,
        "reservedMicros" INTEGER NOT NULL DEFAULT 0 CHECK ("reservedMicros" BETWEEN 0 AND 9007199254740991),
        "amountMicros" INTEGER NOT NULL DEFAULT 0 CHECK ("amountMicros" BETWEEN 0 AND 9007199254740991),
        "details" TEXT NOT NULL,
        "usage" TEXT,
        "createdAt" INTEGER NOT NULL,
        "updatedAt" INTEGER NOT NULL
      )`);
      db.run(sql`CREATE INDEX IF NOT EXISTS "multiTenantBillingLedgerUserCreatedAt"
        ON "multiTenantBillingLedger" ("userId", "createdAt")`);
    },
    async getWallets(userId) {
      try { return db.select().from(sqliteWallet).where(eq(sqliteWallet.userId, userId)).all(); }
      catch (error) {
        const failure = error as { message?: string; cause?: { message?: string } };
        if ((failure.cause?.message ?? failure.message) === "no such table: multiTenantWallet") return [];
        throw error;
      }
    },
    async getBillingRecord(requestId) {
      try { return db.select().from(sqliteBillingLedger).where(eq(sqliteBillingLedger.requestId, requestId)).get(); }
      catch (error) {
        const failure = error as { message?: string; cause?: { message?: string } };
        if ((failure.cause?.message ?? failure.message) === "no such table: multiTenantBillingLedger") return;
        throw error;
      }
    },
    async listBillingRecords(userId, limit) {
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw Object.assign(new Error("账单数量必须为 1 到 100"), { status: 400 });
      try {
        return db.select().from(sqliteBillingLedger).where(eq(sqliteBillingLedger.userId, userId))
          .orderBy(desc(sqliteBillingLedger.createdAt), desc(sqliteBillingLedger.requestId)).limit(limit).all();
      } catch (error) {
        const failure = error as { message?: string; cause?: { message?: string } };
        if ((failure.cause?.message ?? failure.message) === "no such table: multiTenantBillingLedger") return [];
        throw error;
      }
    },
    async creditWallet(record) {
      validateWalletAmount(record.amountMicros);
      return client.transaction(() => {
        const inserted = db.insert(sqliteBillingLedger).values({ ...record, kind: "credit", status: "settled", reservedMicros: 0,
          usage: null, updatedAt: record.createdAt }).onConflictDoNothing({ target: sqliteBillingLedger.requestId })
          .returning({ requestId: sqliteBillingLedger.requestId }).get();
        if (!inserted) return "duplicate" as const;
        db.insert(sqliteWallet).values({ userId: record.userId, currency: record.currency, balanceMicros: 0, reservedMicros: 0 }).onConflictDoNothing().run();
        const wallet = readWallet(record.userId, record.currency);
        if (wallet.balanceMicros > maxWalletMicros - record.amountMicros) walletBalanceOverflow();
        const changed = db.update(sqliteWallet).set({ balanceMicros: sql`${sqliteWallet.balanceMicros} + ${record.amountMicros}` })
          .where(and(eq(sqliteWallet.userId, record.userId), eq(sqliteWallet.currency, record.currency),
            sql`${sqliteWallet.balanceMicros} <= ${maxWalletMicros - record.amountMicros}`))
          .returning({ userId: sqliteWallet.userId }).get();
        if (!changed) walletStateConflict();
        return "created" as const;
      }).immediate();
    },
    async reserveWallet(record) {
      validateWalletAmount(record.reservedMicros);
      try {
        return client.transaction(() => {
          const inserted = db.insert(sqliteBillingLedger).values({ ...record, kind: "model", status: "reserved", amountMicros: 0,
            usage: null, updatedAt: record.createdAt }).onConflictDoNothing({ target: sqliteBillingLedger.requestId })
            .returning({ requestId: sqliteBillingLedger.requestId }).get();
          if (!inserted) return "duplicate" as const;
          db.insert(sqliteWallet).values({ userId: record.userId, currency: record.currency, balanceMicros: 0, reservedMicros: 0 }).onConflictDoNothing().run();
          const wallet = readWallet(record.userId, record.currency);
          if (wallet.balanceMicros - wallet.reservedMicros < record.reservedMicros) throw insufficientWallet;
          const changed = db.update(sqliteWallet).set({ reservedMicros: sql`${sqliteWallet.reservedMicros} + ${record.reservedMicros}` })
            .where(and(eq(sqliteWallet.userId, record.userId), eq(sqliteWallet.currency, record.currency),
              sql`${sqliteWallet.balanceMicros} - ${sqliteWallet.reservedMicros} >= ${record.reservedMicros}`))
            .returning({ userId: sqliteWallet.userId }).get();
          if (!changed) walletStateConflict();
          return "created" as const;
        }).immediate();
      } catch (error) {
        if (error === insufficientWallet) return "insufficient";
        throw error;
      }
    },
    async settleWallet(requestId, userId, amountMicros, usage, at) {
      validateWalletAmount(amountMicros);
      return client.transaction(() => {
        const record = db.select().from(sqliteBillingLedger).where(eq(sqliteBillingLedger.requestId, requestId)).get();
        if (!record || record.userId !== userId || record.status !== "reserved" || record.kind !== "model") return false;
        if (!Number.isSafeInteger(record.reservedMicros) || record.reservedMicros < 0 || record.reservedMicros > maxWalletMicros
          || record.amountMicros !== 0) walletStateConflict();
        if (amountMicros > record.reservedMicros) walletSettlementExceeded();
        const wallet = readWallet(userId, record.currency);
        if (wallet.reservedMicros < record.reservedMicros || wallet.balanceMicros < amountMicros) walletStateConflict();
        const changed = db.update(sqliteWallet).set({ balanceMicros: sql`${sqliteWallet.balanceMicros} - ${amountMicros}`,
          reservedMicros: sql`${sqliteWallet.reservedMicros} - ${record.reservedMicros}` })
          .where(and(eq(sqliteWallet.userId, userId), eq(sqliteWallet.currency, record.currency),
            sql`${sqliteWallet.balanceMicros} >= ${amountMicros}`, sql`${sqliteWallet.reservedMicros} >= ${record.reservedMicros}`))
          .returning({ userId: sqliteWallet.userId }).get();
        if (!changed) walletStateConflict();
        const settled = db.update(sqliteBillingLedger).set({ status: "settled", amountMicros, usage, updatedAt: at })
          .where(and(eq(sqliteBillingLedger.requestId, requestId), eq(sqliteBillingLedger.userId, userId), eq(sqliteBillingLedger.status, "reserved")))
          .returning({ requestId: sqliteBillingLedger.requestId }).get();
        if (!settled) walletStateConflict();
        return true;
      }).immediate();
    },
    async releaseWallet(requestId, userId, at, usage) {
      return client.transaction(() => {
        const record = db.select().from(sqliteBillingLedger).where(eq(sqliteBillingLedger.requestId, requestId)).get();
        if (!record || record.userId !== userId || record.status !== "reserved" || record.kind !== "model") return false;
        if (!Number.isSafeInteger(record.reservedMicros) || record.reservedMicros < 0 || record.reservedMicros > maxWalletMicros
          || record.amountMicros !== 0) walletStateConflict();
        const wallet = readWallet(userId, record.currency);
        if (wallet.reservedMicros < record.reservedMicros) walletStateConflict();
        const changed = db.update(sqliteWallet).set({ reservedMicros: sql`${sqliteWallet.reservedMicros} - ${record.reservedMicros}` })
          .where(and(eq(sqliteWallet.userId, userId), eq(sqliteWallet.currency, record.currency), sql`${sqliteWallet.reservedMicros} >= ${record.reservedMicros}`))
          .returning({ userId: sqliteWallet.userId }).get();
        if (!changed) walletStateConflict();
        const released = db.update(sqliteBillingLedger).set({ status: "released", amountMicros: 0, usage: usage ?? record.usage, updatedAt: at })
          .where(and(eq(sqliteBillingLedger.requestId, requestId), eq(sqliteBillingLedger.userId, userId), eq(sqliteBillingLedger.status, "reserved")))
          .returning({ requestId: sqliteBillingLedger.requestId }).get();
        if (!released) walletStateConflict();
        return true;
      }).immediate();
    },
    async initialize() {
      if (initialized) return;
      // ACT: 配置、鉴权及管理首次使用时只幂等建表、补列；旧超管账号使用 admin，保留原密码、会话和设置。
      db.run(sql`CREATE TABLE IF NOT EXISTS "multiTenantAdmin" (
        "id" INTEGER PRIMARY KEY,
        "userName" TEXT NOT NULL DEFAULT 'admin',
        "passwordHash" TEXT NOT NULL,
        "sessionHash" TEXT,
        "sessionExpiresAt" INTEGER NOT NULL DEFAULT 0,
        "failedAttempts" INTEGER NOT NULL DEFAULT 0,
        "lockedUntil" INTEGER NOT NULL DEFAULT 0
      )`);
      if (!columns().some(column => column.name === "userName")) {
        client.transaction(() => {
          if (!columns().some(column => column.name === "userName")) {
            db.run(sql`ALTER TABLE "multiTenantAdmin" ADD COLUMN "userName" TEXT NOT NULL DEFAULT 'admin'`);
          }
        }).immediate();
      }
      accountColumn = true;
      db.run(sql`CREATE TABLE IF NOT EXISTS "multiTenantUser" (
        "id" TEXT PRIMARY KEY,
        "userName" TEXT NOT NULL,
        "userNameKey" TEXT NOT NULL UNIQUE,
        "passwordHash" TEXT NOT NULL,
        "failedAttempts" INTEGER NOT NULL DEFAULT 0,
        "lockedUntil" INTEGER NOT NULL DEFAULT 0,
        "settings" TEXT,
        "settingsRevision" INTEGER NOT NULL DEFAULT 0,
        "disabled" INTEGER NOT NULL DEFAULT 0,
        "authVersion" INTEGER NOT NULL DEFAULT 0,
        "createdAt" INTEGER NOT NULL DEFAULT 0,
        "lastLoginAt" INTEGER NOT NULL DEFAULT 0
      )`);
      client.transaction(() => {
        const current = db.all<{ name: string }>(sql`PRAGMA table_info("multiTenantUser")`);
        // ACT: 历史时间未知时保留 0；只补列，不把升级时刻伪装为用户创建或登录时间。
        for (const [name, migration] of [
          ["settings", sql`ALTER TABLE "multiTenantUser" ADD COLUMN "settings" TEXT`],
          ["settingsRevision", sql`ALTER TABLE "multiTenantUser" ADD COLUMN "settingsRevision" INTEGER NOT NULL DEFAULT 0`],
          ["disabled", sql`ALTER TABLE "multiTenantUser" ADD COLUMN "disabled" INTEGER NOT NULL DEFAULT 0`],
          ["authVersion", sql`ALTER TABLE "multiTenantUser" ADD COLUMN "authVersion" INTEGER NOT NULL DEFAULT 0`],
          ["createdAt", sql`ALTER TABLE "multiTenantUser" ADD COLUMN "createdAt" INTEGER NOT NULL DEFAULT 0`],
          ["lastLoginAt", sql`ALTER TABLE "multiTenantUser" ADD COLUMN "lastLoginAt" INTEGER NOT NULL DEFAULT 0`],
        ] as const) {
          if (!current.some(column => column.name === name)) db.run(migration);
        }
      }).immediate();
      db.run(sql`CREATE TABLE IF NOT EXISTS "multiTenantWebSession" (
        "tokenHash" TEXT PRIMARY KEY,
        "userId" TEXT NOT NULL,
        "role" TEXT NOT NULL CHECK ("role" IN ('admin', 'user')),
        "expiresAt" INTEGER NOT NULL,
        "authVersion" INTEGER NOT NULL DEFAULT 0
      )`);
      client.transaction(() => {
        if (!db.all<{ name: string }>(sql`PRAGMA table_info("multiTenantWebSession")`).some(column => column.name === "authVersion")) {
          db.run(sql`ALTER TABLE "multiTenantWebSession" ADD COLUMN "authVersion" INTEGER NOT NULL DEFAULT 0`);
        }
      }).immediate();
      db.run(sql`CREATE TABLE IF NOT EXISTS "multiTenantVoiceCloneProfile" (
        "id" TEXT PRIMARY KEY NOT NULL, "ownerId" TEXT NOT NULL, "workspaceHash" TEXT NOT NULL,
        "name" TEXT NOT NULL, "provider" TEXT NOT NULL CHECK ("provider" = 'volcengine'), "speakerId" TEXT NOT NULL,
        "modelRouteId" TEXT NOT NULL, "authorizationSource" TEXT NOT NULL, "sampleReference" TEXT NOT NULL,
        "authorizedAt" INTEGER NOT NULL, "readyAt" INTEGER, "revokedAt" INTEGER, "revision" INTEGER NOT NULL
      )`);
      db.run(sql`CREATE INDEX IF NOT EXISTS "multiTenantVoiceCloneOwnerWorkspace"
        ON "multiTenantVoiceCloneProfile" ("ownerId", "workspaceHash")`);
      await initializeVoiceCloneEnrollments();
      initialized = true;
    },
    async getAdmin() {
      if (accountColumn === undefined) {
        const current = columns();
        if (!current.length) return;
        accountColumn = current.some(column => column.name === "userName");
      }
      return db.select({ ...getTableColumns(sqliteAdmin), userName: accountColumn ? sqliteAdmin.userName : sql<string>`${"admin"}` })
        .from(sqliteAdmin).where(eq(sqliteAdmin.id, 1)).get();
    },
    async createAdmin(userName, passwordHash) {
      db.insert(sqliteAdmin).values({ id: 1, userName, passwordHash }).run();
    },
    async updateAdmin(values) {
      db.update(sqliteAdmin).set(values).where(eq(sqliteAdmin.id, 1)).run();
    },
    async getUser(userNameKey) {
      return db.select().from(sqliteUser).where(eq(sqliteUser.userNameKey, userNameKey)).get();
    },
    async getUserById(id) {
      return db.select().from(sqliteUser).where(eq(sqliteUser.id, id)).get();
    },
    async createUser(user) {
      db.insert(sqliteUser).values({ ...user, settings: {}, settingsRevision: 0 }).run();
    },
    async updateUser(id, values, expectedAuthVersion) {
      db.update(sqliteUser).set(values).where(and(eq(sqliteUser.id, id),
        expectedAuthVersion === undefined ? undefined : eq(sqliteUser.authVersion, expectedAuthVersion))).run();
    },
    async completeUserLogin(id, expectedAuthVersion, at) {
      return db.update(sqliteUser).set({ failedAttempts: 0, lockedUntil: 0, lastLoginAt: at })
        .where(and(eq(sqliteUser.id, id), eq(sqliteUser.disabled, false), eq(sqliteUser.authVersion, expectedAuthVersion)))
        .returning({ id: sqliteUser.id }).get() !== undefined;
    },
    async listUsers(options) {
      const pattern = `%${options.search.replace(/[!%_]/g, "!$&")}%`;
      const condition = and(options.search ? sql`${sqliteUser.userNameKey} LIKE ${pattern} ESCAPE '!'` : undefined,
        options.status === "all" ? undefined : eq(sqliteUser.disabled, options.status === "disabled"));
      const total = db.select({ value: count() }).from(sqliteUser).where(condition).get()!.value;
      // ACT: 包含搜索由 SQL LIKE 扫描；用户量增长后可增加专用搜索索引，分页始终由数据库执行。
      const items = db.select({ id: sqliteUser.id, userName: sqliteUser.userName, disabled: sqliteUser.disabled,
        createdAt: sqliteUser.createdAt, lastLoginAt: sqliteUser.lastLoginAt }).from(sqliteUser).where(condition)
        .orderBy(desc(sqliteUser.createdAt), asc(sqliteUser.userNameKey)).limit(options.pageSize).offset((options.page - 1) * options.pageSize).all();
      return { items, total };
    },
    async setUserDisabled(id, disabled) {
      return db.update(sqliteUser).set({ disabled, authVersion: sql`${sqliteUser.authVersion} + 1` }).where(eq(sqliteUser.id, id))
        .returning({ id: sqliteUser.id }).get() !== undefined;
    },
    async resetUserPassword(id, passwordHash) {
      return db.update(sqliteUser).set({ passwordHash, failedAttempts: 0, lockedUntil: 0, authVersion: sql`${sqliteUser.authVersion} + 1` })
        .where(eq(sqliteUser.id, id)).returning({ id: sqliteUser.id }).get() !== undefined;
    },
    async createWebSession(session) {
      db.insert(sqliteWebSession).values(session).run();
    },
    async getWebSession(tokenHash) {
      try { return db.select().from(sqliteWebSession).where(eq(sqliteWebSession.tokenHash, tokenHash)).get(); }
      catch (error) {
        const failure = error as { message?: string; cause?: { message?: string } };
        if ((failure.cause?.message ?? failure.message)?.includes("no such table: multiTenantWebSession")) return;
        throw error;
      }
    },
    async expireWebSession(tokenHash) {
      db.update(sqliteWebSession).set({ expiresAt: 0 }).where(eq(sqliteWebSession.tokenHash, tokenHash)).run();
    },
    async writeUserSettings(userId, settings, expectedRevision) {
      return db.update(sqliteUser).set({ settings, settingsRevision: expectedRevision + 1 })
        .where(and(eq(sqliteUser.id, userId), eq(sqliteUser.settingsRevision, expectedRevision))).returning({ id: sqliteUser.id }).get() !== undefined;
    },
  };
}
