import { Router } from "express";
import { success } from "@/lib/responseFormat";
import { autoDlAccess } from "@/utils/media/autoDlAccess";
import { autoDlError, probeAutoDl } from "@/utils/media/autoDlH3";
import { z } from "zod";

const command = z.string().min(1).max(256);

export default Router().post("/", autoDlAccess, async (req, res) => {
  const value = command.safeParse(req.body?.command);
  if (!value.success) throw autoDlError("请粘贴 AutoDL SSH 命令");
  res.json(success(await probeAutoDl(value.data)));
});
