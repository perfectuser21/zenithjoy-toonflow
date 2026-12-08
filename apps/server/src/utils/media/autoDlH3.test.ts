import { describe, expect, test } from "bun:test";
import { parseAutoDlSsh, h3Graph } from "./autoDlH3";

describe("AutoDL H3", () => {
  test("reads the console command and permits changing the mapped port", () => {
    expect(parseAutoDlSsh("ssh -p 27700 root@connect.westd.seetacloud.com")).toEqual({
      host: "connect.westd.seetacloud.com", port: 27700, username: "root",
    });
    expect(parseAutoDlSsh("ssh root@connect.westd.seetacloud.com -p 31099")?.port).toBe(31099);
  });
  test("rejects arbitrary hosts and SSH options", () => {
    for (const value of [
      "ssh root@127.0.0.1", "ssh -p 0 root@connect.westd.seetacloud.com",
      "ssh root@connect.westd.seetacloud.com.evil.example", "ssh -J other root@connect.westd.seetacloud.com",
      "ssh root@connect.westd.seetacloud.com ls",
    ]) expect(() => parseAutoDlSsh(value)).toThrow();
  });
  test("submits a bounded H3 workflow with the uploaded image and requested aspect", () => {
    const graph = h3Graph("shot", "reference.png", "9:16", 5, "toonflow-test");
    expect(graph["104"].inputs.image).toBe("reference.png");
    expect(graph["108"].inputs.width).toBe(480);
    expect(graph["108"].inputs.height).toBe(848);
    expect(graph["108"].inputs.length).toBe(124);
    expect(graph["124"].inputs.filename_prefix).toBe("toonflow-test");
  });
});

test("verifies the host key before asking an SSH server to authenticate", async () => {
  const { Server, utils } = await import("ssh2");
  const { openVerifiedSsh } = await import("./autoDlH3");
  const password = crypto.randomUUID();
  let authRequests = 0;
  const server = new Server({ hostKeys: [utils.generateKeyPairSync("ed25519").private] }, client => {
    client.on("error", () => {});
    client.on("authentication", context => {
      authRequests++;
      if (context.method === "password" && context.username === "root" && context.password === password) context.accept();
      else context.reject(["password"]);
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const bound = server.address();
  if (!bound || typeof bound === "string") throw new Error("Missing SSH test server address");
  const endpoint = { host: "connect.westd.seetacloud.com", port: bound.port, username: "root" };
  try {
    const { fingerprint } = await openVerifiedSsh(bound.address, endpoint);
    expect(fingerprint).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
    expect(authRequests).toBe(0);
    await expect(openVerifiedSsh(bound.address, endpoint, "SHA256:" + "A".repeat(43), password)).rejects.toThrow("指纹已变化");
    expect(authRequests).toBe(0);
    await expect(openVerifiedSsh(bound.address, endpoint, fingerprint, "wrong")).rejects.toThrow("认证失败");
    const session = await openVerifiedSsh(bound.address, endpoint, fingerprint, password);
    expect(session.client).toBeDefined();
    session.client?.destroy();
    expect(authRequests).toBe(2);
  } finally { server.close(); }
});
