import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect, it } from "vitest";

import { startTestService } from "../helpers/service.js";
import { galaxyReply, otherReply } from "../helpers/galaxy-reply.js";

type Handler = (
  request: Request,
  path: string,
) => Promise<Response | undefined> | Response | undefined;

async function withService(
  baseUrl: string,
  handle: Handler,
  test: (client: Client, requests: string[]) => Promise<void>,
) {
  const requests: string[] = [];
  const service = await startTestService({
    galaxy: {
      baseUrl,
      apiKey: "legacy-test-key",
      fetchImpl: async (input, init) => {
        const request = new Request(input, init);
        const path = new URL(request.url).pathname;
        requests.push(`${request.method} ${path}`);
        const response = await handle(request, path);
        if (response) return response;
        throw new Error(`Unexpected request: ${request.method} ${path}`);
      },
    },
  });
  const client = new Client({ name: "legacy-submission-test", version: "1" }, { capabilities: {} });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(`${service.baseUrl}/mcp`)));
    await test(client, requests);
  } finally {
    await client.close();
    await service.stop();
  }
}

/** One finished job, j1, with one output, d2, which takes the run's purpose. */
const finishedJob: Handler = (request, path) => {
  if (path === "/api/jobs/j1")
    return galaxyReply("/api/jobs/{job_id}", {
      id: "j1",
      tool_id: "example-tool",
      history_id: "h1",
      state: "ok",
    });
  if (path === "/api/jobs/j1/outputs")
    return galaxyReply("/api/jobs/{job_id}/outputs", [
      { name: "out", dataset: { src: "hda", id: "d2" } },
    ]);
  if (request.method === "PUT" && path === "/api/histories/h1/contents/datasets/d2")
    return galaxyReply("/api/histories/{history_id}/contents/{type}s/{id}", { id: "d2" }, "put");
  if (path === "/api/tools/example-tool")
    return otherReply({ id: "example-tool", name: "Example tool" });
  return undefined;
};

it("runs tools on usegalaxy.eu through /api/tools and follows the run by its jobs", async () => {
  let body: Record<string, unknown> | undefined;
  await withService(
    "https://usegalaxy.eu",
    async (request, path) => {
      if (request.method === "POST" && path === "/api/tools") {
        body = (await request.json()) as Record<string, unknown>;
        return otherReply({
          jobs: [{ id: "j1" }],
          outputs: [{ id: "d2" }],
          implicit_collections: [],
        });
      }
      return finishedJob(request, path);
    },
    async (client, requests) => {
      const accepted = await client.callTool({
        name: "run_tool",
        arguments: {
          toolId: "example-tool",
          historyId: "h1",
          purpose: "Filter reads by quality",
          inputs: {
            settings: { threshold: 12 },
            reads: { __class__: "Batch", values: [{ src: "hda", id: "d1" }] },
          },
        },
      });
      expect(accepted.structuredContent).toMatchObject({
        success: true,
        purpose_recorded: true,
        data: { state: "accepted", toolRequestId: "jobs:j1", historyId: "h1" },
      });
      expect(body).toEqual({
        tool_id: "example-tool",
        history_id: "h1",
        input_format: "21.01",
        inputs: {
          settings: { threshold: 12 },
          reads: { batch: true, values: [{ src: "hda", id: "d1" }] },
        },
      });
      expect(requests).not.toContain("POST /api/jobs");
      expect(requests.some((request) => request.includes("/api/tool_requests/"))).toBe(false);

      const run = await client.callTool({
        name: "get_run_status",
        arguments: { kind: "tool", runId: "jobs:j1" },
      });
      expect(run.structuredContent).toMatchObject({
        success: true,
        run: {
          id: "jobs:j1",
          name: "Example tool",
          state: "completed",
          history_id: "h1",
          jobs: { completed: 1, total: 1 },
        },
      });
      expect(requests.some((request) => request.includes("/api/tool_requests/"))).toBe(false);
    },
  );
});

it("submits through /api/tools when Galaxy's tool request API answers 500, and not after a gateway error", async () => {
  let legacy = 0;
  let status = 500;
  await withService(
    "https://galaxy.example.test",
    async (request, path) => {
      if (request.method === "POST" && path === "/api/jobs")
        return Response.json({ err_msg: "Uncaught exception" }, { status });
      if (request.method === "POST" && path === "/api/tools") {
        legacy += 1;
        return otherReply({ jobs: [{ id: "j1" }] });
      }
      return finishedJob(request, path);
    },
    async (client) => {
      const accepted = await client.callTool({
        name: "run_tool",
        arguments: {
          toolId: "example-tool",
          historyId: "h1",
          inputs: {},
          purpose: "Check the fallback",
        },
      });
      expect(accepted.structuredContent).toMatchObject({
        success: true,
        data: { toolRequestId: "jobs:j1" },
      });
      expect(legacy).toBe(1);

      // A gateway may have passed on a request Galaxy accepted, so it is not submitted again.
      status = 504;
      const refused = await client.callTool({
        name: "run_tool",
        arguments: {
          toolId: "example-tool",
          historyId: "h1",
          inputs: {},
          purpose: "Check the gateway case",
        },
      });
      expect(refused).toMatchObject({ isError: true, structuredContent: { success: false } });
      expect(legacy).toBe(1);
    },
  );
});

it("refuses a legacy run Galaxy reports no jobs for", async () => {
  await withService(
    "https://usegalaxy.eu",
    (request, path) => {
      if (request.method === "POST" && path === "/api/tools") return otherReply({ jobs: [] });
      return undefined;
    },
    async (client) => {
      const result = await client.callTool({
        name: "run_tool",
        arguments: {
          toolId: "example-tool",
          historyId: "h1",
          inputs: {},
          purpose: "Check an empty answer",
        },
      });
      expect(result).toMatchObject({ isError: true, structuredContent: { success: false } });
      expect(JSON.stringify(result.content)).toMatch(/no usable jobs/);
    },
  );
});
