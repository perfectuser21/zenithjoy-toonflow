import { z } from "@toonflow/nodes-scaffold/runtime";

export const enrollmentSchema = z.discriminatedUnion("state", [
  z.object({ state: z.enum(["available", "unavailable"]), id: z.never().optional() }),
  z.object({ state: z.enum(["reserved", "submitting", "ready", "failed", "revoked"]), id: z.uuid() }),
]);

export async function cloneRequest<T>(path: string, body: unknown, schema: z.ZodType<T>, signal: AbortSignal): Promise<T> {
  const response = await fetch("/api/ai/media/voiceClone/" + path, {
    method: "POST", signal,
    headers: { "Content-Type": "application/json", "x-toonflow-workspace": "1" },
    body: JSON.stringify(body),
  });
  const envelope = z.object({ data: schema.optional(), message: z.string().optional() }).safeParse(await response.json());
  if (!response.ok || !envelope.success || envelope.data.data === undefined) {
    throw new Error(envelope.success && envelope.data.message || "无法使用授权克隆音色");
  }
  return envelope.data.data;
}
