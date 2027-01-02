import { once } from "node:events";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { text } from "node:stream/consumers";

import { afterEach, expect, it, vi } from "vitest";

import { createRequestGalaxyContext } from "../../apps/service/src/galaxy-connection.js";

afterEach(() => vi.restoreAllMocks());

async function withGalaxy(
  answer: RequestListener,
  use: (client: ReturnType<typeof createRequestGalaxyContext>["client"]) => Promise<void>,
  signal = new AbortController().signal,
) {
  const galaxy = createServer(answer).listen(0, "127.0.0.1");
  await once(galaxy, "listening");
  const baseUrl = `http://127.0.0.1:${(galaxy.address() as AddressInfo).port}`;
  const site = { baseUrl, apiKey: "test-token", tokenType: "bearer" as const };
  try {
    await use(createRequestGalaxyContext(site, signal).client);
  } finally {
    galaxy.closeAllConnections();
    galaxy.close();
  }
}

it("sends a refused request again, unchanged, and waits longer each time", async () => {
  // As usegalaxy.org refuses: without saying how long to wait.
  const got: { at: number; body: string; token: string | undefined }[] = [];
  await withGalaxy(
    async (req, res) => {
      got.push({ at: Date.now(), body: await text(req), token: req.headers.authorization });
      if (got.length < 3) res.writeHead(429).end("slow down");
      else res.writeHead(200, { "content-type": "application/json" }).end("{}");
    },
    async (client) => {
      const { response } = await client.POST("/api/histories", { body: { name: "Once" } as never });
      expect(response.status).toBe(200);
    },
  );
  expect(got).toHaveLength(3);
  expect(got[1]!.at - got[0]!.at).toBeGreaterThanOrEqual(990);
  expect(got[2]!.at - got[1]!.at).toBeGreaterThanOrEqual(1990);
  expect(got[0]!.body).toContain("Once");
  for (const again of got.slice(1))
    expect(again).toMatchObject({ body: got[0]!.body, token: "Bearer test-token" });
});

it("waits as long as the server asks, but 20 seconds at most for all requests of a call", async () => {
  vi.spyOn(Math, "random").mockReturnValue(0);
  const waits = ["2", undefined, "19"];
  const got: number[] = [];
  await withGalaxy(
    (_req, res) => {
      got.push(Date.now());
      const wait = waits.shift();
      if (wait) res.writeHead(429, { "retry-after": wait }).end("slow down");
      else res.writeHead(200, { "content-type": "application/json" }).end("{}");
    },
    async (client) => {
      expect((await client.GET("/api/version")).response.status).toBe(200);
      expect((await client.GET("/api/version")).response.status).toBe(429);
    },
  );
  expect(got).toHaveLength(3);
  expect(got[1]! - got[0]!).toBeGreaterThanOrEqual(1990);
});

it("stops waiting when the caller leaves", async () => {
  const caller = new AbortController();
  let requests = 0;
  await withGalaxy(
    (_req, res) => {
      requests++;
      res.writeHead(429).end("slow down");
      setTimeout(() => caller.abort(), 100);
    },
    async (client) => {
      await expect(client.GET("/api/version")).rejects.toThrow();
      await new Promise((resolve) => setTimeout(resolve, 1600));
    },
    caller.signal,
  );
  expect(requests).toBe(1);
});
