declare module "ssh2" {
  import type { EventEmitter } from "node:events";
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
}
