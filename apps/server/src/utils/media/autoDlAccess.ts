import type { RequestHandler } from "express";
import { canUseAutoDl, requestIdentity } from "@/utils/multiTenant/runtime";

export const autoDlAccess: RequestHandler = (req, res, next) => {
  res.set("Cache-Control", "no-store");
  if (!canUseAutoDl(requestIdentity(req))) { res.status(404).end(); return; }
  if (req.method !== "GET" && !req.is("application/json")) { res.status(415).end(); return; }
  next();
};
