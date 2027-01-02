import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect, it } from "vitest";

import { startTestService } from "../helpers/service.js";
import { galaxyReply, otherReply } from "../helpers/galaxy-reply.js";

it("submits once and resumes status checks after a temporary failure", async () => {
  let submissions = 0;
  let statusReads = 0;
  const service = await startTestService({
    galaxy: {
      baseUrl: "https://galaxy.example.test",
      apiKey: "submission-test-key",
      fetchImpl: async (input, init) => {
        const request = new Request(input, init);
        const path = new URL(request.url).pathname;
        if (request.method === "POST" && path === "/api/jobs") {
          submissions += 1;
          const body = (await request.json()) as { tool_id: string };
          if (body.tool_id === "missing-handle") return galaxyReply("/api/jobs", {}, "post");
          expect(body).toMatchObject({
            history_id: "h1",
            tool_id: "example-tool",
            strict: true,
            inputs: { settings: { threshold: 12 }, reads: { src: "hda", id: "d1" } },
          });
          return galaxyReply("/api/jobs", { tool_request_id: "r1" }, "post");
        }
        // The run's purpose note is not what this checks: Galaxy shows no outputs for it.
        if (path === "/api/tool_requests/r1/state")
          return Response.json({ err_msg: "Not found" }, { status: 404 });
        if (path === "/api/tool_requests/r1") {
          statusReads += 1;
          if (statusReads === 1) return Response.json({ err_msg: "Try again" }, { status: 503 });
          return galaxyReply("/api/tool_requests/{id}", {
            state: "submitted",
            jobs: [{ id: "j1" }],
            implicit_collections: [],
          });
        }
        if (path === "/api/jobs/j1")
          return galaxyReply("/api/jobs/{job_id}", {
            id: "j1",
            state: statusReads === 2 ? "running" : "ok",
            tool_id: "example-tool",
            history_id: "h1",
            outputs: { result: { id: "d2", src: "hda" } },
          });
        if (path === "/api/tools/example-tool") return otherReply({ name: "Example tool" });
        throw new Error(`Unexpected request: ${request.method} ${path}`);
      },
    },
  });
  const client = new Client({ name: "submission-test", version: "1" }, { capabilities: {} });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(`${service.baseUrl}/mcp`)));
    const accepted = await client.callTool({
      name: "run_tool",
      arguments: {
        toolId: "example-tool",
        historyId: "h1",
        purpose: "Filter reads by quality",
        inputs: { settings: { threshold: 12 }, reads: { src: "hda", id: "d1" } },
      },
    });
    expect(accepted.structuredContent).toMatchObject({
      success: true,
      data: { state: "accepted", toolRequestId: "r1", historyId: "h1", toolId: "example-tool" },
    });
    expect(statusReads).toBe(0);
    const failed = await client.callTool({ name: "get_run_status", arguments: { runId: "r1" } });
    expect(failed.structuredContent).toMatchObject({
      success: false,
      run: {
        id: "r1",
        state: "unknown",
        message: expect.stringContaining("do not submit it again"),
      },
    });
    const pending = await client.callTool({ name: "get_run_status", arguments: { runId: "r1" } });
    expect(pending.structuredContent).toMatchObject({
      success: true,
      run: {
        kind: "tool",
        state: "running",
        job_ids: ["j1"],
        outputs: [{ name: "result", id: "d2", src: "hda" }],
      },
    });
    const complete = await client.callTool({ name: "get_run_status", arguments: { runId: "r1" } });
    expect(complete.structuredContent).toMatchObject({
      success: true,
      run: { state: "completed", name: "Example tool", outputs: [{ id: "d2" }] },
    });
    expect(submissions).toBe(1);
    expect(statusReads).toBe(3);
    const unknown = await client.callTool({
      name: "run_tool",
      arguments: {
        toolId: "missing-handle",
        historyId: "h1",
        inputs: {},
        purpose: "Check an unknown outcome",
      },
    });
    expect(unknown).toMatchObject({ isError: true, structuredContent: { success: false } });
    expect(JSON.stringify(unknown.content)).toMatch(/outcome.*unknown/i);
    expect(submissions).toBe(2);
    expect(statusReads).toBe(3);
  } finally {
    await client.close();
    await service.stop();
  }
});

it("gives each default of a template in the shape the tool request API takes", async () => {
  // As Galaxy 26.0 describes its own test tools (gx_select_multiple_one_default and the like).
  const inputs = [
    { name: "one_choice", type: "select", multiple: true, optional: true, value: "--ex3" },
    { name: "choices", type: "select", multiple: true, optional: true, value: ["--ex2", "--ex3"] },
    { name: "no_choice", type: "select", multiple: true, optional: true, value: null },
    { name: "column", type: "data_column", multiple: false, optional: false, value: "2" },
    { name: "columns", type: "data_column", multiple: true, optional: false, value: "1, 2" },
    { name: "columns_to_fill", type: "data_column", multiple: true, optional: false, value: null },
    { name: "no_columns", type: "data_column", multiple: true, optional: true, value: "" },
    { name: "no_color", type: "color", optional: true, value: "" },
    { name: "directory", type: "directory_uri", optional: false, value: "" },
    { name: "empty_text", type: "text", optional: true, value: "" },
    { name: "leaf", type: "drill_down", multiple: false, optional: false, value: ["aba"] },
    { name: "leaves", type: "drill_down", multiple: true, optional: false, value: ["aba", "bb"] },
    { name: "builds", type: "genomebuild", multiple: true, optional: true, value: "?" },
    { name: "tags", type: "group_tag", multiple: "true", optional: false, value: null },
    { name: "no_tags", type: "group_tag", multiple: "true", optional: "true", value: null },
    { name: "text", type: "text", optional: false, value: "1,2" },
    { name: "files", type: "data", multiple: true, optional: false },
  ];
  const service = await startTestService({
    galaxy: {
      baseUrl: "https://galaxy.example.test",
      apiKey: "template-test-key",
      fetchImpl: async () => Response.json({ id: "example-tool", inputs }),
    },
  });
  const client = new Client({ name: "template-test", version: "1" }, { capabilities: {} });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(`${service.baseUrl}/mcp`)));
    const template = await client.callTool({
      name: "get_tool_input_template",
      arguments: { toolId: "example-tool" },
    });
    expect((template.structuredContent as { data: unknown }).data).toHaveProperty(
      "inputs_template",
      {
        one_choice: ["--ex3"],
        choices: ["--ex2", "--ex3"],
        no_choice: null,
        column: 2,
        columns: [1, 2],
        columns_to_fill: ["<value>"],
        no_columns: null,
        no_color: null,
        directory: "<value>",
        empty_text: "",
        leaf: "aba",
        leaves: ["aba", "bb"],
        builds: ["?"],
        tags: ["<value>"],
        no_tags: null,
        text: "1,2",
        files: [{ src: "hda", id: "<dataset_id>" }],
      },
    );
  } finally {
    await client.close();
    await service.stop();
  }
});
