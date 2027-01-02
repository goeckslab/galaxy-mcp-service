// The two programs as they are started in production: how long they keep a connection, and how they stop.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, request, Agent, type IncomingMessage } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

import { config, useBroker } from "./harness.js";

useBroker();

const freePort = async () => {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return String(port);
};

const brokerSettings = (port: string) => ({
  BROKER_ISSUER: `http://127.0.0.1:${port}`,
  BROKER_RESOURCE: config.resource,
  BROKER_DATABASE_URL: config.databaseUrl,
  BROKER_ENCRYPTION_KEY: config.encryptionKey.toString("base64"),
  BROKER_COOKIE_KEYS_JSON: JSON.stringify(config.cookieKeys),
  BROKER_JWKS_JSON: JSON.stringify(config.jwks),
  BROKER_CLIENTS_JSON: JSON.stringify(config.clients),
  BROKER_RESOURCE_CLIENT_ID: config.resourceClientId,
  BROKER_RESOURCE_CLIENT_SECRET: config.resourceClientSecret,
  GALAXY_INSTANCES_JSON: JSON.stringify(config.instances),
  BROKER_ALLOW_LOOPBACK: "1",
});

it.each([
  [
    "service",
    "/mcp",
    "application/json",
    '{"jsonrpc":"2.0","id":1,"method":"ping"}',
    "text/event-stream",
  ],
  [
    "broker",
    "/token",
    "application/x-www-form-urlencoded",
    "grant_type=refresh_token",
    "application/json",
  ],
])(
  "keeps a connection to the %s longer than the proxy does, and stops once its last call is answered",
  async (app, path, type, body, answerType) => {
    const port = await freePort();
    const child = spawn(
      process.execPath,
      [
        "--import",
        "tsx",
        fileURLToPath(new URL(`../../apps/${app}/src/index.ts`, import.meta.url)),
      ],
      {
        env: {
          PATH: process.env.PATH,
          HOST: "127.0.0.1",
          PORT: port,
          ...(app === "broker" && brokerSettings(port)),
        },
      },
    );
    const exited = once(child, "exit");
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    try {
      await once(child.stdout, "data");
      const start = (sent: string, accept = "application/json, text/event-stream") => {
        const call = request({
          host: "127.0.0.1",
          port,
          path,
          method: "POST",
          agent,
          headers: {
            "content-type": type,
            "content-length": body.length,
            accept,
          },
        });
        call.write(sent);
        return { call, answer: once(call, "response") as Promise<[IncomingMessage]> };
      };
      // Without event streams, whose answer does not name the time limit.
      const whole = start(body, "application/json");
      whole.call.end();
      const [first] = await whole.answer;
      await once(first.resume(), "end");
      // Caddy keeps an idle connection to these programs for two minutes.
      const kept = /timeout=(\d+)/.exec(String(first.headers["keep-alive"]))?.[1];
      expect(Number(kept)).toBeGreaterThan(120);

      // The proxy opens more connections than it uses.
      const unused = connect(Number(port), "127.0.0.1");
      await once(unused, "connect");
      unused.resume();

      // A call still arriving when the program is told to stop.
      const last = start(body.slice(0, 10));
      await sleep(300);
      child.kill("SIGTERM");
      await sleep(300);
      last.call.end(body.slice(10));
      const [answered] = await last.answer;
      expect(answered.headers["content-type"]).toContain(answerType);
      await once(answered.resume(), "end");
      // The proxy's next call on the same connection must not be taken on.
      const next = start(body);
      next.call.end();
      await expect(next.answer).rejects.toThrow();
      expect(await Promise.race([exited, sleep(5000)])).toEqual([0, null]);
    } finally {
      agent.destroy();
      child.kill("SIGKILL");
      await exited;
    }
  },
  20_000,
);
