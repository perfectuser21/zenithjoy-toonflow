import { dirname } from "node:path";
import type { Request } from "express";
import { openDatabase, type MaterialRecord, type MashupRunRecord } from "@toonflow/multi-tenant-db";
import conf from "@/utils/conf";
import { requestIdentity } from "./runtime";

let database: ReturnType<typeof openDatabase> | undefined;

function ownerId(req: Request) {
  const user = requestIdentity(req);
  if (!user || user.role !== "user") throw Object.assign(new Error("请使用客户账号访问混剪素材"), { status: 403 });
  return user.id;
}

async function withDatabase<T>(operation: (database: NonNullable<Awaited<ReturnType<typeof openDatabase>>>) => Promise<T>) {
  database ??= openDatabase(dirname(conf.path)).then(async current => {
    await current?.initializeMashupMaterials();
    return current;
  });
  let current: Awaited<ReturnType<typeof openDatabase>>;
  try {
    current = await database;
  } catch (error) {
    database = undefined;
    throw error;
  }
  if (!current) {
    database = undefined;
    throw Object.assign(new Error("多租户数据源尚未初始化"), { status: 503 });
  }
  return operation(current);
}

export function saveMaterial(req: Request, input: Omit<MaterialRecord, "ownerId">) {
  return withDatabase(async database => {
    if (!await database.writeMaterial({ ...input, ownerId: ownerId(req) })) {
      throw Object.assign(new Error("素材属于其他租户"), { status: 403 });
    }
    return { id: input.id };
  });
}

export function createMashupRun(req: Request, input: Omit<MashupRunRecord, "ownerId">) {
  return withDatabase(async database => {
    const owner = ownerId(req);
    const result = await database.createMashupRun({ ...input, ownerId: owner });
    if (result === "invalidMaterialScope") throw Object.assign(new Error("选材范围包含当前租户无权访问的素材"), { status: 403 });
    if (result === "duplicate") throw Object.assign(new Error("混剪任务已存在"), { status: 409 });
    return database.getMashupRun(owner, input.id);
  });
}

export function listMashupCandidates(req: Request, runId: string, query: string, limit: number) {
  return withDatabase(async database => {
    const owner = ownerId(req);
    const run = await database.getMashupRun(owner, runId);
    if (!run) throw Object.assign(new Error("混剪任务不存在"), { status: 404 });
    return database.listMashupCandidates(owner, runId, query, limit);
  });
}

export function getSelectedMashupClips(req: Request, runId: string) {
  return withDatabase(async database => {
    const owner = ownerId(req);
    const run = await database.getMashupRun(owner, runId);
    if (!run) throw Object.assign(new Error("混剪任务不存在"), { status: 404 });
    const selected = run.selectedMaterialIds;
    if (!selected?.length || selected.length > 96) {
      throw Object.assign(new Error("请选择 1 到 96 个已识别的产品片段"), { status: 422 });
    }
    const rows = await database.listMashupCandidates(owner, runId, "", selected.length);
    if (rows.length !== selected.length) {
      throw Object.assign(new Error("部分选中的片段还未完成识别"), { status: 409 });
    }
    return rows;
  });
}

export function listProductClips(req: Request, workspaceScope: string, productId: string, limit: number) {
  return withDatabase(database => database.listProductClips({ ownerId: ownerId(req), workspaceScope, productId }, limit));
}
