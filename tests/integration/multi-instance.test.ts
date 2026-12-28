import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { loadUniversalAuth } from "../../apps/service/src/auth.js";
import { createUsage } from "../../apps/service/src/usage.js";
import { modernRequest, startTestService } from "../helpers/service.js";
import { galaxyReply, otherReply } from "../helpers/galaxy-reply.js";

it("routes one authorization concurrently across sites with identical handles and no fallback or credential disclosure", async () => {
  const issuer = "https://auth.example.test";
  const resource = "http://127.0.0.1/mcp";
  const calls: Request[] = [];
  const png =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
  const instances = { us: "https://us.example.test", eu: "https://eu.example.test/galaxy" };
  const auth = await loadUniversalAuth({
    metadataUrl: `${issuer}/.well-known/oauth-authorization-server`,
    resourceServerUrl: resource,
    introspectionClientId: "resource",
    introspectionClientSecret: "fixture-secret",
    instancesJson: JSON.stringify(instances),
    fetchImpl: async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.origin === issuer) {
        if (request.method === "GET")
          return otherReply({
            issuer,
            authorization_endpoint: `${issuer}/auth`,
            token_endpoint: `${issuer}/token`,
            introspection_endpoint: `${issuer}/introspect`,
            introspection_endpoint_auth_methods_supported: ["client_secret_basic"],
            code_challenge_methods_supported: ["S256"],
            response_types_supported: ["code"],
            scopes_supported: ["galaxy:full"],
            token_endpoint_auth_methods_supported: ["none"],
          });
        return otherReply({
          active: true,
          iss: issuer,
          aud: resource,
          sub: "bundle-owner",
          client_id: "client",
          exp: Math.floor(Date.now() / 1000) + 600,
          scope: "galaxy:full",
          galaxy_connections: Object.entries(instances).map(([instance, url]) => ({
            instance,
            url,
            api_key: `fixture-${instance}-key`,
          })),
        });
      }
      calls.push(request);
      const site = url.host === "us.example.test" ? "us" : "eu";
      expect(url.href.startsWith(instances[site] + "/api/")).toBe(true);
      expect(request.headers.get("x-api-key")).toBe(`fixture-${site}-key`);
      expect(request.redirect).toBe("error");
      const dataset = {
        id: "d1",
        name: `${site} report`,
        state: "ok",
        file_ext: "html",
        extension: "html",
        history_content_type: "dataset",
      } as const;
      if (url.pathname.endsWith("/api/histories"))
        return request.method === "POST"
          ? galaxyReply("/api/histories", { id: "h1", name: `${site} created history` }, "post")
          : galaxyReply("/api/histories", [{ id: "h1", name: `${site} history` }]);
      if (url.pathname.endsWith("/api/histories/h1/contents"))
        return galaxyReply("/api/histories/{history_id}/contents", [dataset]);
      if (url.pathname.endsWith("/api/datasets/d1/display"))
        return new Response(`<h1>${site} findings</h1><img src="data:image/png;base64,${png}">`);
      if (url.pathname.endsWith("/api/datasets/d1/get_content_as_text"))
        return galaxyReply("/api/datasets/{dataset_id}/get_content_as_text", {
          item_data: `<h1>${site} findings</h1>`,
          truncated: false,
        });
      if (url.pathname.endsWith("/api/datasets/d1"))
        return galaxyReply("/api/datasets/{dataset_id}", dataset);
      if (url.pathname.endsWith("/api/tool_requests/r1"))
        return galaxyReply("/api/tool_requests/{id}", {
          state: "submitted",
          jobs: [{ id: "j1" }],
          implicit_collections: [],
        });
      if (url.pathname.endsWith("/api/jobs/j1"))
        return galaxyReply("/api/jobs/{job_id}", {
          id: "j1",
          state: site === "us" ? "ok" : "running",
          history_id: "h1",
        });
      throw new Error(`Unexpected fixture route: ${url.pathname}`);
    },
  });
  const usageDir = mkdtempSync(join(tmpdir(), "usage-"));
  const usage = createUsage(usageDir, Buffer.alloc(32, 1));
  const service = await startTestService({ auth, usage });
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const request = modernRequest("tools/call", { name, arguments: args });
    request.headers.set("authorization", "Bearer fixture-bundle-token");
    const response = await fetch(`${service.baseUrl}/mcp`, {
      method: "POST",
      headers: request.headers,
      body: JSON.stringify(request.body),
    });
    expect(response.status).toBe(200);
    const value = await response.json();
    expect(value.error).toBeUndefined();
    expect(JSON.stringify(value)).not.toMatch(/fixture-(us|eu)-key|fixture-bundle-token/);
    return value.result;
  };
  try {
    expect((await call("get_galaxy_connections")).structuredContent.connections).toEqual(
      Object.entries(instances).map(([instance, url]) => ({ instance, url })),
    );
    const beforePanel = calls.length;
    expect((await call("show_galaxy")).structuredContent).toMatchObject({
      view: "workspace",
      connections: [
        { instance: "us", url: instances.us },
        { instance: "eu", url: instances.eu },
      ],
    });
    expect(calls).toHaveLength(beforePanel); // Opening a multi-site panel does not silently pick a site.
    expect((await call("show_galaxy", { instance: "eu" })).structuredContent.initial).toMatchObject(
      {
        galaxy: { instance: "eu", url: instances.eu },
        histories: [{ name: "eu history" }],
      },
    );
    expect(
      (await call("show_galaxy", { instance: "us", kind: "tool", runId: "r1" })).structuredContent
        .initial,
    ).toMatchObject({
      galaxy: { instance: "us", url: instances.us },
      run: { kind: "tool", id: "r1", state: "completed" },
    });
    const beforeInvalid = calls.length;
    expect((await call("show_galaxy", { instance: "us", kind: "tool" })).isError).toBe(true);
    expect(calls).toHaveLength(beforeInvalid);
    const routes: [string, Record<string, unknown>][] = [
      ["get_histories", {}],
      ["get_history_contents", { historyId: "h1" }],
      ["show_dataset", { datasetId: "d1" }],
      ["get_dataset_html", { datasetId: "d1" }],
      ["read_dataset_report", { datasetId: "d1", includeImage: true }],
      ["get_run_status", { kind: "tool", runId: "r1" }],
      ["create_history", { historyName: "Requested history" }],
    ];
    for (const [name, args] of routes) {
      for (const selector of [{}, { instance: "unknown" }, { instance: instances.eu }]) {
        const before = calls.length;
        const rejected = await call(name, { ...args, ...selector });
        expect(rejected.isError).toBe(true);
        expect(rejected.content[0].text).toContain("No Galaxy request was sent");
        expect(calls).toHaveLength(before);
      }
      const pair = await Promise.all(
        Object.entries(instances).map(async ([instance, url]) => {
          const result = await call(name, { ...args, instance });
          expect(result.isError, JSON.stringify(result)).not.toBe(true);
          expect(result.structuredContent.galaxy).toEqual({ instance, url });
          expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
          if (name === "read_dataset_report")
            expect(result.content).toContainEqual({
              type: "image",
              mimeType: "image/png",
              data: png,
            });
          if (name === "get_dataset_html")
            expect(result._meta.html).toContain(`${instance} findings`);
          return result.structuredContent;
        }),
      );
      if (name === "get_histories")
        expect(pair.map((value) => value.histories[0].name)).toEqual(["us history", "eu history"]);
      if (name === "get_run_status")
        expect(pair.map((value) => value.run.state)).toEqual(["completed", "running"]);
    }
    expect(service.logs.join("\n")).not.toMatch(/fixture-(us|eu)-key|fixture-bundle-token/);
    // Every call is counted under the site it reached; a site the model made up is not recorded.
    const [day] = readdirSync(join(usageDir, "calls"));
    const counted = readFileSync(join(usageDir, "calls", day!), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const bySite = (entries: { site: string }[]) =>
      entries.map((entry) => JSON.stringify(entry)).sort();
    expect(bySite(counted.filter((entry) => entry.tool === "get_histories"))).toEqual(
      bySite([
        ...Array(3).fill({ tool: "get_histories", client: "client", site: "", ok: false }),
        { tool: "get_histories", client: "client", site: "us", ok: true },
        { tool: "get_histories", client: "client", site: "eu", ok: true },
      ]),
    );
    expect(new Set(counted.map((entry) => entry.site))).toEqual(new Set(["", "us", "eu"]));
    expect(readdirSync(join(usageDir, "active")).sort()).toEqual([
      `day-${day!.slice(0, 10)}.txt`,
      `month-${day!.slice(0, 7)}.txt`,
    ]);
    expect(
      readFileSync(join(usageDir, "active", `day-${day!.slice(0, 10)}.txt`), "utf8")
        .trim()
        .split("\n"),
    ).toHaveLength(1);
    expect(
      JSON.stringify(readdirSync(usageDir, { recursive: true })) +
        readFileSync(join(usageDir, "active", `day-${day!.slice(0, 10)}.txt`), "utf8"),
    ).not.toContain("bundle-owner");
  } finally {
    usage.stop();
    await service.stop();
  }
});
