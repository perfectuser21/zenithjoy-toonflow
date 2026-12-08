import { Router } from "express";
import { success } from "@/lib/responseFormat";
import { autoDlAccess } from "@/utils/media/autoDlAccess";
import { autoDlError, connectAutoDl } from "@/utils/media/autoDlH3";
import { requestIdentity } from "@/utils/multiTenant/runtime";
import { z } from "zod";
import { getAppOrigin } from "@/utils/mcp/control";

const command = z.string().min(1).max(256);
const login = z.object({
  command,
  fingerprint: z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/),
  password: z.string().min(1).max(512),
});

export default Router().post("/", autoDlAccess, async (req, res) => {
  const origin = getAppOrigin(req);
  if (!origin.startsWith("https://")) throw autoDlError("请通过 HTTPS 画布页面输入 SSH 密码", 403);
  const value = login.safeParse(req.body);
  if (req.body && typeof req.body === "object") delete req.body.password;
  if (!value.success) throw autoDlError("请检查 SSH 命令、主机指纹和密码");
  const connection = connectAutoDl(requestIdentity(req)!.id, value.data.command, value.data.fingerprint, value.data.password);
  value.data.password = "";
  res.json(success(await connection));
});
