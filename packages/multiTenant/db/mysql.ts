import { createHash } from "node:crypto";
import mysql, { type RowDataPacket } from "mysql2/promise";
import { drizzle } from "drizzle-orm/mysql2";
import { and, asc, count, desc, eq, getTableColumns, inArray, like, ne, or, sql } from "drizzle-orm";
import { mysqlSchema, varchar } from "drizzle-orm/mysql-core";
import { mysqlAdmin, mysqlBackgroundJob, mysqlBillingLedger, mysqlMashupRun, mysqlMaterial, mysqlModelRouting, mysqlOrganization, mysqlSettings, mysqlSkillLibrary, mysqlSourceMapping, mysqlUser, mysqlUserProviderGuard, mysqlUserProviderKey, mysqlVoiceCloneEnrollment, mysqlVoiceCloneProfile, enrollmentProfile, normalizeVoiceCloneSpeaker, mysqlWallet, mysqlWebSession } from "./schema";
import type { VoiceCloneEnrollment } from "./schema";
import type { AdminDatabase, WalletRecord } from "./schema";
import { backgroundJobKeySchema, backgroundJobCreateSchema, backgroundJobLeaseSchema, backgroundJobRenewSchema, backgroundJobUpdateSchema, backgroundJobReleaseSchema } from "./backgroundJobs";
import type { DataSource } from "./index";
import { maxWalletMicros, validateWalletAmount, walletBalanceOverflow, walletSettlementExceeded, walletStateConflict } from "./billing";

const informationColumns = mysqlSchema("information_schema").table("COLUMNS", {
  tableSchema: varchar("TABLE_SCHEMA", { length: 64 }).notNull(),
  tableName: varchar("TABLE_NAME", { length: 64 }).notNull(),
  columnName: varchar("COLUMN_NAME", { length: 64 }).notNull(),
});
const informationTables = mysqlSchema("information_schema").table("TABLES", {
  tableSchema: varchar("TABLE_SCHEMA", { length: 64 }).notNull(),
  tableName: varchar("TABLE_NAME", { length: 64 }).notNull(),
  engine: varchar("ENGINE", { length: 64 }),
});

export function connectMysql(config: Extract<DataSource, { provider: "mysql" }>["mysql"]): AdminDatabase {
  const client = mysql.createPool({ ...config, connectionLimit: 5, ...(config.ssl ? { ssl: { ...config.ssl, rejectUnauthorized: true } } : {}) });
  const db = drizzle(client);
  let accountColumn: boolean | undefined;
  let initialized = false;
  let billingEngine: Promise<void> | undefined;
  async function columns(tableName = "multiTenantAdmin") {
    return db.select({ columnName: informationColumns.columnName }).from(informationColumns).where(and(
      eq(informationColumns.tableSchema, config.database), eq(informationColumns.tableName, tableName),
    ));
  }
  function errorCode(error: unknown) {
    const failure = error as { code?: string; cause?: { code?: string } };
    return failure.cause?.code ?? failure.code;
  }
  function requireWallet(wallet: WalletRecord | undefined) {
    if (!wallet || !Number.isSafeInteger(wallet.balanceMicros) || !Number.isSafeInteger(wallet.reservedMicros)
      || wallet.balanceMicros < 0 || wallet.balanceMicros > maxWalletMicros || wallet.reservedMicros < 0
      || wallet.reservedMicros > wallet.balanceMicros) walletStateConflict();
    return wallet;
  }
  async function requireBillingEngine() {
    if (billingEngine) return billingEngine;
    const checking = (async () => {
      const tables = await db.select({ engine: informationTables.engine }).from(informationTables).where(and(
        eq(informationTables.tableSchema, config.database),
        sql`${informationTables.tableName} IN (${"multiTenantWallet"}, ${"multiTenantBillingLedger"})`,
      ));
      if (tables.length !== 2 || tables.some(table => table.engine?.toLowerCase() !== "innodb")) {
        throw Object.assign(new Error("钱包数据表尚未初始化或存储引擎不支持事务"), { code: "walletStorageUnavailable", status: 503 });
      }
    })();
    billingEngine = checking;
    try { await checking; }
    catch (error) {
      if (billingEngine === checking) billingEngine = undefined;
      throw error;
    }
  }
  const insufficientWallet = new Error("余额不足");
  const backgroundNow = sql`CAST(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3)) * 1000 AS UNSIGNED)`;
  function backgroundIdentity(input: { jobId: string; ownerId: string; workspaceHash: string }) {
    return and(eq(mysqlBackgroundJob.jobId, input.jobId), eq(mysqlBackgroundJob.ownerId, input.ownerId), eq(mysqlBackgroundJob.workspaceHash, input.workspaceHash));
  }
  function backgroundLease(input: { jobId: string; ownerId: string; workspaceHash: string; leaseOwner: string; generation: number }) {
    return and(backgroundIdentity(input), eq(mysqlBackgroundJob.leaseOwner, input.leaseOwner), eq(mysqlBackgroundJob.leaseGeneration, input.generation), sql`${mysqlBackgroundJob.leaseUntil} > ${backgroundNow}`);
  }
  async function initializeVoiceCloneEnrollments() {
    await db.execute(sql`CREATE TABLE IF NOT EXISTS multiTenantVoiceCloneEnrollment (
      id VARCHAR(36) PRIMARY KEY, ownerId VARCHAR(64) NOT NULL, workspaceHash VARCHAR(64) NOT NULL,
      sourceSha256 VARCHAR(64) NOT NULL, slotKey VARCHAR(64) NOT NULL UNIQUE,
      \`reference\` JSON NOT NULL, state ENUM('reserved','submitting','ready','failed','revoked') NOT NULL, revision INT NOT NULL,
      submittedAt BIGINT, remainingBefore INT, vendorCreatedAt BIGINT,
      UNIQUE INDEX multiTenantVoiceCloneEnrollmentSource (ownerId, workspaceHash, sourceSha256)
    ) ENGINE=InnoDB`);
  }
  function enrolledSpeaker(speakerId: string) {
    return sql`LOWER(TRIM(JSON_UNQUOTE(JSON_EXTRACT(${mysqlVoiceCloneEnrollment.reference}, '$.speakerId')))) = ${normalizeVoiceCloneSpeaker(speakerId)}`;
  }
  function profileSpeaker(speakerId: string) {
    return sql`LOWER(TRIM(${mysqlVoiceCloneProfile.speakerId})) = ${normalizeVoiceCloneSpeaker(speakerId)}`;
  }
  type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
  async function withVoiceCloneSpeaker<T>(speakerId: string, operation: (tx: Transaction) => Promise<T>) {
    const connection = await client.getConnection();
    const lock = createHash("sha256").update("toonflow:volcengine:" + normalizeVoiceCloneSpeaker(speakerId)).digest("hex");
    let locked = false;
    try {
      const [rows] = await connection.query<(RowDataPacket & { acquired: number | null })[]>("SELECT GET_LOCK(?, 5) AS acquired", [lock]);
      locked = rows[0]?.acquired === 1;
      if (!locked) throw Object.assign(new Error("音色档案正在更新，请稍后再试"), { status: 503 });
      return await drizzle(connection).transaction(operation);
    } finally {
      if (locked) {
        try { await connection.query("SELECT RELEASE_LOCK(?)", [lock]); }
        catch { connection.destroy(); }
      }
      connection.release();
    }
  }
  return {
    async initializeMashupMaterials() {
      await db.execute(sql`CREATE TABLE IF NOT EXISTS multiTenantMaterial (
        id VARCHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY, ownerId VARCHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
        recognized BOOLEAN NOT NULL, searchText VARCHAR(2048) NOT NULL, score INT NOT NULL, payload JSON NOT NULL,
        INDEX multiTenantMaterialOwnerRecognizedScore (ownerId, recognized, score)
      ) ENGINE=InnoDB`);
      await db.execute(sql`CREATE TABLE IF NOT EXISTS multiTenantMashupRun (
        id VARCHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY, ownerId VARCHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
        selectedMaterialIds JSON, payload JSON NOT NULL, createdAt BIGINT NOT NULL,
        INDEX multiTenantMashupRunOwnerCreatedAt (ownerId, createdAt)
      ) ENGINE=InnoDB`);
    },
    async writeMaterial(record) {
      const connection = await client.getConnection();
      try {
        await connection.beginTransaction();
        const [rows] = await connection.query("SELECT ownerId FROM multiTenantMaterial WHERE id = ? FOR UPDATE", [record.id]);
        const existing = (rows as { ownerId: string }[])[0];
        if (existing && existing.ownerId !== record.ownerId) { await connection.rollback(); return false; }
        await connection.query(`INSERT INTO multiTenantMaterial (id, ownerId, recognized, searchText, score, payload) VALUES (?, ?, ?, ?, ?, ?)
          ON DUPLICATE KEY UPDATE recognized = VALUES(recognized), searchText = VALUES(searchText), score = VALUES(score), payload = VALUES(payload)`,
        [record.id, record.ownerId, record.recognized, record.searchText, record.score, JSON.stringify(record.payload)]);
        await connection.commit();
        return true;
      } catch (error) { await connection.rollback(); throw error; }
      finally { connection.release(); }
    },
    async createMashupRun(record) {
      const connection = await client.getConnection();
      try {
        await connection.beginTransaction();
        if (record.selectedMaterialIds?.length) {
          const [found] = await connection.query(
            `SELECT id FROM multiTenantMaterial WHERE ownerId = ? AND id IN (${record.selectedMaterialIds.map(() => "?").join(",")}) FOR SHARE`,
            [record.ownerId, ...record.selectedMaterialIds]);
          if ((found as unknown[]).length !== record.selectedMaterialIds.length) { await connection.rollback(); return "invalidMaterialScope"; }
        }
        try { await connection.query("INSERT INTO multiTenantMashupRun (id, ownerId, selectedMaterialIds, payload, createdAt) VALUES (?, ?, ?, ?, ?)",
          [record.id, record.ownerId, record.selectedMaterialIds === null ? null : JSON.stringify(record.selectedMaterialIds), JSON.stringify(record.payload), record.createdAt]); }
        catch (error) { if (errorCode(error) === "ER_DUP_ENTRY") { await connection.rollback(); return "duplicate"; } throw error; }
        await connection.commit();
        return "created";
      } catch (error) { await connection.rollback(); throw error; }
      finally { connection.release(); }
    },
    async getMashupRun(ownerId, id) {
      const [record] = await db.select().from(mysqlMashupRun).where(and(eq(mysqlMashupRun.ownerId, ownerId), eq(mysqlMashupRun.id, id))).limit(1);
      return record;
    },
    async listMashupCandidates(ownerId, runId, query, limit) {
      const [run] = await db.select().from(mysqlMashupRun).where(and(eq(mysqlMashupRun.ownerId, ownerId), eq(mysqlMashupRun.id, runId))).limit(1);
      if (!run || run.selectedMaterialIds?.length === 0) return [];
      return db.select().from(mysqlMaterial).where(and(eq(mysqlMaterial.ownerId, ownerId), eq(mysqlMaterial.recognized, true),
        query ? like(mysqlMaterial.searchText, `%${query}%`) : undefined,
        run.selectedMaterialIds === null ? undefined : inArray(mysqlMaterial.id, run.selectedMaterialIds)))
        .orderBy(desc(mysqlMaterial.score), asc(mysqlMaterial.id)).limit(limit);
    },
    async listProductClips(scope, limit) {
      return db.select().from(mysqlMaterial).where(and(
        eq(mysqlMaterial.ownerId, scope.ownerId), eq(mysqlMaterial.recognized, true),
        sql`BINARY JSON_UNQUOTE(JSON_EXTRACT(${mysqlMaterial.payload}, '$.kind')) = 'productVideoClip'`,
        sql`BINARY JSON_UNQUOTE(JSON_EXTRACT(${mysqlMaterial.payload}, '$.workspaceScope')) = ${scope.workspaceScope}`,
        sql`BINARY JSON_UNQUOTE(JSON_EXTRACT(${mysqlMaterial.payload}, '$.productId')) = ${scope.productId}`,
      )).orderBy(desc(mysqlMaterial.score), asc(mysqlMaterial.id)).limit(limit);
    },
    async initializeVoiceCloneProfiles() {
      await db.execute(sql`CREATE TABLE IF NOT EXISTS multiTenantVoiceCloneProfile (
        id VARCHAR(36) PRIMARY KEY, ownerId VARCHAR(64) NOT NULL, workspaceHash VARCHAR(64) NOT NULL,
        name VARCHAR(128) NOT NULL, provider ENUM('volcengine') NOT NULL, speakerId VARCHAR(256) NOT NULL,
        modelRouteId VARCHAR(128) NOT NULL,
        authorizationSource VARCHAR(2048) NOT NULL, sampleReference VARCHAR(2048) NOT NULL, authorizedAt BIGINT NOT NULL,
        readyAt BIGINT, revokedAt BIGINT, revision INT NOT NULL,
        INDEX multiTenantVoiceCloneOwnerWorkspace (ownerId, workspaceHash)
      ) ENGINE=InnoDB`);
    },
    initializeVoiceCloneEnrollments,
    async getVoiceCloneEnrollment(scope) {
      const scopeFilter = and(eq(mysqlVoiceCloneEnrollment.ownerId, scope.ownerId),
        eq(mysqlVoiceCloneEnrollment.workspaceHash, scope.workspaceHash), eq(mysqlVoiceCloneEnrollment.sourceSha256, scope.sourceSha256));
      return (await db.select().from(mysqlVoiceCloneEnrollment).where(scopeFilter).limit(1))[0];
    },
    async getVoiceCloneEnrollmentById(id) {
      try { return (await db.select().from(mysqlVoiceCloneEnrollment).where(eq(mysqlVoiceCloneEnrollment.id, id)).limit(1))[0]; }
      catch (error) { if (errorCode(error) !== "ER_NO_SUCH_TABLE") throw error; }
    },
    async listReadyVoiceCloneEnrollments(ownerId, workspaceHash) {
      try {
        return await db.select().from(mysqlVoiceCloneEnrollment).where(and(eq(mysqlVoiceCloneEnrollment.ownerId, ownerId),
          eq(mysqlVoiceCloneEnrollment.workspaceHash, workspaceHash), eq(mysqlVoiceCloneEnrollment.state, "ready")));
      } catch (error) {
        if (errorCode(error) !== "ER_NO_SUCH_TABLE") throw error;
        return [];
      }
    },
    async hasVoiceCloneEnrollmentForSpeaker(speakerId, excludingProfileId) {
      const filter = and(enrolledSpeaker(speakerId), excludingProfileId ? ne(mysqlVoiceCloneEnrollment.id, excludingProfileId) : undefined);
      try {
        const [record] = await db.select({ id: mysqlVoiceCloneEnrollment.id }).from(mysqlVoiceCloneEnrollment).where(filter).limit(1);
        return !!record;
      } catch (error) {
        if (errorCode(error) !== "ER_NO_SUCH_TABLE") throw error;
        return false;
      }
    },
    async hasVoiceCloneProfileSpeaker(speakerId) {
      try {
        const [profile] = await db.select({ id: mysqlVoiceCloneProfile.id }).from(mysqlVoiceCloneProfile).where(profileSpeaker(speakerId)).limit(1);
        return !!profile;
      } catch (error) {
        if (errorCode(error) !== "ER_NO_SUCH_TABLE") throw error;
        return false;
      }
    },
    async createVoiceCloneEnrollment(record) {
      const speakerId = record.reference.speakerId;
      return withVoiceCloneSpeaker(speakerId, async tx => {
        const [legacy] = await tx.select({ id: mysqlVoiceCloneProfile.id }).from(mysqlVoiceCloneProfile).where(profileSpeaker(speakerId)).limit(1);
        const [enrolled] = await tx.select({ id: mysqlVoiceCloneEnrollment.id }).from(mysqlVoiceCloneEnrollment).where(enrolledSpeaker(speakerId)).limit(1);
        if (legacy || enrolled) return false;
        try {
          await tx.insert(mysqlVoiceCloneEnrollment).values({ ...record, state: "reserved", revision: 1 });
          return true;
        } catch (error) {
          if (errorCode(error) === "ER_DUP_ENTRY") return false;
          throw error;
        }
      });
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
      return db.transaction(async tx => {
        const [result] = await tx.update(mysqlVoiceCloneEnrollment).set({ state: transition.to, revision: record.revision + 1, ...checkpoint })
          .where(and(eq(mysqlVoiceCloneEnrollment.id, record.id), eq(mysqlVoiceCloneEnrollment.revision, record.revision),
            eq(mysqlVoiceCloneEnrollment.state, transition.from)));
        if (result.affectedRows !== 1) return false;
        if (transition.to === "ready" && !custom) await tx.insert(mysqlVoiceCloneProfile).values(enrollmentProfile(record, transition.at));
        if (transition.to === "revoked" && transition.from === "ready" && !custom) {
          await tx.update(mysqlVoiceCloneProfile).set({ revokedAt: transition.at, revision: sql`${mysqlVoiceCloneProfile.revision} + 1` })
            .where(eq(mysqlVoiceCloneProfile.id, record.id));
        }
        return true;
      });
    },
    async getVoiceCloneProfile(id) {
      try { return (await db.select().from(mysqlVoiceCloneProfile).where(eq(mysqlVoiceCloneProfile.id, id)).limit(1))[0]; }
      catch (error) { if (errorCode(error) === "ER_NO_SUCH_TABLE") return; throw error; }
    },
    async listVoiceCloneProfiles(ownerId, workspaceHash) {
      try {
        return await db.select().from(mysqlVoiceCloneProfile).where(and(
          eq(mysqlVoiceCloneProfile.ownerId, ownerId), eq(mysqlVoiceCloneProfile.workspaceHash, workspaceHash),
        )).orderBy(asc(mysqlVoiceCloneProfile.name), asc(mysqlVoiceCloneProfile.id));
      } catch (error) { if (errorCode(error) === "ER_NO_SUCH_TABLE") return []; throw error; }
    },
    async writeVoiceCloneProfile(profile, expectedRevision) {
      await initializeVoiceCloneEnrollments();
      return withVoiceCloneSpeaker(profile.speakerId, async tx => {
        const [enrolled] = await tx.select({ id: mysqlVoiceCloneEnrollment.id }).from(mysqlVoiceCloneEnrollment)
          .where(or(eq(mysqlVoiceCloneEnrollment.id, profile.id), enrolledSpeaker(profile.speakerId))).limit(1);
        if (enrolled) return false;
        if (expectedRevision === 0) {
          try { await tx.insert(mysqlVoiceCloneProfile).values({ ...profile, revision: 1 }); return true; }
          catch (error) { if (errorCode(error) === "ER_DUP_ENTRY") return false; throw error; }
        }
        const [result] = await tx.update(mysqlVoiceCloneProfile).set({ ...profile, revision: expectedRevision + 1 })
          .where(and(eq(mysqlVoiceCloneProfile.id, profile.id), eq(mysqlVoiceCloneProfile.revision, expectedRevision)));
        return result.affectedRows === 1;
      });
    },
    async initializeBackgroundJobs() {
      await db.execute(sql`CREATE TABLE IF NOT EXISTS multiTenantBackgroundJob (
        jobId VARCHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY, ownerId VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
        workspaceHash VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL, payload JSON NOT NULL, revision INT NOT NULL,
        leaseOwner VARCHAR(36) CHARACTER SET ascii COLLATE ascii_bin, leaseUntil BIGINT NOT NULL, leaseGeneration INT NOT NULL
      ) ENGINE=InnoDB`);
      const [table] = await db.select({ engine: informationTables.engine }).from(informationTables).where(and(
        eq(informationTables.tableSchema, config.database), eq(informationTables.tableName, "multiTenantBackgroundJob"))).limit(1);
      if (table?.engine?.toLowerCase() !== "innodb") throw Object.assign(new Error("批次存储不支持事务"), { status: 503 });
    },
    async createBackgroundJob(input) {
      const value = backgroundJobCreateSchema.parse(input);
      try { await db.insert(mysqlBackgroundJob).values({ ...value, revision: 1, leaseOwner: null, leaseUntil: 0, leaseGeneration: 0 }); return true; }
      catch (error) { if (errorCode(error) === "ER_DUP_ENTRY") return false; throw error; }
    },
    async getBackgroundJob(input) {
      const value = backgroundJobKeySchema.parse(input);
      return (await db.select().from(mysqlBackgroundJob).where(backgroundIdentity(value)).limit(1))[0];
    },
    async acquireBackgroundJobLease(input) {
      const value = backgroundJobLeaseSchema.parse(input);
      const [result] = await db.update(mysqlBackgroundJob).set({ leaseOwner: value.leaseOwner, leaseUntil: sql`${backgroundNow} + ${value.ttlMs}`, leaseGeneration: sql`${mysqlBackgroundJob.leaseGeneration} + 1` })
        .where(and(backgroundIdentity(value), sql`${mysqlBackgroundJob.leaseUntil} <= ${backgroundNow}`, sql`${mysqlBackgroundJob.leaseGeneration} < 2147483646`));
      return result.affectedRows === 1;
    },
    async renewBackgroundJobLease(input) {
      const value = backgroundJobRenewSchema.parse(input);
      const [result] = await db.update(mysqlBackgroundJob).set({ leaseUntil: sql`${backgroundNow} + ${value.ttlMs}` }).where(backgroundLease(value));
      return result.affectedRows === 1;
    },
    async updateBackgroundJob(input) {
      const value = backgroundJobUpdateSchema.parse(input);
      const [result] = await db.update(mysqlBackgroundJob).set({ payload: value.payload, revision: sql`${mysqlBackgroundJob.revision} + 1` })
        .where(and(backgroundLease(value), eq(mysqlBackgroundJob.revision, value.expectedRevision)));
      return result.affectedRows === 1;
    },
    async releaseBackgroundJobLease(input) {
      const value = backgroundJobReleaseSchema.parse(input);
      const [result] = await db.update(mysqlBackgroundJob).set({ leaseOwner: null, leaseUntil: 0 }).where(backgroundLease(value));
      return result.affectedRows === 1;
    },
    async close() { await client.end(); },
    async initializeBilling() {
      await db.execute(sql`CREATE TABLE IF NOT EXISTS multiTenantWallet (
        userId VARCHAR(36) NOT NULL,
        currency ENUM('CNY', 'USD') NOT NULL,
        balanceMicros BIGINT NOT NULL DEFAULT 0,
        reservedMicros BIGINT NOT NULL DEFAULT 0,
        PRIMARY KEY (userId, currency),
        CHECK (balanceMicros >= 0 AND balanceMicros <= 9007199254740991),
        CHECK (reservedMicros >= 0 AND reservedMicros <= balanceMicros)
      ) ENGINE=InnoDB`);
      await db.execute(sql`CREATE TABLE IF NOT EXISTS multiTenantBillingLedger (
        requestId VARCHAR(36) PRIMARY KEY,
        userId VARCHAR(36) NOT NULL,
        currency ENUM('CNY', 'USD') NOT NULL,
        kind ENUM('credit', 'model') NOT NULL,
        status ENUM('reserved', 'settled', 'released') NOT NULL,
        requestHash VARCHAR(64) NOT NULL,
        reservedMicros BIGINT NOT NULL DEFAULT 0,
        amountMicros BIGINT NOT NULL DEFAULT 0,
        details JSON NOT NULL,
        \`usage\` JSON,
        createdAt BIGINT NOT NULL,
        updatedAt BIGINT NOT NULL,
        INDEX multiTenantBillingLedgerUserCreatedAt (userId, createdAt),
        CHECK (reservedMicros >= 0 AND reservedMicros <= 9007199254740991),
        CHECK (amountMicros >= 0 AND amountMicros <= 9007199254740991)
      ) ENGINE=InnoDB`);
      await requireBillingEngine();
    },
    async getWallets(userId) {
      try {
        const wallets = await db.select().from(mysqlWallet).where(eq(mysqlWallet.userId, userId)).orderBy(asc(mysqlWallet.currency));
        return wallets.map(requireWallet);
      }
      catch (error) {
        if (errorCode(error) === "ER_NO_SUCH_TABLE") return [];
        throw error;
      }
    },
    async getBillingRecord(requestId) {
      try { return (await db.select().from(mysqlBillingLedger).where(eq(mysqlBillingLedger.requestId, requestId)).limit(1))[0]; }
      catch (error) {
        if (errorCode(error) === "ER_NO_SUCH_TABLE") return;
        throw error;
      }
    },
    async listBillingRecords(userId, limit) {
      try {
        return await db.select().from(mysqlBillingLedger).where(eq(mysqlBillingLedger.userId, userId))
          .orderBy(desc(mysqlBillingLedger.createdAt), desc(mysqlBillingLedger.requestId)).limit(limit);
      } catch (error) {
        if (errorCode(error) === "ER_NO_SUCH_TABLE") return [];
        throw error;
      }
    },
    async creditWallet(record) {
      validateWalletAmount(record.amountMicros);
      await requireBillingEngine();
      return db.transaction(async tx => {
        try {
          await tx.insert(mysqlBillingLedger).values({ ...record, kind: "credit", status: "settled", reservedMicros: 0,
            usage: null, updatedAt: record.createdAt });
        } catch (error) {
          if (errorCode(error) === "ER_DUP_ENTRY") return "duplicate" as const;
          throw error;
        }
        // 所有资金事务先锁请求流水，再锁钱包；不能反向持锁等待其他流水。
        await tx.insert(mysqlWallet).values({ userId: record.userId, currency: record.currency, balanceMicros: 0, reservedMicros: 0 })
          .onDuplicateKeyUpdate({ set: { userId: record.userId } });
        const [found] = await tx.select().from(mysqlWallet)
          .where(and(eq(mysqlWallet.userId, record.userId), eq(mysqlWallet.currency, record.currency))).limit(1).for("update");
        const wallet = requireWallet(found);
        if (wallet.balanceMicros > maxWalletMicros - record.amountMicros) walletBalanceOverflow();
        if (record.amountMicros > 0) {
          const [result] = await tx.update(mysqlWallet).set({ balanceMicros: sql`${mysqlWallet.balanceMicros} + ${record.amountMicros}` })
            .where(and(eq(mysqlWallet.userId, record.userId), eq(mysqlWallet.currency, record.currency),
              sql`${mysqlWallet.balanceMicros} <= ${maxWalletMicros - record.amountMicros}`));
          if (result.affectedRows !== 1) walletStateConflict();
        }
        return "created" as const;
      });
    },
    async reserveWallet(record) {
      validateWalletAmount(record.reservedMicros);
      await requireBillingEngine();
      try {
        return await db.transaction(async tx => {
          try {
            await tx.insert(mysqlBillingLedger).values({ ...record, kind: "model", status: "reserved", amountMicros: 0,
              usage: null, updatedAt: record.createdAt });
          } catch (error) {
            if (errorCode(error) === "ER_DUP_ENTRY") return "duplicate" as const;
            throw error;
          }
          await tx.insert(mysqlWallet).values({ userId: record.userId, currency: record.currency, balanceMicros: 0, reservedMicros: 0 })
            .onDuplicateKeyUpdate({ set: { userId: record.userId } });
          const [found] = await tx.select().from(mysqlWallet)
            .where(and(eq(mysqlWallet.userId, record.userId), eq(mysqlWallet.currency, record.currency))).limit(1).for("update");
          const wallet = requireWallet(found);
          // 抛出仅用于事务回滚；余额不足时，新流水与零钱包都不提交。
          if (wallet.balanceMicros - wallet.reservedMicros < record.reservedMicros) throw insufficientWallet;
          if (record.reservedMicros > 0) {
            const [result] = await tx.update(mysqlWallet).set({ reservedMicros: sql`${mysqlWallet.reservedMicros} + ${record.reservedMicros}` })
              .where(and(eq(mysqlWallet.userId, record.userId), eq(mysqlWallet.currency, record.currency),
                sql`${mysqlWallet.balanceMicros} - ${mysqlWallet.reservedMicros} >= ${record.reservedMicros}`));
            if (result.affectedRows !== 1) walletStateConflict();
          }
          return "created" as const;
        });
      } catch (error) {
        if (error === insufficientWallet) return "insufficient";
        throw error;
      }
    },
    async settleWallet(requestId, userId, amountMicros, usage, at) {
      validateWalletAmount(amountMicros);
      await requireBillingEngine();
      return db.transaction(async tx => {
        const [record] = await tx.select().from(mysqlBillingLedger).where(eq(mysqlBillingLedger.requestId, requestId)).limit(1).for("update");
        if (!record || record.userId !== userId || record.kind !== "model" || record.status !== "reserved") return false;
        if (!Number.isSafeInteger(record.reservedMicros) || record.reservedMicros < 0 || record.reservedMicros > maxWalletMicros
          || record.amountMicros !== 0) walletStateConflict();
        if (amountMicros > record.reservedMicros) walletSettlementExceeded();
        const [found] = await tx.select().from(mysqlWallet)
          .where(and(eq(mysqlWallet.userId, userId), eq(mysqlWallet.currency, record.currency))).limit(1).for("update");
        const wallet = requireWallet(found);
        if (wallet.reservedMicros < record.reservedMicros || wallet.balanceMicros < amountMicros) walletStateConflict();
        if (record.reservedMicros > 0 || amountMicros > 0) {
          const [result] = await tx.update(mysqlWallet).set({ balanceMicros: sql`${mysqlWallet.balanceMicros} - ${amountMicros}`,
            reservedMicros: sql`${mysqlWallet.reservedMicros} - ${record.reservedMicros}` })
            .where(and(eq(mysqlWallet.userId, userId), eq(mysqlWallet.currency, record.currency),
              sql`${mysqlWallet.balanceMicros} >= ${amountMicros}`, sql`${mysqlWallet.reservedMicros} >= ${record.reservedMicros}`));
          if (result.affectedRows !== 1) walletStateConflict();
        }
        const [result] = await tx.update(mysqlBillingLedger).set({ status: "settled", amountMicros, usage, updatedAt: at })
          .where(and(eq(mysqlBillingLedger.requestId, requestId), eq(mysqlBillingLedger.userId, userId), eq(mysqlBillingLedger.status, "reserved")));
        if (result.affectedRows !== 1) walletStateConflict();
        return true;
      });
    },
    async releaseWallet(requestId, userId, at, usage) {
      await requireBillingEngine();
      return db.transaction(async tx => {
        const [record] = await tx.select().from(mysqlBillingLedger).where(eq(mysqlBillingLedger.requestId, requestId)).limit(1).for("update");
        if (!record || record.userId !== userId || record.kind !== "model" || record.status !== "reserved") return false;
        if (!Number.isSafeInteger(record.reservedMicros) || record.reservedMicros < 0 || record.reservedMicros > maxWalletMicros
          || record.amountMicros !== 0) walletStateConflict();
        const [found] = await tx.select().from(mysqlWallet)
          .where(and(eq(mysqlWallet.userId, userId), eq(mysqlWallet.currency, record.currency))).limit(1).for("update");
        const wallet = requireWallet(found);
        if (wallet.reservedMicros < record.reservedMicros) walletStateConflict();
        if (record.reservedMicros > 0) {
          const [result] = await tx.update(mysqlWallet).set({ reservedMicros: sql`${mysqlWallet.reservedMicros} - ${record.reservedMicros}` })
            .where(and(eq(mysqlWallet.userId, userId), eq(mysqlWallet.currency, record.currency),
              sql`${mysqlWallet.reservedMicros} >= ${record.reservedMicros}`));
          if (result.affectedRows !== 1) walletStateConflict();
        }
        const [result] = await tx.update(mysqlBillingLedger).set({ status: "released", amountMicros: 0, usage: usage ?? record.usage, updatedAt: at })
          .where(and(eq(mysqlBillingLedger.requestId, requestId), eq(mysqlBillingLedger.userId, userId), eq(mysqlBillingLedger.status, "reserved")));
        if (result.affectedRows !== 1) walletStateConflict();
        return true;
      });
    },
    async initializeSettings() {
      await db.execute(sql`CREATE TABLE IF NOT EXISTS multiTenantSettings (
        id INT PRIMARY KEY,
        registrationEnabled BOOLEAN NOT NULL DEFAULT TRUE
      )`);
      await db.insert(mysqlSettings).values({ id: 1, registrationEnabled: true }).onDuplicateKeyUpdate({ set: { id: 1 } });
    },
    async getRegistrationEnabled() {
      try {
        const [settings] = await db.select({ enabled: mysqlSettings.registrationEnabled }).from(mysqlSettings).where(eq(mysqlSettings.id, 1)).limit(1);
        return settings?.enabled ?? true;
      } catch (error) {
        const failure = error as { code?: string; cause?: { code?: string } };
        if ((failure.cause?.code ?? failure.code) === "ER_NO_SUCH_TABLE") return true;
        throw error;
      }
    },
    async setRegistrationEnabled(enabled) {
      await db.insert(mysqlSettings).values({ id: 1, registrationEnabled: enabled }).onDuplicateKeyUpdate({ set: { registrationEnabled: enabled } });
    },
    async initializeOrganizations() {
      await db.execute(sql`CREATE TABLE IF NOT EXISTS multiTenantOrganization (
        id VARCHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
        payload JSON NOT NULL, revision INT NOT NULL
      ) ENGINE=InnoDB`);
    },
    async getOrganization(id) {
      const [record] = await db.select().from(mysqlOrganization).where(eq(mysqlOrganization.id, id)).limit(1);
      return record;
    },
    async listOrganizations(userId) {
      return db.select().from(mysqlOrganization).where(sql`JSON_UNQUOTE(JSON_EXTRACT(${mysqlOrganization.payload}, '$.ownerId')) = ${userId}
        OR JSON_CONTAINS(${mysqlOrganization.payload}, JSON_OBJECT('userId', ${userId}), '$.members')`);
    },
    async writeOrganization(id, payload, expectedRevision) {
      if (expectedRevision === 0) {
        try { await db.insert(mysqlOrganization).values({ id, payload, revision: 1 }); return true; }
        catch (error) {
          const failure = error as { code?: string; cause?: { code?: string } };
          if ((failure.cause?.code ?? failure.code) === "ER_DUP_ENTRY") return false;
          throw error;
        }
      }
      const [result] = await db.update(mysqlOrganization).set({ payload, revision: expectedRevision + 1 })
        .where(and(eq(mysqlOrganization.id, id), eq(mysqlOrganization.revision, expectedRevision)));
      return result.affectedRows === 1;
    },
    async initializeSkillLibrary() {
      await db.execute(sql`CREATE TABLE IF NOT EXISTS multiTenantSkillLibrary (
        id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
        libraryKey VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
        revision INT NOT NULL, payload JSON NOT NULL, INDEX skillLibraryScope (libraryKey)
      ) ENGINE=InnoDB`);
    },
    async listLibrarySkills(keys) {
      return db.select().from(mysqlSkillLibrary).where(inArray(mysqlSkillLibrary.libraryKey, keys));
    },
    async getLibrarySkill(id, keys) {
      const [record] = await db.select().from(mysqlSkillLibrary)
        .where(and(eq(mysqlSkillLibrary.id, id), inArray(mysqlSkillLibrary.libraryKey, keys))).limit(1);
      return record;
    },
    async writeLibrarySkill({ id, libraryKey, revision, payload }) {
      if (revision === 0) {
        try { await db.insert(mysqlSkillLibrary).values({ id, libraryKey, revision: 1, payload }); return true; }
        catch (error) {
          const failure = error as { code?: string; cause?: { code?: string } };
          if ((failure.cause?.code ?? failure.code) === "ER_DUP_ENTRY") return false;
          throw error;
        }
      }
      const [result] = await db.update(mysqlSkillLibrary).set({ payload, revision: revision + 1 })
        .where(and(eq(mysqlSkillLibrary.id, id), eq(mysqlSkillLibrary.libraryKey, libraryKey), eq(mysqlSkillLibrary.revision, revision)));
      return result.affectedRows === 1;
    },
    async getSourceMapping() {
      try {
        const [mapping] = await db.select({ mappings: mysqlSourceMapping.mappings, revision: mysqlSourceMapping.revision })
          .from(mysqlSourceMapping).where(eq(mysqlSourceMapping.id, 1)).limit(1);
        return mapping;
      } catch (error) {
        const failure = error as { code?: string; cause?: { code?: string } };
        if ((failure.cause?.code ?? failure.code) === "ER_NO_SUCH_TABLE") return;
        throw error;
      }
    },
    async initializeSourceMapping() {
      await db.execute(sql`CREATE TABLE IF NOT EXISTS multiTenantSourceMapping (
        id INT PRIMARY KEY,
        mappings JSON NOT NULL,
        revision INT NOT NULL
      )`);
    },
    async writeSourceMapping(mappings, expectedRevision) {
      if (expectedRevision === 0) {
        try {
          await db.insert(mysqlSourceMapping).values({ id: 1, mappings, revision: 1 });
          return true;
        } catch (error) {
          const failure = error as { code?: string; cause?: { code?: string } };
          if ((failure.cause?.code ?? failure.code) === "ER_DUP_ENTRY") return false;
          throw error;
        }
      }
      const [result] = await db.update(mysqlSourceMapping).set({ mappings, revision: expectedRevision + 1 })
        .where(and(eq(mysqlSourceMapping.id, 1), eq(mysqlSourceMapping.revision, expectedRevision)));
      return result.affectedRows === 1;
    },
    async getModelRouting() {
      try {
        const [routing] = await db.select({ configuration: mysqlModelRouting.configuration, revision: mysqlModelRouting.revision })
          .from(mysqlModelRouting).where(eq(mysqlModelRouting.id, 1)).limit(1);
        return routing;
      } catch (error) {
        const failure = error as { code?: string; cause?: { code?: string } };
        if ((failure.cause?.code ?? failure.code) === "ER_NO_SUCH_TABLE") return;
        throw error;
      }
    },
    async initializeUserProviderGuard() {
      await db.execute(sql`CREATE TABLE IF NOT EXISTS multiTenantUserProviderGuard (id INT PRIMARY KEY, cipher VARCHAR(8192) NOT NULL)`);
    },
    async getUserProviderGuard() {
      const [value] = await db.select({ cipher: mysqlUserProviderGuard.cipher }).from(mysqlUserProviderGuard).where(eq(mysqlUserProviderGuard.id, 1)).limit(1);
      return value?.cipher;
    },
    async insertUserProviderGuard(cipher) {
      try { await db.insert(mysqlUserProviderGuard).values({ id: 1, cipher }); return true; }
      catch (error) {
        const failure = error as { code?: string; cause?: { code?: string } };
        if ((failure.cause?.code ?? failure.code) === "ER_DUP_ENTRY") return false;
        throw error;
      }
    },
    async hasUserProviderKeys() {
      const [value] = await db.select({ userId: mysqlUserProviderKey.userId }).from(mysqlUserProviderKey).limit(1);
      return value !== undefined;
    },
    async getUserProviderKey(userId, providerId) {
      const [value] = await db.select({ cipher: mysqlUserProviderKey.cipher, revision: mysqlUserProviderKey.revision }).from(mysqlUserProviderKey)
        .where(and(eq(mysqlUserProviderKey.userId, userId), eq(mysqlUserProviderKey.providerId, providerId))).limit(1);
      return value;
    },
    async initializeUserProviderKeys() {
      await db.execute(sql`CREATE TABLE IF NOT EXISTS multiTenantUserProviderKey (
        userId VARCHAR(36) NOT NULL, providerId VARCHAR(96) NOT NULL, cipher VARCHAR(8192) NOT NULL, revision INT NOT NULL,
        PRIMARY KEY (userId, providerId)
      )`);
    },
    async writeUserProviderKey(userId, providerId, cipher, expectedRevision) {
      if (expectedRevision === 0) {
        try { await db.insert(mysqlUserProviderKey).values({ userId, providerId, cipher, revision: 1 }); return true; }
        catch (error) {
          const failure = error as { code?: string; cause?: { code?: string } };
          if ((failure.cause?.code ?? failure.code) === "ER_DUP_ENTRY") return false;
          throw error;
        }
      }
      const [result] = await db.update(mysqlUserProviderKey).set({ cipher, revision: expectedRevision + 1 })
        .where(and(eq(mysqlUserProviderKey.userId, userId), eq(mysqlUserProviderKey.providerId, providerId), eq(mysqlUserProviderKey.revision, expectedRevision)));
      return result.affectedRows === 1;
    },
    async initializeModelRouting() {
      await db.execute(sql`CREATE TABLE IF NOT EXISTS multiTenantModelRouting (
        id INT PRIMARY KEY,
        configuration JSON NOT NULL,
        revision INT NOT NULL
      )`);
    },
    async writeModelRouting(configuration, expectedRevision) {
      if (expectedRevision === 0) {
        try {
          await db.insert(mysqlModelRouting).values({ id: 1, configuration, revision: 1 });
          return true;
        } catch (error) {
          const failure = error as { code?: string; cause?: { code?: string } };
          if ((failure.cause?.code ?? failure.code) === "ER_DUP_ENTRY") return false;
          throw error;
        }
      }
      const [result] = await db.update(mysqlModelRouting).set({ configuration, revision: expectedRevision + 1 })
        .where(and(eq(mysqlModelRouting.id, 1), eq(mysqlModelRouting.revision, expectedRevision)));
      return result.affectedRows === 1;
    },
    async initialize() {
      if (initialized) return;
      await db.execute(sql`CREATE TABLE IF NOT EXISTS multiTenantAdmin (
        id INT PRIMARY KEY,
        userName VARCHAR(64) NOT NULL DEFAULT 'admin',
        passwordHash VARCHAR(255) NOT NULL,
        sessionHash VARCHAR(64),
        sessionExpiresAt BIGINT NOT NULL DEFAULT 0,
        failedAttempts INT NOT NULL DEFAULT 0,
        lockedUntil BIGINT NOT NULL DEFAULT 0
      )`);
      if (!(await columns()).some(column => column.columnName === "userName")) {
        try { await db.execute(sql`ALTER TABLE multiTenantAdmin ADD COLUMN userName VARCHAR(64) NOT NULL DEFAULT 'admin'`); }
        catch (error) {
          const failure = error as { code?: string; cause?: { code?: string } };
          if ((failure.cause?.code ?? failure.code) !== "ER_DUP_FIELDNAME") throw error;
          if (!(await columns()).some(column => column.columnName === "userName")) throw error;
        }
      }
      accountColumn = true;
      await db.execute(sql`CREATE TABLE IF NOT EXISTS multiTenantUser (
        id VARCHAR(36) PRIMARY KEY,
        userName VARCHAR(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
        userNameKey VARCHAR(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL UNIQUE,
        passwordHash VARCHAR(255) NOT NULL,
        failedAttempts INT NOT NULL DEFAULT 0,
        lockedUntil BIGINT NOT NULL DEFAULT 0,
        settings JSON,
        settingsRevision INT NOT NULL DEFAULT 0,
        disabled BOOLEAN NOT NULL DEFAULT FALSE,
        authVersion INT NOT NULL DEFAULT 0,
        createdAt BIGINT NOT NULL DEFAULT 0,
        lastLoginAt BIGINT NOT NULL DEFAULT 0
      )`);
      const userColumns = await columns("multiTenantUser");
      for (const [name, migration] of [
        ["settings", sql`ALTER TABLE multiTenantUser ADD COLUMN settings JSON`],
        ["settingsRevision", sql`ALTER TABLE multiTenantUser ADD COLUMN settingsRevision INT NOT NULL DEFAULT 0`],
        ["disabled", sql`ALTER TABLE multiTenantUser ADD COLUMN disabled BOOLEAN NOT NULL DEFAULT FALSE`],
        ["authVersion", sql`ALTER TABLE multiTenantUser ADD COLUMN authVersion INT NOT NULL DEFAULT 0`],
        ["createdAt", sql`ALTER TABLE multiTenantUser ADD COLUMN createdAt BIGINT NOT NULL DEFAULT 0`],
        ["lastLoginAt", sql`ALTER TABLE multiTenantUser ADD COLUMN lastLoginAt BIGINT NOT NULL DEFAULT 0`],
      ] as const) {
        if (userColumns.some(column => column.columnName === name)) continue;
        try { await db.execute(migration); }
        catch (error) {
          const failure = error as { code?: string; cause?: { code?: string } };
          if ((failure.cause?.code ?? failure.code) !== "ER_DUP_FIELDNAME"
            || !(await columns("multiTenantUser")).some(column => column.columnName === name)) throw error;
        }
      }
      await db.execute(sql`CREATE TABLE IF NOT EXISTS multiTenantWebSession (
        tokenHash VARCHAR(64) PRIMARY KEY,
        userId VARCHAR(36) NOT NULL,
        role ENUM('admin', 'user') NOT NULL,
        expiresAt BIGINT NOT NULL,
        authVersion INT NOT NULL DEFAULT 0
      )`);
      if (!(await columns("multiTenantWebSession")).some(column => column.columnName === "authVersion")) {
        try { await db.execute(sql`ALTER TABLE multiTenantWebSession ADD COLUMN authVersion INT NOT NULL DEFAULT 0`); }
        catch (error) {
          const failure = error as { code?: string; cause?: { code?: string } };
          if ((failure.cause?.code ?? failure.code) !== "ER_DUP_FIELDNAME"
            || !(await columns("multiTenantWebSession")).some(column => column.columnName === "authVersion")) throw error;
        }
      }
      await db.execute(sql`CREATE TABLE IF NOT EXISTS multiTenantVoiceCloneProfile (
        id VARCHAR(36) PRIMARY KEY, ownerId VARCHAR(64) NOT NULL, workspaceHash VARCHAR(64) NOT NULL,
        name VARCHAR(128) NOT NULL, provider ENUM('volcengine') NOT NULL, speakerId VARCHAR(256) NOT NULL,
        modelRouteId VARCHAR(128) NOT NULL, authorizationSource VARCHAR(2048) NOT NULL, sampleReference VARCHAR(2048) NOT NULL,
        authorizedAt BIGINT NOT NULL, readyAt BIGINT, revokedAt BIGINT, revision INT NOT NULL,
        INDEX multiTenantVoiceCloneOwnerWorkspace (ownerId, workspaceHash)
      ) ENGINE=InnoDB`);
      await initializeVoiceCloneEnrollments();
      initialized = true;
    },
    async getAdmin() {
      if (accountColumn === undefined) {
        const current = await columns();
        if (!current.length) return;
        accountColumn = current.some(column => column.columnName === "userName");
      }
      return (await db.select({ ...getTableColumns(mysqlAdmin), userName: accountColumn ? mysqlAdmin.userName : sql<string>`${"admin"}` })
        .from(mysqlAdmin).where(eq(mysqlAdmin.id, 1)).limit(1))[0];
    },
    async createAdmin(userName, passwordHash) {
      await db.insert(mysqlAdmin).values({ id: 1, userName, passwordHash });
    },
    async updateAdmin(values) {
      await db.update(mysqlAdmin).set(values).where(eq(mysqlAdmin.id, 1));
    },
    async getUser(userNameKey) {
      return (await db.select().from(mysqlUser).where(eq(mysqlUser.userNameKey, userNameKey)).limit(1))[0];
    },
    async getUserById(id) {
      return (await db.select().from(mysqlUser).where(eq(mysqlUser.id, id)).limit(1))[0];
    },
    async createUser(user) {
      await db.insert(mysqlUser).values({ ...user, settings: {}, settingsRevision: 0 });
    },
    async updateUser(id, values, expectedAuthVersion) {
      await db.update(mysqlUser).set(values).where(and(eq(mysqlUser.id, id),
        expectedAuthVersion === undefined ? undefined : eq(mysqlUser.authVersion, expectedAuthVersion)));
    },
    async completeUserLogin(id, expectedAuthVersion, at) {
      const [result] = await db.update(mysqlUser).set({ failedAttempts: 0, lockedUntil: 0, lastLoginAt: at })
        .where(and(eq(mysqlUser.id, id), eq(mysqlUser.disabled, false), eq(mysqlUser.authVersion, expectedAuthVersion)));
      return result.affectedRows === 1;
    },
    async listUsers(options) {
      const pattern = `%${options.search.replace(/[!%_]/g, "!$&")}%`;
      const condition = and(options.search ? sql`${mysqlUser.userNameKey} LIKE ${pattern} ESCAPE '!'` : undefined,
        options.status === "all" ? undefined : eq(mysqlUser.disabled, options.status === "disabled"));
      const [total] = await db.select({ value: count() }).from(mysqlUser).where(condition);
      const items = await db.select({ id: mysqlUser.id, userName: mysqlUser.userName, disabled: mysqlUser.disabled,
        createdAt: mysqlUser.createdAt, lastLoginAt: mysqlUser.lastLoginAt }).from(mysqlUser).where(condition)
        .orderBy(desc(mysqlUser.createdAt), asc(mysqlUser.userNameKey)).limit(options.pageSize).offset((options.page - 1) * options.pageSize);
      return { items, total: total!.value };
    },
    async setUserDisabled(id, disabled) {
      const [result] = await db.update(mysqlUser).set({ disabled, authVersion: sql`${mysqlUser.authVersion} + 1` }).where(eq(mysqlUser.id, id));
      return result.affectedRows === 1;
    },
    async resetUserPassword(id, passwordHash) {
      const [result] = await db.update(mysqlUser).set({ passwordHash, failedAttempts: 0, lockedUntil: 0, authVersion: sql`${mysqlUser.authVersion} + 1` })
        .where(eq(mysqlUser.id, id));
      return result.affectedRows === 1;
    },
    async createWebSession(session) {
      await db.insert(mysqlWebSession).values(session);
    },
    async getWebSession(tokenHash) {
      try { return (await db.select().from(mysqlWebSession).where(eq(mysqlWebSession.tokenHash, tokenHash)).limit(1))[0]; }
      catch (error) {
        const failure = error as { code?: string; cause?: { code?: string } };
        if ((failure.cause?.code ?? failure.code) === "ER_NO_SUCH_TABLE") return;
        throw error;
      }
    },
    async expireWebSession(tokenHash) {
      await db.update(mysqlWebSession).set({ expiresAt: 0 }).where(eq(mysqlWebSession.tokenHash, tokenHash));
    },
    async writeUserSettings(userId, settings, expectedRevision) {
      const [result] = await db.update(mysqlUser).set({ settings, settingsRevision: expectedRevision + 1 })
        .where(and(eq(mysqlUser.id, userId), eq(mysqlUser.settingsRevision, expectedRevision)));
      return result.affectedRows === 1;
    },
  };
}
