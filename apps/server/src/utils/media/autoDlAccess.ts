import type { RequestHandler } from "express";
import { requestIdentity } from "@/utils/multiTenant/runtime";

export const autoDlAccess: RequestHandler = (req, res, next) => {
  const user = requestIdentity(req);
  const enabled = process.env.TOONFLOW_AUTODL_H3 === "1";
  const permitted = user && (user.role === "admin" || user.id === process.env.TOONFLOW_AUTODL_H3_OPERATOR_ID);
  res.set("Cache-Control", "no-store");
  if (!enabled || !permitted) { res.status(404).end(); return; }
  if (req.method !== "GET" && !req.is("application/json")) { res.status(415).end(); return; }
  next();
};
