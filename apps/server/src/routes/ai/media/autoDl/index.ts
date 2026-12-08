import { Router } from "express";
import { success } from "@/lib/responseFormat";
import { autoDlAccess } from "@/utils/media/autoDlAccess";
import { autoDlStatus } from "@/utils/media/autoDlH3";
import { requestIdentity } from "@/utils/multiTenant/runtime";

export default Router().get("/", autoDlAccess, (req, res) => {
  res.json(success(autoDlStatus(requestIdentity(req)!.id)));
});
