import { constants, createReadStream, link, lstat, mkdir, open, realpath, unlink, writeAtomic } from "@toonflow/file";
import { createHash } from "node:crypto";
import { dirname, relative, resolve, sep } from "node:path";
import { getRuntimePlatform } from "@/lib/platform";
import conf from "@/utils/conf";
import { isWithin } from "@/utils/workspace/files";
import { projectQuotaRoot } from "@/utils/workspace/projectQuota";
import { withSharedAssetVolumeQuota, withWorkspaceQuota } from "@/utils/workspace/quota";

const chunkBytes = 16 * 1024 * 1024;
const mib = 1024 * 1024;
const maxActiveReceipts = 1024;
const maxActiveUploads = 8;
const slotsPerDirectory = 2;
const uploadIdleMs = 10 * 60 * 1000;
const ownerPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

type UploadScope =
  | { kind: "project"; directory: string }
  | { kind: "legacy"; directory: string }
  | { kind: "shared"; directory: string };

type Transfer = { actor: string; target: string; total: number };
type ChunkReceipt = { offset: number; digest: string };

type Upload = Transfer & {
  temporary: string;
  written: number;
  lastChunk?: ChunkReceipt;
  cleaning?: boolean;
  timer?: ReturnType<typeof setTimeout>;
};

type UploadReceipt = Transfer & { lastChunk: ChunkReceipt; expires: number; identity: string };

type Chunk = {
  id: string;
  offset: number;
  total: number;
  cancel: boolean;
};

const uploads = new Map<string, Upload>();
const receipts = new Map<string, UploadReceipt>();

function targetIdentity(info: Awaited<ReturnType<typeof lstat>> | undefined) {
  return info?.isFile() ? `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}` : undefined;
}

function targetInfo(path: string) {
  return lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
}

function getReceipt(id: string) {
  const receipt = receipts.get(id);
  if (receipt && receipt.expires > Date.now()) return receipt;
  receipts.delete(id);
}

function rememberReceipt(id: string, receipt: UploadReceipt) {
  receipts.set(id, receipt);
  if (receipts.size > maxActiveReceipts) {
    const oldest = receipts.keys().next().value;
    if (oldest) receipts.delete(oldest);
  }
}

async function getUploadScope(target: string): Promise<UploadScope> {
  const data = await realpath(dirname(conf.path));
  const quotaRoot = projectQuotaRoot();
  const projectWorkspaces = quotaRoot && resolve(quotaRoot, "quotaWorkspaces");
  if (projectWorkspaces && isWithin(projectWorkspaces, target)) {
    const [owner, section] = relative(projectWorkspaces, target).split(sep);
    if (!owner || !ownerPattern.test(owner) || section !== "workspace") {
      throw Object.assign(new Error("工作区目录无效"), { status: 403 });
    }
    const directory = resolve(projectWorkspaces, owner, "private");
    if (await realpath(directory) !== directory) {
      throw Object.assign(new Error("工作区目录无效"), { status: 403 });
    }
    return { kind: "project", directory: resolve(directory, "workspaceUploads") };
  }
  const legacyWorkspaces = resolve(data, "multiTenant", "workspaces");
  const directory = resolve(data, "workspaceUploads");
  if (isWithin(directory, target)) throw Object.assign(new Error("工作区目录无效"), { status: 403 });
  return {
    kind: isWithin(legacyWorkspaces, target) ? "legacy" : "shared",
    directory,
  };
}

async function ensureStagingDirectory(directory: string) {
  try { await mkdir(directory, { mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }

  const info = await lstat(directory);
  if (!info.isDirectory() || await realpath(directory) !== directory) {
    throw Object.assign(new Error("上传暂存目录无效"), { status: 403 });
  }
}

async function unlinkStage(path: string) {
  await unlink(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
}

function rejectUploadConflict() {
  return Object.assign(new Error("文件上传状态已变化，请重新上传"), { status: 409 });
}

function uploadCapacityReached() {
  return Object.assign(new Error("当前有较多文件正在上传，请稍后重试"), { status: 429, code: "EUPLOADCAPACITY" });
}

async function discardUpload(id: string, upload: Upload) {
  if (upload.cleaning) return;
  upload.cleaning = true;
  clearTimeout(upload.timer);
  try { await unlinkStage(upload.temporary); }
  catch (error) { console.warn("清理上传临时文件失败", error); }
  finally { uploads.delete(id); }
}

function allocateUpload(id: string, actor: string, target: string, total: number, directory: string) {
  if (uploads.has(id)) throw rejectUploadConflict();
  const active = [...uploads.values()];
  if (active.length >= maxActiveUploads || active.some(upload => upload.target === target)) {
    throw uploadCapacityReached();
  }
  for (let slot = 0; slot < slotsPerDirectory; slot++) {
    const temporary = resolve(directory, `upload${slot}.part`);
    if (active.some(upload => upload.temporary === temporary)) continue;
    const upload: Upload = { actor, target, temporary, total, written: 0 };
    uploads.set(id, upload);
    return upload;
  }
  throw uploadCapacityReached();
}

export async function writeWorkspaceChunk(target: string, actor: string, chunk: Chunk, bytes: Buffer) {
  const maxSize = /\.(mp4|mov|m4v)$/i.test(target) ? 512 : 200;
  if (chunk.total > maxSize * mib) {
    throw Object.assign(new Error(`文件超过工作区单文件 ${maxSize} MB 限制`), { status: 413 });
  }
  if (bytes.length > chunkBytes) throw Object.assign(new Error("单次上传数据不能超过 16 MB"), { status: 413 });
  if (chunk.total === 0 || (chunk.cancel ? bytes.length !== 0 : bytes.length === 0 || chunk.offset + bytes.length > chunk.total)) {
    throw Object.assign(new Error("文件上传参数无效"), { status: 400 });
  }

  let upload = uploads.get(chunk.id);
  const receipt = getReceipt(chunk.id);
  const transfer = upload ?? receipt;
  if (upload?.cleaning || (transfer && (transfer.actor !== actor || transfer.target !== target || transfer.total !== chunk.total))) {
    throw rejectUploadConflict();
  }
  if (chunk.cancel) {
    if (upload) await discardUpload(chunk.id, upload);
    return;
  }
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (receipt) {
    if (receipt.lastChunk.offset !== chunk.offset || receipt.lastChunk.digest !== digest
      || receipt.identity !== targetIdentity(await targetInfo(target))) throw rejectUploadConflict();
    return;
  }
  if (chunk.offset !== (upload?.written ?? 0)) {
    if (upload?.lastChunk?.offset === chunk.offset && upload.lastChunk.digest === digest) return;
    throw rejectUploadConflict();
  }
  clearTimeout(upload?.timer);
  const first = !upload;
  try {
    if (await targetInfo(target)) throw Object.assign(new Error("已存在同名文件或目录"), { code: "EEXIST" });

    const scope = await getUploadScope(target);
    if (first) {
      await ensureStagingDirectory(scope.directory);
      upload = allocateUpload(chunk.id, actor, target, chunk.total, scope.directory);
      // 槽位固定，进程退出后遗留的临时文件可在下一次使用时清除。
      await unlinkStage(upload.temporary);
    }
    if (!upload || dirname(upload.temporary) !== scope.directory) throw rejectUploadConflict();
    const active = upload;
    const temporary = upload.temporary;
    const append = async () => {
      const handle = await open(temporary, first ? "wx" : constants.O_WRONLY | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0), 0o600);
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.nlink !== 1 || info.size !== chunk.offset) throw rejectUploadConflict();
        await handle.writeFile(bytes);
        if ((await handle.stat()).size !== chunk.offset + bytes.length) throw rejectUploadConflict();
      } finally { await handle.close(); }
      if (chunk.offset + bytes.length === chunk.total) {
        await link(temporary, target).catch(async (error: NodeJS.ErrnoException) => {
          if (scope.kind !== "shared" || !["EXDEV", "ENOTSUP", "EOPNOTSUPP", "EPERM"].includes(error.code ?? "")) throw error;
          // 独立模式允许项目放在另一个磁盘，沿用普通保存的独占原子提交。
          await writeAtomic(target, createReadStream(temporary), { exclusive: true });
        });
        const identity = targetIdentity(await targetInfo(target));
        if (!identity) throw rejectUploadConflict();
        rememberReceipt(chunk.id, { actor, target, total: chunk.total, lastChunk: { offset: chunk.offset, digest }, identity, expires: Date.now() + uploadIdleMs });
        await discardUpload(chunk.id, active);
      }
    };
    if (scope.kind === "project") {
      await withWorkspaceQuota(temporary, first ? chunk.total : bytes.length, false, append);
    } else if (scope.kind === "legacy") {
      await withWorkspaceQuota(target, chunk.total, false, append);
    } else {
      const { local, mobile } = getRuntimePlatform();
      if (local || mobile) await append();
      else await withSharedAssetVolumeQuota(() => Promise.resolve(scope.directory), first ? chunk.total : bytes.length, append);
    }
  } catch (error) {
    if (upload) await discardUpload(chunk.id, upload);
    throw error;
  }

  upload.written += bytes.length;
  upload.lastChunk = { offset: chunk.offset, digest };
  if (upload.written < upload.total) {
    const incomplete = upload;
    upload.timer = setTimeout(() => { void discardUpload(chunk.id, incomplete); }, uploadIdleMs);
    upload.timer.unref();
  }
}
