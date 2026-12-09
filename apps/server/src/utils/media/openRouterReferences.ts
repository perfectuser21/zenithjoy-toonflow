import { randomBytes } from "node:crypto";
import type { RequestHandler } from "express";

const referencePath = "/api/ai/media/openRouterReference";
const maxActiveBytes = 256 * 1024 * 1024;
const lifetimeMs = 30 * 60 * 1000;
const references = new Map<string, { bytes: Buffer; mimeType: string }>();
let activeBytes = 0;

function publicOrigin() {
  const url = URL.parse(process.env.TOONFLOW_OPENROUTER_MEDIA_ORIGIN ?? "");
  if (url?.protocol === "https:" && !url.username && !url.password && url.href === url.origin + "/") return url.origin;
}

export function canDeliverOpenRouterReferences() {
  return publicOrigin() !== undefined;
}

export function publishOpenRouterReference(input: Extract<MediaInput, { type: "base64" }>) {
  const origin = publicOrigin();
  if (!origin) throw Object.assign(new Error("OpenRouter HTTPS 参考素材入口尚未配置"), { status: 503 });
  const bytes = Buffer.from(input.data, "base64");
  if (activeBytes + bytes.byteLength > maxActiveBytes) {
    throw Object.assign(new Error("OpenRouter 参考素材暂存已满，请稍后重试"), { status: 503 });
  }
  const token = randomBytes(32).toString("base64url");
  references.set(token, { bytes, mimeType: input.mimeType });
  activeBytes += bytes.byteLength;
  setTimeout(() => {
    if (references.delete(token)) activeBytes -= bytes.byteLength;
  }, lifetimeMs).unref();
  return { type: "url" as const, url: `${origin}${referencePath}/${token}`, mimeType: input.mimeType, name: input.name };
}

export const openRouterReferenceGetPath = referencePath + "/:token";

export const readOpenRouterReference: RequestHandler = (req, res) => {
  res.set("Cache-Control", "private, no-store").set("X-Content-Type-Options", "nosniff");
  const token = req.params.token;
  const entry = typeof token === "string" && /^[a-zA-Z0-9_-]{43}$/.test(token) ? references.get(token) : undefined;
  if (!canDeliverOpenRouterReferences() || !entry) { res.sendStatus(404); return; }
  const { bytes, mimeType } = entry;
  res.set("Accept-Ranges", "bytes").type(mimeType);
  const range = req.range(bytes.length);
  if (range === -1) {
    res.set("Content-Range", `bytes */${bytes.length}`).sendStatus(416);
    return;
  }
  if (Array.isArray(range) && range.type === "bytes" && range.length === 1) {
    const { start, end } = range[0]!;
    res.status(206).set("Content-Range", `bytes ${start}-${end}/${bytes.length}`).send(bytes.subarray(start, end + 1));
    return;
  }
  res.send(bytes);
};
