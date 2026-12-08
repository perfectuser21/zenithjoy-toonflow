declare module "ssh2" {
  import type { EventEmitter } from "node:events";
  import type { AddressInfo } from "node:net";
  import type { Duplex, Readable } from "node:stream";

  type PasswordAuth = { type: "password"; username: string; password: string };
  type ClientConfig = {
    host: string;
    port: number;
    username: string;
    readyTimeout: number;
    keepaliveInterval: number;
    keepaliveCountMax: number;
    hostVerifier(key: Buffer): boolean;
    authHandler(methods: string[] | null, partial: boolean | null, next: (method: PasswordAuth) => void): void;
  };

  export class Client extends EventEmitter {
    connect(config: ClientConfig): this;
    end(): this;
    destroy(): this;
    exec(command: string, callback: (error: Error | undefined, stream: Duplex & { stderr: Readable }) => void): this;
    forwardOut(sourceHost: string, sourcePort: number, targetHost: string, targetPort: number,
      callback: (error: Error | undefined, stream: Duplex) => void): this;
  }

  type AuthContext = { method: string; username: string; password?: string; accept(): void; reject(methods?: string[]): void };
  type ServerClient = EventEmitter & { on(event: "authentication", listener: (context: AuthContext) => void): ServerClient };
  export class Server extends EventEmitter {
    constructor(config: { hostKeys: string[] }, listener: (client: ServerClient) => void);
    address(): AddressInfo | string | null;
    close(): this;
    listen(port: number, host: string, callback: () => void): this;
  }

  export const utils: { generateKeyPairSync(type: "ed25519"): { private: string; public: string } };
}
