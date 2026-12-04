import { Router } from "express";
import { readFile } from "@toonflow/file";
import { createHash } from "node:crypto";
import { z } from "zod";
import u from "@/utils";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";
import { requestIdentity } from "@/utils/multiTenant/runtime";
import { writeWorkspaceChunk } from "@/utils/workspace/upload";

const router = Router();
const chunkNumber = z.string().regex(/^(0|[1-9][0-9]{0,14})$/).transform(Number);
const writeQuery = z.object({
  directory: z.string().min(1).max(4096),
  path: z.string().max(4096),
  exclusive: z.enum(["true", "false"]).optional(),
  expectedRevision: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  encoding: z.enum(["utf-8", "utf-8-bom", "utf-16le", "utf-16be"]).optional(),
  uploadId: z.uuid().optional(),
  offset: chunkNumber.optional(),
  total: chunkNumber.optional(),
  uploadCancel: z.literal("true").optional(),
});

export default router.put("/", validateFields(writeQuery.shape, "query"), async (req, res) => {
  if (!req.is("application/octet-stream") || (req.body !== undefined && !Buffer.isBuffer(req.body))) {
    throw Object.assign(new Error("请发送文件原始内容"), { status: 400 });
  }
  const query = writeQuery.parse(req.query);
  const { directory, path } = await u.workspaceFile.resolveWorkspaceFile(req, query.directory, query.path);
  u.workspaceFile.protectWorkspaceRoot(directory, path);
  const release = u.workspaceFile.lockWorkspaceFiles([path]);
  let revision: string | undefined;
  try {
    let bytes = req.body ?? Buffer.alloc(0);
    if (query.uploadId !== undefined || query.offset !== undefined || query.total !== undefined || query.uploadCancel !== undefined) {
      if (!query.uploadId || query.offset === undefined || query.total === undefined
        || query.exclusive !== "true" || query.expectedRevision || query.encoding) {
        throw Object.assign(new Error("文件上传参数无效"), { status: 400 });
      }
      await writeWorkspaceChunk(path, requestIdentity(req)?.id ?? "", {
        id: query.uploadId,
        offset: query.offset,
        total: query.total,
        cancel: query.uploadCancel === "true",
      }, bytes);
      return res.json(success());
    }
    if (query.expectedRevision) {
      const previous = await readFile(path).catch(error => {
        if (error.code === "ENOENT") throw Object.assign(new Error("文件已被删除或移动，未覆盖磁盘内容"), { status: 409, code: "ESTALE" });
        throw error;
      });
      if (createHash("sha256").update(previous).digest("hex") !== query.expectedRevision) {
        throw Object.assign(new Error("文件已被其他编辑器修改，当前修改已保留，请重新载入磁盘版本或另存副本"), { status: 409, code: "ESTALE" });
      }
    }
    if (query.encoding && query.encoding !== "utf-8") {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      if (query.encoding === "utf-8-bom") bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text)]);
      else {
        const encoded = Buffer.from(text, "utf16le");
        if (query.encoding === "utf-16be") encoded.swap16();
        bytes = Buffer.concat([Buffer.from(req.query.encoding === "utf-16be" ? [0xfe, 0xff] : [0xff, 0xfe]), encoded]);
      }
    }
    await u.workspaceFile.writeWorkspaceFile(path, bytes, query.exclusive === "true");
    if (query.expectedRevision) revision = createHash("sha256").update(bytes).digest("hex");
  }
  finally { release(); }
  res.json(success(revision ? { revision } : undefined));
});
