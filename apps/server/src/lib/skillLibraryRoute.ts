import { Router } from "express";
import type { ZodType } from "zod";
import { skillLibraryForWorkspace } from "@/agent/skills/library";
import { error, success } from "@/lib/responseFormat";
import { requestIdentity } from "@/utils/multiTenant/runtime";
import { canManageWorkspaceSkills, canUseWorkspaceAgent } from "@/utils/multiTenant/workspaceAgentAccess";
import { resolveWorkspace } from "@/utils/workspace";

type Library = Awaited<ReturnType<typeof skillLibraryForWorkspace>>;

export function skillLibraryRoute<Input extends { directory: string }>(schema: ZodType<Input>, execute: (library: Library, input: Input) => Promise<unknown>) {
  return Router().post("/", async (req, res) => {
    const actor = requestIdentity(req);
    if (actor?.role !== "user" || !canUseWorkspaceAgent(actor)) {
      return res.status(403).json(error("当前账号尚未开放 Skill 库", null, 403));
    }
    const input = schema.parse(req.body);
    const cwd = await resolveWorkspace(req, input.directory);
    const library = await skillLibraryForWorkspace(cwd, actor.id, canManageWorkspaceSkills(actor));
    res.set("Cache-Control", "no-store").json(success(await execute(library, input)));
  });
}
