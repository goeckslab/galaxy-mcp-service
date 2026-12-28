import { expect, it } from "vitest";

import { callTool, startTestService } from "../helpers/service.js";

type Answer = Response | undefined | Promise<Response | undefined>;

/** Runs one tool on a fictional Galaxy; `galaxy` answers first, the rest is a run that works. */
async function run(
  galaxy: (route: string, body: Record<string, unknown>) => Answer,
  { baseUrl = "https://galaxy.example.test", ...args }: Record<string, unknown> = {},
) {
  const requests: string[] = [];
  const service = await startTestService({
    galaxy: {
      baseUrl: baseUrl as string,
      apiKey: "key",
      fetchImpl: async (input, init) => {
        const request = new Request(input, init);
        const route = `${request.method} ${new URL(request.url).pathname}`;
        requests.push(route);
        const text = await request.text();
        const body = text ? JSON.parse(text) : {};
        const given = await galaxy(route, body);
        if (given) return given;
        if (route === "POST /api/jobs") return Response.json({ tool_request_id: "r1" });
        if (route === "GET /api/tool_requests/r1/state") return Response.json("submitted");
        if (route === "GET /api/tool_requests/r1")
          return Response.json({ jobs: [{ id: "j1" }], implicit_collections: [] });
        if (route === "GET /api/jobs/j1")
          return Response.json({
            outputs: { out: { id: "d2", src: "hda" } },
            output_collections: { parts: { id: "c1", src: "hdca" } },
          });
        if (route === "GET /api/histories/h1/contents")
          return Response.json([{ id: "d2", annotation: null }]);
        if (route === "PUT /api/histories/h1/contents")
          return Response.json([{ id: "d2", annotation: body.annotation }]);
        throw new Error(`Unexpected request: ${route}`);
      },
    },
  });
  try {
    const answer = await callTool(service.baseUrl, "run_tool", {
      tool_id: "example",
      history_id: "h1",
      inputs: { settings: { threshold: 12 } },
      purpose: "Filter reads by quality",
      ...args,
    });
    return { answer, requests };
  } finally {
    await service.stop();
  }
}

it("submits nested inputs in strict mode and answers with the jobs, the outputs and the saved purpose", async () => {
  let submitted;
  let note;
  let states = 0;
  const { answer, requests } = await run((route, body) => {
    if (route === "POST /api/jobs") submitted = body;
    if (route === "PUT /api/histories/h1/contents") note = body.annotation;
    // Galaxy takes a moment to turn the request into jobs.
    if (route.endsWith("/state") && states++ === 0) return Response.json("new");
    return undefined;
  });
  expect(submitted).toEqual({
    tool_id: "example",
    history_id: "h1",
    inputs: { settings: { threshold: 12 } },
    strict: true,
    send_email_notification: false,
  });
  expect(answer.value).toMatchObject({
    server: "galaxy.example.test",
    data: {
      tool_request_id: "r1",
      jobs: [{ id: "j1" }],
      outputs: [{ id: "d2", src: "hda", output_name: "out" }],
      output_collections: [{ id: "c1", src: "hdca", output_name: "parts" }],
    },
    message: expect.stringContaining("Purpose saved on 1 output(s)."),
  });
  expect(note).toBe("AI assistant: Filter reads by quality");
  expect(requests).not.toContain("POST /api/tools");
});

it("lists a collection that several jobs fill together once", async () => {
  const { answer } = await run((route) =>
    route === "GET /api/tool_requests/r1"
      ? Response.json({ jobs: [{ id: "j1" }, { id: "j1" }], implicit_collections: [] })
      : undefined,
  );
  expect(answer.value.data).toMatchObject({ output_collections: [{ id: "c1" }] });
  expect((answer.value.data as { output_collections: unknown[] }).output_collections).toHaveLength(
    1,
  );
});

it("passes on Galaxy's refusal of an input the tool does not have, and runs nothing", async () => {
  const { answer, requests } = await run((route) =>
    route === "POST /api/jobs"
      ? Response.json(
          { err_msg: "Validation problem: threshhold: Extra inputs are not permitted" },
          { status: 400 },
        )
      : undefined,
  );
  expect(answer.isError).toBe(true);
  expect(answer.text).toContain("threshhold");
  expect(requests).toEqual(["POST /api/jobs"]);
});

it("reports a request Galaxy could not turn into jobs as failed, with its reason", async () => {
  const { answer } = await run((route) => {
    if (route.endsWith("/state")) return Response.json("failed");
    if (route === "GET /api/tool_requests/r1")
      return Response.json({
        jobs: [],
        implicit_collections: [],
        state_message: { err_msg: "Dataset d9 is deleted" },
      });
    return undefined;
  });
  expect(answer.isError).toBe(true);
  expect(answer.text).toContain("Dataset d9 is deleted");
});

it("never makes an accepted run look failed when a later read fails", async () => {
  const { answer } = await run((route) =>
    route === "GET /api/jobs/j1" ? new Response("", { status: 502 }) : undefined,
  );
  expect(answer.isError).toBe(false);
  expect(answer.value).toMatchObject({
    data: { tool_request_id: "r1", incomplete: true, jobs: [{ id: "j1" }] },
    message: expect.stringContaining("Do not submit it again"),
  });
});

it("does not guess when Galaxy accepts a run without naming it, or a gateway hides the answer", async () => {
  const unnamed = await run((route) =>
    route === "POST /api/jobs" ? Response.json({}) : undefined,
  );
  expect(unnamed.answer.text).toMatch(/outcome unknown/);
  const gateway = await run((route) =>
    route === "POST /api/jobs" ? new Response("", { status: 504 }) : undefined,
  );
  expect(gateway.requests).toEqual(["POST /api/jobs"]);
  const cut = await run(
    (route) => (route === "POST /api/tools" ? Promise.reject(new Error("reset")) : undefined),
    { baseUrl: "https://usegalaxy.eu" },
  );
  for (const { answer } of [gateway, cut]) {
    expect(answer.isError).toBe(true);
    expect(answer.text).toContain("the run may have started");
  }
});

it.each([
  ["a Galaxy that never starts such requests", { baseUrl: "https://usegalaxy.eu" }, 200],
  ["a Galaxy that answers 500", {}, 500],
])("submits through the legacy endpoint on %s", async (_name, site, status) => {
  let submitted;
  const { answer, requests } = await run(
    (route, body) => {
      if (route === "POST /api/jobs") return Response.json({ err_msg: "broken" }, { status });
      if (route !== "POST /api/tools") return undefined;
      submitted = body;
      return Response.json({ jobs: [{ id: "j1" }], outputs: [{ id: "d2", output_name: "out" }] });
    },
    { ...site, inputs: { reads: { __class__: "Batch", values: [{ src: "hda", id: "d1" }] } } },
  );
  expect(submitted).toEqual({
    tool_id: "example",
    history_id: "h1",
    input_format: "21.01",
    inputs: { reads: { batch: true, values: [{ src: "hda", id: "d1" }] } },
  });
  expect(answer.value.data).toMatchObject({
    jobs: [{ id: "j1" }],
    outputs: [{ id: "d2", src: "hda", output_name: "out" }],
  });
  expect(answer.value.message).toContain("did not check the input names");
  expect(requests.includes("POST /api/jobs")).toBe(status === 500);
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
      apiKey: "key",
      fetchImpl: async () => Response.json({ id: "example", inputs }),
    },
  });
  try {
    const { value } = await callTool(service.baseUrl, "get_tool_input_template", {
      tool_id: "example",
    });
    expect(value.data).toHaveProperty("inputs_template", {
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
    });
  } finally {
    await service.stop();
  }
});
