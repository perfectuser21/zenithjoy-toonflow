export type AutoDlStatus = { connected: false } | { connected: true; host: string; port: number; gpu: string; busy: boolean };

export async function requestAutoDl<T>(path: string, body?: object, signal?: AbortSignal): Promise<T> {
  const response = await fetch("/api/ai/media/autodl" + path, {
    method: body ? "POST" : "GET",
    headers: { "x-toonflow-workspace": "1", ...(body && { "Content-Type": "application/json" }) },
    body: body && JSON.stringify(body),
    cache: "no-store",
    signal,
  });
  const result = await response.json().catch(() => undefined);
  if (!response.ok || !result || result.code !== 200) throw new Error(result?.message || "当前画布无法连接 AutoDL");
  return result.data as T;
}
