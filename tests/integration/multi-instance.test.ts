import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

import { createUsage } from "../../apps/service/src/usage.js";
import { galaxyReply, otherReply } from "../helpers/galaxy-reply.js";
import { callTool, startTestService, testAuth } from "../helpers/service.js";

it("sends each call to the site it names, never to another, and counts it there", async () => {
  const sites = { us: "https://us.example.test", eu: "https://eu.example.test/galaxy" };
  const requests: string[] = [];
  const auth = await testAuth(
    sites,
    () => ({
      galaxy_connections: Object.entries(sites).map(([instance, url]) => ({
        instance,
        url,
        api_key: `secret-${instance}`,
      })),
    }),
    (request, url) => {
      const site = url.host === "us.example.test" ? "us" : "eu";
      expect(url.href.startsWith(`${sites[site]}/api/`)).toBe(true);
      expect(request.headers.get("x-api-key")).toBe(`secret-${site}`);
      requests.push(`${request.method} ${url.href}`);
      // Both sites use the same ids.
      const history = { id: "h1", name: `${site} history` };
      if (url.pathname.endsWith("/api/tools/cat1")) return otherReply({ id: "cat1", inputs: [] });
      return request.method === "POST"
        ? galaxyReply("/api/histories", history, "post")
        : galaxyReply("/api/histories", [history]);
    },
  );
  const usageDir = mkdtempSync(join(tmpdir(), "usage-"));
  const usage = createUsage(usageDir, Buffer.alloc(32, 1));
  const service = await startTestService({ auth, usage });
  const call = (name: string, args: Record<string, unknown>) =>
    callTool(service.baseUrl, name, args, "token");
  try {
    for (const [name, args] of [
      ["get_histories", {}],
      ["create_history", { history_name: "New" }],
      ["get_tool_input_template", { tool_id: "cat1" }],
    ] as const) {
      const before = requests.length;
      for (const selector of [
        {},
        { server: "unknown" },
        { server: "constructor" },
        { server: sites.eu },
      ]) {
        const refused = await call(name, { ...args, ...selector });
        expect(refused.isError).toBe(true);
        expect(refused.text).toMatch(/us, eu/);
      }
      expect(requests).toHaveLength(before);
      const answers = await Promise.all(
        ["us", "eu"].map((server) => call(name, { ...args, server })),
      );
      expect(answers.map(({ value }) => value.server)).toEqual(["us", "eu"]);
    }
    // A name no tool has is free text, so it is not counted.
    await call("my-private-note", {}).catch(() => undefined);
    const [day] = readdirSync(join(usageDir, "calls"));
    const counted = readFileSync(join(usageDir, "calls", day!), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(new Set(counted.map(({ tool }) => tool))).toEqual(
      new Set(["get_histories", "create_history", "get_tool_input_template"]),
    );
    const byOutcome = counted
      .filter(({ tool }) => tool === "get_histories")
      .map(({ client, site, ok }) => `${client} ${site || "-"} ${ok}`)
      .sort();
    expect(byOutcome).toEqual([
      "client - false",
      "client - false",
      "client - false",
      "client - false",
      "client eu true",
      "client us true",
    ]);
    const kept = readdirSync(usageDir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => readFileSync(join(entry.parentPath, entry.name), "utf8"));
    expect(kept.join("\n")).not.toContain("account-1");
    expect(service.logs.join("\n")).not.toMatch(/secret-|account-1/);
  } finally {
    usage.stop();
    await service.stop();
  }
});

it("starts nothing for a client that left while its token was checked", async () => {
  const requests: string[] = [];
  let release = () => {};
  const checking = new Promise<void>((resolve) => (release = resolve));
  let asked = () => {};
  const introspected = new Promise<void>((resolve) => (asked = resolve));
  const auth = await testAuth(
    { us: "https://us.example.test" },
    () => ({
      galaxy_connections: [{ instance: "us", url: "https://us.example.test", api_key: "secret" }],
    }),
    (request) => {
      requests.push(request.url);
      return otherReply({});
    },
  );
  const { verifier } = auth;
  const service = await startTestService({
    auth: {
      ...auth,
      verifier: {
        async verifyAccessToken(token) {
          asked();
          await checking;
          return verifier.verifyAccessToken(token);
        },
      },
    },
  });
  try {
    const client = new AbortController();
    const call = fetch(`${service.baseUrl}/mcp`, {
      method: "POST",
      signal: client.signal,
      headers: {
        authorization: "Bearer token",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "create_history", arguments: { history_name: "New" } },
      }),
    }).catch(() => undefined);
    await introspected;
    client.abort();
    await call;
    await new Promise((resolve) => setTimeout(resolve, 50));
    release();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(requests).toEqual([]);
  } finally {
    await service.stop();
  }
});
