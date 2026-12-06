export async function getContentRevision(content: ArrayBuffer) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", content));
  return Array.from(digest, value => value.toString(16).padStart(2, "0")).join("");
}
