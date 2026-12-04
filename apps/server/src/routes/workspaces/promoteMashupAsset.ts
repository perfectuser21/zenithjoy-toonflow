import { readFile } from "@toonflow/file";
import { Router } from "express";
import { z } from "zod";
import u from "@/utils";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";

const input = z.strictObject({
  directory: z.string().min(1).max(4096),
  canvasPath: z.string().max(4096).regex(/\.json$/i),
  nodeId: z.string().min(1).max(255).regex(/^[\w-]+$/),
  path: z.string().max(4096).regex(/^assets\/[\w-]+\/[a-f\d-]{36}\.mp4$/),
});
const nodeSchema = z.object({
  id: z.string(),
  type: z.literal("remote-mashupNode"),
  data: z.object({
    mashup: z.object({
      batch: z.object({
        target: z.number().int().positive(),
        results: z.array(z.object({
          name: z.string().min(5).max(255).regex(/^[\p{L}\p{N}._-]+\.mp4$/u),
          url: z.string(),
          mimeType: z.literal("video/mp4"),
        }).nullable()),
      }),
    }),
  }),
});
const canvasSchema = z.object({ toonflowCanvas: z.literal(true), nodes: z.array(z.unknown()) });

export default Router().post("/", validateFields(input.shape), async (req, res) => {
  u.mcpControl.assertAppRequest(req);
  const { directory, canvasPath, nodeId, path } = input.parse(req.body);
  if (!path.startsWith(`assets/${nodeId}/`)) {
    throw Object.assign(new Error("只能转存当前混剪节点的成片"), { status: 400 });
  }
  const canvas = await u.workspaceFile.resolveWorkspaceFile(req, directory, canvasPath);
  const document = canvasSchema.safeParse(JSON.parse(await readFile(canvas.path, "utf8")));
  const node = document.success && document.data.nodes.find(item => item && typeof item === "object" && "id" in item && item.id === nodeId);
  const result = nodeSchema.safeParse(node);
  if (!result.success) throw Object.assign(new Error("找不到已保存的混剪成片"), { status: 404 });
  const { target, results } = result.data.data.mashup.batch;
  const output = results.slice(0, target).find(item => item?.url === path);
  if (!output) throw Object.assign(new Error("找不到已保存的混剪成片"), { status: 404 });
  res.json(success(await u.assets.promoteMashupAsset(canvas.directory, { name: output.name, path })));
});
