import { Router } from "express";
import { validationOptions } from "@/lib/i18n";
import { success } from "@/lib/responseFormat";
import { assertAppRequest } from "@/utils/mcp/control";
import { renderScriptMashup, scriptMashupSchema } from "@/utils/media/scriptMashup";
import { authenticateWeb } from "@/utils/multiTenant";
import { requestIdentity } from "@/utils/multiTenant/runtime";
import { resolveWorkspace } from "@/utils/workspace";

export default Router().post("/", async (req, res) => {
  assertAppRequest(req);
  const { directory, segments } = scriptMashupSchema.parse(req.body, validationOptions());
  const cwd = await resolveWorkspace(req, directory);
  const owner = requestIdentity(req);
  const controller = new AbortController();
  const cancel = () => controller.abort();
  res.once("close", cancel);
  if (req.aborted || res.destroyed) cancel();

  const authorize = async () => {
    const current = owner && res.locals.multiTenantWeb ? await authenticateWeb(req) : owner;
    if (current?.id !== owner?.id || current?.role !== owner?.role || await resolveWorkspace(req, directory) !== cwd) {
      throw Object.assign(new Error("账号或工作区权限已变化"), { status: 403 });
    }
  };

  try {
    const result = await renderScriptMashup(cwd, segments, controller.signal, authorize);
    if (!res.destroyed) res.set("Cache-Control", "no-store").json(success(result));
  } finally { res.off("close", cancel); }
});
