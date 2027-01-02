import { expect, it } from "vitest";

import { galaxyReply, otherReply } from "../helpers/galaxy-reply.js";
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
        if (route === "POST /api/jobs")
          return galaxyReply("/api/jobs", { tool_request_id: "r1" }, "post");
        if (route === "GET /api/tool_requests/r1/state")
          return galaxyReply("/api/tool_requests/{id}/state", "submitted");
        if (route === "GET /api/tool_requests/r1")
          return galaxyReply("/api/tool_requests/{id}", {
            jobs: [{ id: "j1" }],
            implicit_collections: [],
          });
        if (route === "GET /api/jobs/j1")
          return galaxyReply("/api/jobs/{job_id}", {
            outputs: { out: { id: "d2", src: "hda" } },
            output_collections: { parts: { id: "c1", src: "hdca" } },
          });
        if (route === "GET /api/histories/h1/contents")
          return galaxyReply("/api/histories/{history_id}/contents", [
            { id: "d2", annotation: null },
          ]);
        if (route === "PUT /api/histories/h1/contents")
          return otherReply([{ id: "d2", annotation: body.annotation }]);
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
    if (route.endsWith("/state") && states++ === 0)
      return galaxyReply("/api/tool_requests/{id}/state", "new");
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
      ? galaxyReply("/api/tool_requests/{id}", {
          jobs: [{ id: "j1" }, { id: "j1" }],
          implicit_collections: [],
        })
      : undefined,
  );
  expect(answer.value.data).toMatchObject({ output_collections: [{ id: "c1" }] });
  expect((answer.value.data as { output_collections: unknown[] }).output_collections).toHaveLength(
    1,
  );
});

/** A run mapped over a collection that led to no job, with its output collection in this state. */
const withoutJobs = (collection: Record<string, unknown>) =>
  run((route) =>
    route === "GET /api/tool_requests/r1"
      ? galaxyReply("/api/tool_requests/{id}", {
          jobs: [],
          implicit_collections: [{ id: "c1", output_name: "out" }],
        })
      : route === "GET /api/dataset_collections/c1"
        ? galaxyReply("/api/dataset_collections/{hdca_id}", collection)
        : undefined,
  );

it("says that nothing ran when it was given a collection without datasets", async () => {
  const { answer } = await withoutJobs({ populated_state: "ok", element_count: 0 });
  expect(answer.value).toMatchObject({
    data: { jobs: [], implicit_collections: [{ id: "c1" }] },
    message: expect.stringContaining("example started no job"),
  });
});

it("fails when Galaxy could make none of the jobs for a collection's datasets", async () => {
  const reason = "One or more jobs failed during dataset initialization.";
  const { answer } = await withoutJobs({
    populated_state: "failed",
    populated_state_message: reason,
  });
  expect(answer.isError).toBe(true);
  expect(answer.text).toContain(`Galaxy could not start example: ${reason}`);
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

const noJobs = { jobs: [], implicit_collections: [] };
it.each([
  // 26.0 gives the reason as text; the API description is 26.1's, which has only the object.
  ["26.0", otherReply({ ...noJobs, state_message: "Dataset d9 is deleted" })],
  [
    "26.1",
    galaxyReply("/api/tool_requests/{id}", {
      ...noJobs,
      state_message: { err_msg: "Dataset d9 is deleted" },
    }),
  ],
])(
  "reports a request Galaxy %s could not turn into jobs as failed, with its reason",
  async (_version, request) => {
    const { answer } = await run((route) => {
      if (route.endsWith("/state")) return galaxyReply("/api/tool_requests/{id}/state", "failed");
      return route === "GET /api/tool_requests/r1" ? request : undefined;
    });
    expect(answer.isError).toBe(true);
    expect(answer.text).toContain("Dataset d9 is deleted");
  },
);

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
    route === "POST /api/jobs" ? galaxyReply("/api/jobs", {}, "post") : undefined,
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
      return otherReply({ jobs: [{ id: "j1" }], outputs: [{ id: "d2", output_name: "out" }] });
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

/** A tool as Galaxy describes it, with every kind of group. */
const grouped = {
  id: "example",
  inputs: [
    { name: "reads", type: "data" },
    {
      name: "filter",
      type: "section",
      inputs: [
        {
          name: "mode",
          type: "conditional",
          test_param: { name: "kind", type: "select" },
          cases: [
            { value: "none", inputs: [] },
            { value: "by_length", inputs: [{ name: "minimum", type: "integer" }] },
          ],
        },
      ],
    },
    {
      name: "more",
      type: "repeat",
      inputs: [
        { name: "file", type: "data" },
        { name: "tags", type: "repeat", inputs: [{ name: "tag", type: "text" }] },
      ],
    },
    // Not an item of the repeat above, whatever its name looks like.
    { name: "more_9", type: "section", inputs: [{ name: "note", type: "text" }] },
  ],
};

it("nests the flat keys of an input template before it submits them", async () => {
  let submitted;
  const { answer, requests } = await run(
    (route, body) => {
      if (route === "GET /api/tools/example") return otherReply(grouped);
      if (route === "POST /api/jobs") submitted = body.inputs;
      return undefined;
    },
    {
      inputs: {
        reads: { src: "hda", id: "d1" },
        "filter|mode|kind": "by_length",
        "filter|mode|minimum": 20,
        "more_10|file": { src: "hda", id: "d4" },
        "more_2|file": { src: "hda", id: "d3" },
        "more_2|tags_0|tag": "x",
        "more_9|note": "kept apart",
      },
    },
  );
  expect(answer.isError).toBe(false);
  expect(submitted).toEqual({
    reads: { src: "hda", id: "d1" },
    filter: { mode: { kind: "by_length", minimum: 20 } },
    more: [
      { file: { src: "hda", id: "d3" }, tags: [{ tag: "x" }] },
      { file: { src: "hda", id: "d4" } },
    ],
    more_9: { note: "kept apart" },
  });
  expect(requests[0]).toBe("GET /api/tools/example");
});

it("leaves a flat key the tool has no place for, for Galaxy to refuse by name", async () => {
  let submitted;
  const inputs = {
    "filtr|mode|kind": "none",
    "reads|id": "d1",
    "more_x|file": 1,
    filter: { mode: { kind: "none" } },
    "filter|mode|kind": "by_length",
  };
  await run(
    (route, body) => {
      if (route === "GET /api/tools/example") return otherReply(grouped);
      if (route === "POST /api/jobs") submitted = body.inputs;
      return undefined;
    },
    { inputs },
  );
  expect(submitted).toEqual(inputs);
  submitted = undefined;
  await run(
    (route, body) => {
      if (route === "GET /api/tools/example") return otherReply(grouped);
      if (route === "POST /api/jobs") submitted = body.inputs;
      return undefined;
    },
    { inputs: { "filter|mode|minimun": 20 } },
  );
  expect(submitted).toEqual({ filter: { mode: { minimun: 20 } } });
});
