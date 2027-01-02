import { once } from "node:events";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { text } from "node:stream/consumers";

import { expect, it } from "vitest";

import { createRequestGalaxyContext } from "../../apps/service/src/galaxy-connection.js";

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

it("sends a request refused with 429 again, unchanged, after the wait the server asks for", async () => {
  const got: { at: number; body: string; token: string | undefined }[] = [];
  await withGalaxy(
    async (req, res) => {
      got.push({ at: Date.now(), body: await text(req), token: req.headers.authorization });
      if (got.length === 1) res.writeHead(429, { "retry-after": "2" }).end("slow down");
      else res.writeHead(200, { "content-type": "application/json" }).end("{}");
    },
    async (client) => {
      const { response } = await client.POST("/api/histories", { body: { name: "Once" } as never });
      expect(response.status).toBe(200);
    },
  );
  expect(got).toHaveLength(2);
  expect(got[1]!.at - got[0]!.at).toBeGreaterThanOrEqual(1990);
  expect(got[0]!.body).toContain("Once");
  expect(got[1]).toMatchObject({ body: got[0]!.body, token: "Bearer test-token" });
});

it("passes the refusal on at once when the server asks for a longer wait than a call has", async () => {
  let requests = 0;
  await withGalaxy(
    (_req, res) => {
      requests++;
      res.writeHead(429, { "retry-after": "60" }).end("slow down");
    },
    async (client) => {
      const { response } = await client.GET("/api/version");
      expect(response.status).toBe(429);
    },
  );
  expect(requests).toBe(1);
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
