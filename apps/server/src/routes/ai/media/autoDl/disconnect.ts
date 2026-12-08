import { Router } from "express";
import { success } from "@/lib/responseFormat";
import { autoDlAccess } from "@/utils/media/autoDlAccess";
import { autoDlStatus, disconnectAutoDl } from "@/utils/media/autoDlH3";
import { requestIdentity } from "@/utils/multiTenant/runtime";

export default Router().post("/", autoDlAccess, (req, res) => {
  const owner = requestIdentity(req)!.id;
  disconnectAutoDl(owner);
  res.json(success(autoDlStatus(owner)));
});
