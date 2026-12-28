import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  authenticatedGalaxies,
  createRequestGalaxyContext,
  currentConnection,
} from "../../apps/service/src/galaxy-connection.js";
import { otherReply } from "../helpers/galaxy-reply.js";

afterEach(() => vi.restoreAllMocks());

async function listen(server: Server): Promise<string> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
}

describe("request-scoped Galaxy connection", () => {
  it.each(["MCP", "HTTP request", "deadline"])(
    "cancels an in-flight fetch on %s cancellation",
    async (source) => {
      const mcp = new AbortController();
      const http = new AbortController();
      const deadline = new AbortController();
      const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
      let dispatched!: () => void;
      const entered = new Promise<void>((resolve) => {
        dispatched = resolve;
      });
      const fetchImpl: typeof fetch = (input, init) => {
        const request = new Request(input, init);
        expect(request.redirect).toBe("error");
        expect(request.headers.get("x-api-key")).toBe("fixture-key");
        dispatched();
        return new Promise<Response>((_resolve, reject) => {
          request.signal.addEventListener("abort", () => reject(request.signal.reason), {
            once: true,
          });
        });
      };
      const galaxy = createRequestGalaxyContext(
        { baseUrl: "https://galaxy.example.test", apiKey: "fixture-key", fetchImpl },
        mcp.signal,
      );
      const pending = galaxy.client.GET("/api/histories", {
        signal: http.signal,
        redirect: "follow",
      });
      await entered;
      expect(timeout).toHaveBeenCalledWith(60_000);
      expect(galaxy.poll.timeoutMs).toBeGreaterThan(60_000);
      const controller = source === "MCP" ? mcp : source === "HTTP request" ? http : deadline;
      const reason = new DOMException(
        source,
        source === "deadline" ? "TimeoutError" : "AbortError",
      );
      controller.abort(reason);
      await expect(pending).rejects.toBe(reason);
    },
  );

  it("starts a fresh HTTP deadline on each poll and refuses already-cancelled dispatch", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => otherReply([]));
    const controller = new AbortController();
    const galaxy = createRequestGalaxyContext(
      { baseUrl: "https://galaxy.example.test", apiKey: "fixture-key", fetchImpl },
      controller.signal,
    );
    await galaxy.client.GET("/api/histories");
    await galaxy.client.GET("/api/histories");
    expect(timeout).toHaveBeenCalledTimes(2);
    expect(timeout.mock.results[0]?.value).not.toBe(timeout.mock.results[1]?.value);
    controller.abort();
    await expect(galaxy.client.GET("/api/histories")).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("never forwards the API key to a cross-origin redirect destination", async () => {
    let destinationRequests = 0;
    const destination = createServer((_req, res) => {
      destinationRequests += 1;
      res.writeHead(200, { "content-type": "application/json" }).end("[]");
    });
    const destinationUrl = await listen(destination);
    let receivedApiKey: string | string[] | undefined;
    const redirect = createServer((req, res) => {
      receivedApiKey = req.headers["x-api-key"];
      res.writeHead(302, { location: destinationUrl }).end();
    });
    const baseUrl = await listen(redirect);
    try {
      const galaxy = createRequestGalaxyContext(
        { baseUrl, apiKey: "fixture-key" },
        new AbortController().signal,
      );
      await expect(galaxy.client.GET("/api/histories", { redirect: "follow" })).rejects.toThrow();
      expect(receivedApiKey).toBe("fixture-key");
      expect(destinationRequests).toBe(0);
    } finally {
      await Promise.all([close(redirect), close(destination)]);
    }
  });
});

describe("access for work after the reply", () => {
  const signIn = (subject: string, expiresIn: number, sites: Record<string, string>) => ({
    token: `t-${Math.random()}`,
    clientId: "claude",
    scopes: ["galaxy:full"],
    expiresAt: Math.floor(Date.now() / 1000) + expiresIn,
    extra: {
      subject,
      galaxies: Object.entries(sites).map(([instance, apiKey]) => ({
        instance,
        baseUrl: `https://${instance}/`,
        apiKey,
      })),
    },
  });

  it("follows the identity's latest access token, and has none once a site is removed or every token has expired", () => {
    const [us] = authenticatedGalaxies(
      signIn("ana", 600, { "usegalaxy.org": "key-1", "usegalaxy.eu": "key-eu" }),
    );
    expect(currentConnection(us!)?.apiKey).toBe("key-1");
    // Someone else's later sign-in changes nothing.
    authenticatedGalaxies(signIn("ben", 900, { "usegalaxy.org": "key-ben" }));
    expect(currentConnection(us!)?.apiKey).toBe("key-1");
    authenticatedGalaxies(signIn("ana", 700, { "usegalaxy.org": "key-2" }));
    expect(currentConnection(us!)?.apiKey).toBe("key-2");
    // The broker hands out the current credentials whichever token is checked, so the latest check wins.
    authenticatedGalaxies(signIn("ana", 650, { "usegalaxy.org": "key-3" }));
    expect(currentConnection(us!)?.apiKey).toBe("key-3");
    authenticatedGalaxies(signIn("ana", 800, { "usegalaxy.eu": "key-eu" }));
    expect(currentConnection(us!)).toBeUndefined();

    const [late] = authenticatedGalaxies(signIn("cy", 600, { "usegalaxy.org": "key-cy" }));
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 601_000);
    expect(currentConnection(late!)).toBeUndefined();
  });

  it("forgets credentials when they expire, with no request to clear them", () => {
    vi.useFakeTimers();
    try {
      const [quiet] = authenticatedGalaxies(signIn("dee", 600, { "usegalaxy.org": "key-dee" }));
      vi.advanceTimersByTime(599_000);
      expect(currentConnection(quiet!)?.apiKey).toBe("key-dee");
      vi.advanceTimersByTime(2_000);
      // Back before the expiry, as a clock change could put it: the credentials are gone anyway.
      vi.setSystemTime(Date.now() - 10_000);
      expect(currentConnection(quiet!)).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the operator's own Galaxy, which no sign-in grants", () => {
    const operator = { baseUrl: "https://galaxy.example.test/", apiKey: "operator-key" };
    expect(currentConnection(operator)).toBe(operator);
  });
});
