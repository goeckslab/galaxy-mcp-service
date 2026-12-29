import { get, request as httpRequest } from "node:http";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { galaxyReply } from "../helpers/galaxy-reply.js";
import { callTool, issuer, startTestService, testAuth, withClient } from "../helpers/service.js";

let baseUrl: string;
let stop: () => Promise<void> = async () => undefined;

beforeAll(async () => {
  const service = await startTestService();
  baseUrl = service.baseUrl;
  stop = service.stop;
});

afterAll(async () => stop());

describe("HTTP MCP service", () => {
  it("serves readiness", async () => {
    expect(await (await fetch(`${baseUrl}/readyz`)).json()).toEqual({ status: "ready" });
  });

  it("serves only fixed public information pages without scripts, forms or user data", async () => {
    for (const path of ["/", "/support", "/privacy", "/terms"]) {
      const response = await fetch(`${baseUrl}${path}?secret=not-for-the-page`);
      const html = await response.text();
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("text/html");
      expect(response.headers.get("content-security-policy")).toMatch(
        /default-src 'none'; img-src 'self'; style-src 'sha256-/,
      );
      expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
      expect(response.headers.get("referrer-policy")).toBe("no-referrer");
      expect(html).toContain('<a href="/support">Support and contact</a>');
      expect(html).toContain('<link rel="icon" type="image/png" href="/favicon.png">');
      expect(html).not.toMatch(/mailto:|[\w.+-]+@gmail\.com/i);
      expect(html).not.toMatch(/<script|<form|<iframe|not-for-the-page|\/Users\//i);
    }
    expect((await fetch(`${baseUrl}/constructor`)).status).toBe(404);
    const icons = await Promise.all(
      ["/favicon.ico", "/favicon.png"].map((path) => fetch(`${baseUrl}${path}`)),
    );
    for (const icon of icons) {
      expect(icon.status).toBe(200);
      expect(icon.headers.get("content-type")).toBe("image/png");
    }
    const [ico, png] = await Promise.all(
      icons.map(async (icon) => Buffer.from(await icon.arrayBuffer())),
    );
    expect(ico!.subarray(0, 8)).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );
    expect(ico).toEqual(png);
    for (const image of ["/conversation-demo.webp", "/conversation-still.webp"]) {
      const response = await fetch(`${baseUrl}${image}`);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("image/webp");
      expect(
        Buffer.from(await response.arrayBuffer())
          .subarray(8, 12)
          .toString(),
      ).toBe("WEBP");
    }
    // Line breaks in the page files carry no meaning.
    const page = async (path: string) =>
      (await (await fetch(`${baseUrl}${path}`)).text()).replace(/\s+/g, " ");
    const home = await page("/");
    expect(home).toContain('<img src="/conversation-demo.webp"');
    expect(home).toContain(
      'srcset="/conversation-still.webp" media="(prefers-reduced-motion: reduce)"',
    );
    expect(home).toContain('href="https://usegalaxy.org.au"');
    expect(home).toContain('href="https://usegalaxy.fr"');
    expect(home).toContain('href="https://usegalaxy.ca"');
    expect(home).not.toContain("test.galaxyproject.org");
    expect(home).toContain('href="https://galaxy.cfdeworkspace.org"');
    expect(home).toContain('href="https://mcp.galaxyproject.org/connections"');
    expect(home).toContain("<code>https://mcp.galaxyproject.org/mcp</code>");
    expect(home).toContain("<code>/plugin marketplace add galaxyproject/galaxy-hosted-plugin ");
    expect(home).toContain('href="https://github.com/galaxyproject/galaxy-hosted-plugin#install"');
    expect(home).toContain("manage my Galaxy connections");
    expect(home).not.toContain("one selected instance per authorization");
    const support = await page("/support");
    expect(support).not.toMatch(/test server|test\.galaxyproject\.org/i);
    expect(support).toContain('id="request-site"');
    expect(support).toContain(
      'href="https://github.com/galaxyproject/galaxy-hosted-plugin/issues"',
    );
    const privateContact =
      'href="https://docs.google.com/forms/d/e/1FAIpQLScT1Wdt9Zc4Jp1uXTj4gEHyKL7jF7gTCBApI16ojtzljYZlGA/viewform"';
    expect(support).toContain(privateContact);
    expect(support).toContain('id="private-contact"');
    const privacy = await page("/privacy");
    expect(privacy).toContain(privateContact);
    expect(privacy).toContain("Google Forms");
    expect(privacy).toContain("not shown to other respondents");
    expect(support).toContain(
      "Sending a request does not automatically add the site or authorize an account",
    );
    expect(support).toContain("Do not send API keys");
    expect(support).toContain("manage my Galaxy connections");
    expect(privacy).toContain("private five-minute link");
    expect(privacy).toContain("does not use a browser login cookie");
    const foreignHostStatus = await new Promise<number | undefined>((resolve, reject) => {
      get(`${baseUrl}/privacy`, { headers: { host: "attacker.example" } }, (response) => {
        response.resume();
        response.on("end", () => resolve(response.statusCode));
      }).on("error", reject);
    });
    expect(foreignHostStatus).toBe(403);
  });

  it("checks every request's token, and sends each user only to their own site", async () => {
    const sites = { us: "https://us.example.test", eu: "https://eu.example.test" };
    const requests: string[] = [];
    let unavailable = false;
    let revoked = false;
    const site = (instance: "us" | "eu") => ({
      instance,
      url: sites[instance],
      ...(instance === "eu" ? { access_token: "secret-eu" } : { api_key: "secret-us" }),
    });
    const auth = await testAuth(
      sites,
      (token) => {
        if (unavailable) return Response.json({}, { status: 503 });
        if (token === "inactive" || (revoked && token === "token-eu")) return { active: false };
        if (token === "token-eu") return { galaxy_connections: [site("eu")] };
        const us = { galaxy_connections: [site("us")] };
        if (token === "expired") return { ...us, exp: Math.floor(Date.now() / 1000) - 60 };
        if (token === "wrong-audience") return { ...us, aud: "https://other.example.test/mcp" };
        if (token === "missing-scope") return { ...us, scope: "profile" };
        if (token === "unknown-site")
          return { galaxy_connections: [{ ...site("us"), instance: "unknown" }] };
        return us;
      },
      (request, url) => {
        requests.push(url.host);
        // A key goes in Galaxy's own header, a sign-in's token as a bearer token.
        const [key, bearer] = ["x-api-key", "authorization"].map((n) => request.headers.get(n));
        expect([key, bearer]).toEqual(
          url.host === "us.example.test" ? ["secret-us", null] : [null, "Bearer secret-eu"],
        );
        return galaxyReply("/api/histories", [{ id: `h-${url.host}`, name: "History" }]);
      },
    );
    await expect(
      startTestService({ auth, galaxy: { baseUrl: "https://shared.example.test", apiKey: "k" } }),
    ).rejects.toThrow("cannot use a shared Galaxy connection");
    const service = await startTestService({ auth, publicBaseUrl: "http://127.0.0.1" });
    const status = async (token?: string, padding = "") => {
      const response = await fetch(`${service.baseUrl}/mcp`, {
        method: "POST",
        headers: {
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          ...(token && { authorization: `Bearer ${token}` }),
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "get_histories", arguments: {} },
          padding,
        }),
      });
      await response.text();
      return [response.status, response.headers.get("www-authenticate") ?? ""] as const;
    };
    try {
      const [refused, challenge] = await status();
      expect(refused).toBe(401);
      // Turned away before a body is read, however large.
      expect((await status(undefined, "x".repeat(4 * 1024 * 1024)))[0]).toBe(401);
      expect(challenge).toContain(
        'resource_metadata="http://127.0.0.1/.well-known/oauth-protected-resource/mcp"',
      );
      expect(
        await (await fetch(`${service.baseUrl}/.well-known/oauth-protected-resource/mcp`)).json(),
      ).toMatchObject({ authorization_servers: [issuer], scopes_supported: ["galaxy:full"] });
      for (const token of ["inactive", "expired", "wrong-audience", "unknown-site"]) {
        const [code, reason] = await status(token);
        expect([token, code]).toEqual([token, 401]);
        expect(reason).toContain("invalid_token");
      }
      expect((await status("missing-scope"))[0]).toBe(403);
      expect(requests).toEqual([]);

      const [us, eu] = await Promise.all(
        ["token-us", "token-eu"].map((token) =>
          callTool(service.baseUrl, "get_histories", { limit: 1 }, token),
        ),
      );
      expect(us!.value).toMatchObject({ server: "us", data: [{ id: "h-us.example.test" }] });
      expect(eu!.value).toMatchObject({ server: "eu", data: [{ id: "h-eu.example.test" }] });

      // Nothing is remembered from one request to the next.
      const asked = requests.length;
      revoked = true;
      expect((await status("token-eu"))[0]).toBe(401);
      unavailable = true;
      expect((await status("token-us"))[0]).toBe(500);
      expect(requests).toHaveLength(asked);
      expect(service.logs.join("\n")).not.toMatch(/secret|token-us|token-eu|wrong-audience/);
    } finally {
      await service.stop();
    }
  });

  it("takes a large call from a signed-in client, and only a few of them at a time", async () => {
    const sites = { us: "https://us.example.test" };
    const held: (() => void)[] = [];
    const auth = await testAuth(
      sites,
      () => ({ galaxy_connections: [{ instance: "us", url: sites.us, api_key: "key" }] }),
      async () => {
        await new Promise<void>((resolve) => held.push(resolve));
        return galaxyReply("/api/histories", []);
      },
    );
    const service = await startTestService({ auth });
    const post = async (body: unknown) => {
      const response = await fetch(`${service.baseUrl}/mcp`, {
        method: "POST",
        headers: {
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          authorization: "Bearer token",
        },
        body: JSON.stringify(body),
      });
      await response.text();
      return [response.status, response.headers.get("retry-after")];
    };
    const read = (size: number) => ({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "get_histories", arguments: {}, _meta: { padding: "x".repeat(size) } },
    });
    try {
      expect(await post([read(0)])).toEqual([400, null]);
      expect(await post(read(4 * 1024 * 1024))).toEqual([413, null]);
      const large = Array.from({ length: 4 }, () => post(read(2_700_000)));
      await vi.waitFor(() => expect(held).toHaveLength(4));
      expect(await post(read(300_000))).toEqual([503, "5"]);
      const small = post(read(0));
      await vi.waitFor(() => expect(held).toHaveLength(5));
      for (const answer of held.splice(0)) answer();
      expect(await Promise.all([...large, small])).toEqual(Array(5).fill([200, null]));
      // Their turn is over, so another has room.
      const next = post(read(300_000));
      await vi.waitFor(() => expect(held).toHaveLength(1));
      held[0]!();
      expect(await next).toEqual([200, null]);
    } finally {
      await service.stop();
    }
  });

  it("keeps room for large calls when clients leave during the token check", async () => {
    const sites = { us: "https://us.example.test" };
    const checks: (() => void)[] = [];
    let slow = true;
    const auth = await testAuth(
      sites,
      async () => {
        if (slow) await new Promise<void>((resolve) => checks.push(resolve));
        return { galaxy_connections: [{ instance: "us", url: sites.us, api_key: "key" }] };
      },
      () => galaxyReply("/api/histories", []),
    );
    const service = await startTestService({ auth });
    try {
      for (let left = 1; left <= 4; left++) {
        const leaving = httpRequest(`${service.baseUrl}/mcp`, {
          method: "POST",
          headers: {
            authorization: "Bearer token",
            "content-type": "application/json",
            "content-length": 1_000_000,
          },
        });
        leaving.on("error", () => undefined);
        leaving.write("{");
        await vi.waitFor(() => expect(checks).toHaveLength(left));
        leaving.destroy();
        await vi.waitFor(() => expect(leaving.closed).toBe(true));
        // Time for the server to see it go, before the check answers.
        await new Promise((resolve) => setTimeout(resolve, 50));
        checks[left - 1]!();
      }
      slow = false;
      const large = { limit: 1, server: "us", padding: "x".repeat(300_000) };
      expect((await callTool(service.baseUrl, "get_histories", large, "token")).text).not.toContain(
        "Busy",
      );
    } finally {
      await service.stop();
    }
  });

  it("names a site whose sign-in has ended, says how to renew it, and keeps the others working", async () => {
    const sites = { us: "https://us.example.test", eu: "https://eu.example.test" };
    const asked: string[] = [];
    const auth = await testAuth(
      sites,
      (token) => ({
        galaxy_connections:
          token === "all-expired" ? [] : [{ instance: "us", url: sites.us, api_key: "key" }],
        galaxy_sign_in_needed: [{ instance: "eu", url: sites.eu }],
      }),
      (_request, url) => {
        asked.push(url.host);
        return galaxyReply("/api/histories", []);
      },
    );
    const service = await startTestService({ auth });
    const call = (name: string, args = {}, token = "one-expired") =>
      callTool(service.baseUrl, name, args, token);
    try {
      expect((await call("get_galaxy_connections")).value.data).toMatchObject({
        connections: [
          { server: "us", connected: true },
          { server: "eu", connected: false, hint: expect.stringContaining("Sign in again") },
        ],
      });
      for (const [name, args] of [
        ["get_histories", {}],
        ["get_tool_input_template", { tool_id: "cat1" }],
      ] as const) {
        const expired = await call(name, { ...args, server: "eu" });
        expect(expired.isError).toBe(true);
        expect(expired.text).toContain("get_connection_management_link");
      }
      expect((await call("get_histories", {}, "all-expired")).text).toContain("Sign in again");
      expect(asked).toEqual([]);
      expect((await call("get_histories", { server: "us" })).value.server).toBe("us");
      expect((await call("get_connection_management_link", {}, "all-expired")).value).toMatchObject(
        { url: `${issuer}/connections/${"t".repeat(43)}`, expires_in: 300 },
      );
    } finally {
      await service.stop();
    }
  });

  it("gives cards the user's sites to upload to, and the origins ChatGPT asks for", async () => {
    const auth = await testAuth(
      { us: "https://us.example.test/galaxy", eu: "https://eu.example.test" },
      () => ({
        galaxy_connections: [
          { instance: "us", url: "https://us.example.test/galaxy", api_key: "secret-us" },
        ],
      }),
      () => galaxyReply("/api/histories", []),
    );
    const service = await startTestService({ auth, publicBaseUrl: "https://mcp.example.test" });
    try {
      await withClient(service.baseUrl, "token", async (client) => {
        const { tools } = await client.listTools();
        const { ui } = tools.find(({ name }) => name === "show_history")!._meta as {
          ui: { resourceUri: string };
        };
        const { contents } = await client.readResource({ uri: ui.resourceUri });
        expect(contents[0]!._meta).toMatchObject({
          ui: { csp: { connectDomains: ["https://us.example.test"] } },
          "openai/widgetDomain": "https://mcp.example.test",
          "openai/widgetCSP": {
            connect_domains: ["https://us.example.test"],
            redirect_domains: [issuer],
          },
        });
        expect((contents[0] as { text: string }).text).toContain("Manage connections");
        expect(JSON.stringify(contents)).not.toContain("secret-us");
        expect(client.getServerVersion()).toMatchObject({
          name: "galaxy-mcp-service",
          icons: [{ src: "https://mcp.example.test/favicon.png" }],
        });
      });
    } finally {
      await service.stop();
    }
  });

  it.each(["auto", "legacy"] as const)("guides a %s client without UI support", async (mode) => {
    const client = new Client(
      { name: "text-only", version: "1" },
      { capabilities: {}, versionNegotiation: { mode } },
    );
    await client.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`)));
    try {
      const guidance = client.getInstructions()!;
      // OpenAI asks for the key points in the first 512 characters; some clients keep only 2,048.
      expect(guidance.slice(0, 512)).toMatch(
        /Submit a run once[^]*Read results from text or tabular outputs[^]*plot those data yourself[^]*with a Galaxy tool\./,
      );
      // Codex keeps 1,000 bytes of a plugin's server.
      expect(guidance.slice(0, 1000)).toContain("Never expose credentials.");
      expect(guidance.length).toBeLessThanOrEqual(2048);
      const { tools } = await client.listTools();
      const offered = new Set(
        tools.flatMap((tool) => [tool.name, ...Object.keys(tool.inputSchema.properties ?? {})]),
      );
      const named = [...guidance.matchAll(/`(\w+)`/g)].map((match) => match[1]!);
      expect(named.filter((name) => !offered.has(name))).toEqual([]);
      const result = await client.callTool({ name: "get_histories", arguments: {} });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain("No Galaxy is configured");
    } finally {
      await client.close();
    }
  });

  it("accepts legacy initialize", async () => {
    const response = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "legacy-test", version: "0.1.0" },
        },
      }),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    expect(await response.text()).toContain('"protocolVersion":"2025-11-25"');
  });
});
