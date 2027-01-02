import { setTimeout as sleep } from "node:timers/promises";

import {
  classifyHttp,
  GalaxyError,
  runWithEnvelope,
  updatePurpose,
  type GalaxyContext,
  type Operation,
} from "@galaxyproject/galaxy-ops";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

/**
 * run_tool, in place of galaxy-mcp's own.
 *
 * galaxy-mcp submits to Galaxy's legacy /api/tools, which drops an input it does not know and runs
 * with that parameter's default. This submits to /api/jobs in strict mode, where Galaxy refuses
 * such an input by name. That endpoint takes nested inputs only, so the flat keys of galaxy-mcp's
 * get_tool_input_template are nested first. The reply has the fields galaxy-mcp's does: the jobs
 * and the outputs to wait for.
 *
 * Where that endpoint is broken, runs go through the legacy one after all: always on the Galaxies in
 * legacySubmissionHosts, and elsewhere when Galaxy answers /api/jobs with a 500 of its own. The
 * reply to such a run says that the input names were not checked.
 */

/**
 * Galaxies whose tool request API accepts a request and never starts it. usegalaxy.eu, December
 * 2026: requests stay "new" with no jobs, and some tools answer 500, while /api/tools runs them.
 */
const legacySubmissionHosts = new Set(["usegalaxy.eu"]);

/** How long a run waits for Galaxy to turn the accepted request into jobs, and how often it asks. */
const EXPAND_MS = 25_000;
/** Galaxy usually takes a request within a second or two: look soon, then less often. */
const FIRST_POLL_MS = 100;
const LONGEST_POLL_MS = 500;
/** A tool mapped over a collection can make hundreds of jobs; the outputs of the first are listed. */
const MAX_JOBS = 20;

type Answer<T> = Promise<{ data?: T; error?: unknown; response: Response }>;
type Send = <T>(path: string, init: unknown) => Answer<T>;

/** One request to an endpoint, some of which Galaxy's OpenAPI description leaves out; throws unless Galaxy answers it. */
async function ask<T>(send: unknown, path: string, init: unknown): Promise<T> {
  const { data, error, response } = await (send as Send)<T>(path, init);
  if (!response.ok || error || data == null) throw classifyHttp(response.status, error);
  return data;
}

/** Galaxy's own refusals and failures carry err_msg; a proxy's do not. */
const fromGalaxy = (error: unknown) =>
  (error as { err_msg?: unknown } | null | undefined)?.err_msg !== undefined;

/**
 * Sends a run. When the answer is lost, Galaxy may have the run all the same, so the error says so:
 * a plain failure would be tried again, and the tool would run twice.
 */
async function send<T extends { error?: unknown; response: Response }>(
  request: Promise<T>,
): Promise<T> {
  const lost = (why: string) =>
    new GalaxyError(
      `Galaxy's answer was lost (${why}), so the run may have started. Look for it with get_history_contents before submitting it again.`,
    );
  const answer = await request.catch((error: unknown) => {
    throw lost(error instanceof Error ? error.message : String(error));
  });
  const { status } = answer.response;
  if (status === 408 || (status >= 500 && !fromGalaxy(answer.error))) throw lost(`HTTP ${status}`);
  return answer;
}

interface Output {
  id: string;
  src: "hda" | "hdca";
  output_name?: string;
}
interface ToolRun {
  tool_request_id?: string;
  /** Present when not all jobs and outputs could be read before the reply. */
  incomplete?: true;
  /** Present when the legacy route took the run, which drops an input it does not know. */
  inputs_unchecked?: true;
  jobs: { id: string }[];
  outputs: Output[];
  output_collections: Output[];
  implicit_collections: Output[];
}
interface ToolRequest {
  state: string;
  state_message?: string | { err_msg?: string } | null;
  jobs: { id: string }[];
  implicit_collections: { id: string; output_name: string }[];
}

const runInput = {
  tool_id: z.string().min(1).describe("Tool id, e.g. 'fastqc/0.74'"),
  history_id: z.string().min(1).describe("Encoded history id to run in"),
  inputs: z
    .record(z.string(), z.unknown())
    .describe(
      "Tool inputs, keyed as get_tool_input_template gives them ('section|param', 'repeat_0|param') or nested: data refs as {src:'hda',id}, batches as {__class__:'Batch',values:[...]}",
    ),
  tool_version: z.string().optional().describe("Optional explicit tool version"),
  purpose: z
    .string()
    .trim()
    .min(1)
    .max(300)
    .refine((value) => !/\p{Cc}/u.test(value), "One paragraph, no line breaks")
    .describe(
      "Why this run is submitted, as briefly as makes it clear, e.g. 'Check read quality before trimming'. Saved as an annotation on the outputs so the reason stays visible in Galaxy. Anyone the history is shared with can read it: state the analysis purpose only, no personal details.",
    ),
};
type RunInput = z.infer<z.ZodObject<typeof runInput>>;

interface Param {
  name?: string;
  type?: string;
  inputs?: Param[];
  test_param?: Param;
  cases?: { inputs?: Param[] }[];
}

/** What a section, a repeat or a conditional holds, in any of its cases. */
const within = ({ inputs, test_param: test, cases }: Param): Param[] => [
  ...(inputs ?? []),
  ...(test ? [test] : []),
  ...(cases ?? []).flatMap((one) => one.inputs ?? []),
];

/**
 * {"section|param": 1, "repeat_0|param": 2} as {section: {param: 1}, repeat: [{param: 2}]}. A key
 * the tool has no group for stays as it is, and so does one for a group also given whole: Galaxy
 * refuses those by name.
 */
function nestInputs(params: Param[], inputs: Record<string, unknown>) {
  const nested: Record<string, unknown> = {};
  const groups = new Map<
    string,
    { repeat: boolean; params: Param[]; items: Map<number, Record<string, unknown>> }
  >();
  for (const [key, value] of Object.entries(inputs)) {
    const [, head = "", rest = ""] = /^([^|]+)\|(.+)$/s.exec(key) ?? [];
    const [, repeated, index] = /^(.+)_(\d+)$/s.exec(head) ?? [];
    const named = (name: string | undefined, ...types: string[]) =>
      params.filter((param) => param.name === name && types.includes(param.type ?? ""));
    const plain = named(head, "section", "conditional");
    const found = plain.length ? plain : named(repeated, "repeat");
    const name = found[0]?.name;
    if (name === undefined || Object.hasOwn(inputs, name)) {
      nested[key] = value;
      continue;
    }
    const group = groups.get(name) ?? {
      repeat: !plain.length,
      params: found.flatMap(within),
      items: new Map(),
    };
    groups.set(name, group);
    const at = group.repeat ? Number(index) : 0;
    group.items.set(at, { ...group.items.get(at), [rest]: value });
  }
  for (const [name, { repeat, params: inner, items }] of groups) {
    const filled = [...items]
      .sort(([a], [b]) => a - b)
      .map(([, item]): unknown => nestInputs(inner, item));
    nested[name] = repeat ? filled : filled[0];
  }
  return nested;
}

/** The run with its inputs nested. Only flat keys need the tool's description. */
async function withNestedInputs(args: RunInput, ctx: GalaxyContext): Promise<RunInput> {
  if (!Object.keys(args.inputs).some((key) => key.includes("|"))) return args;
  const tool = await ask<Param>(ctx.client.GET, "/api/tools/{tool_id}", {
    params: {
      path: { tool_id: args.tool_id },
      query: {
        io_details: true,
        link_details: false,
        ...(args.tool_version !== undefined && { tool_version: args.tool_version }),
      },
    },
  });
  return { ...args, inputs: nestInputs(tool.inputs ?? [], args.inputs) };
}

/** Batches as the legacy route takes them, {batch: true, values}, in place of the tool request API's {__class__: "Batch", values}. */
function legacyInputs(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(legacyInputs);
  if (value === null || typeof value !== "object") return value;
  const entries = Object.entries(value).map(([key, item]) => [key, legacyInputs(item)] as const);
  const object = Object.fromEntries(entries.filter(([key]) => key !== "__class__"));
  return (value as { __class__?: unknown }).__class__ === "Batch"
    ? { ...object, batch: true }
    : Object.fromEntries(entries);
}

type Listed = { id?: unknown; output_name?: unknown }[] | undefined;
const listed = (items: Listed, src: Output["src"]): Output[] =>
  (items ?? []).flatMap(({ id, output_name: name }) =>
    typeof id === "string"
      ? [{ id, src, ...(typeof name === "string" && { output_name: name }) }]
      : [],
  );

async function submitLegacy(args: RunInput, ctx: GalaxyContext): Promise<ToolRun> {
  const {
    data: reply,
    error,
    response,
  } = await send(
    (ctx.client.POST as unknown as Send)<{
      jobs?: { id: string }[];
      outputs?: Listed;
      output_collections?: Listed;
      implicit_collections?: Listed;
    }>("/api/tools", {
      body: {
        tool_id: args.tool_id,
        ...(args.tool_version !== undefined && { tool_version: args.tool_version }),
        history_id: args.history_id,
        inputs: legacyInputs(args.inputs),
        // The nested input format, the one Galaxy's own tool form sends.
        input_format: "21.01",
      },
    }),
  );
  if (!response.ok || error || reply == null) throw classifyHttp(response.status, error);
  if (!reply.jobs?.length)
    throw new GalaxyError(
      `Galaxy reported no jobs for tool ${args.tool_id} in history ${args.history_id}; check the history before submitting again.`,
    );
  return {
    inputs_unchecked: true,
    jobs: reply.jobs.map(({ id }) => ({ id })),
    outputs: listed(reply.outputs, "hda"),
    output_collections: listed(reply.output_collections, "hdca"),
    implicit_collections: listed(reply.implicit_collections, "hdca"),
  };
}

/** Galaxy's reason for a request it could not turn into jobs: a string in 26.0, an object from 26.1 on. */
const reason = (message: ToolRequest["state_message"]) =>
  (typeof message === "string" ? message : message?.err_msg) || "it gave no reason";

async function submit(args: RunInput, ctx: GalaxyContext): Promise<ToolRun> {
  if (ctx.baseUrl !== undefined && legacySubmissionHosts.has(new URL(ctx.baseUrl).hostname))
    return submitLegacy(args, ctx);
  const { data, error, response } = await send(
    ctx.client.POST("/api/jobs", {
      body: {
        tool_id: args.tool_id,
        ...(args.tool_version !== undefined && { tool_version: args.tool_version }),
        history_id: args.history_id,
        inputs: args.inputs,
        strict: true,
        send_email_notification: false,
      },
    }),
  );
  // A 500 of Galaxy's own (send refuses a proxy's) leaves no request that will run, so the legacy route can take it.
  if (response.status === 500) return submitLegacy(args, ctx);
  if (error || !data) throw classifyHttp(response.status, error);
  const id: unknown = data.tool_request_id;
  if (typeof id !== "string" || !id.trim())
    throw new GalaxyError(
      `Galaxy returned no tool request id for tool ${args.tool_id} in history ${args.history_id}; submission outcome unknown; do not resubmit automatically.`,
    );
  return readRun(id, args.tool_id, ctx);
}

/**
 * The jobs and outputs of an accepted request. From here on the run is under way whatever a read
 * says, so a slow or failed read must not look like a failed run, which would be submitted again:
 * the reply then holds what is known, marked incomplete.
 */
async function readRun(id: string, toolId: string, ctx: GalaxyContext): Promise<ToolRun> {
  const run: ToolRun = {
    tool_request_id: id,
    jobs: [],
    outputs: [],
    output_collections: [],
    implicit_collections: [],
  };
  const path = { params: { path: { id } } };
  let failed: ToolRequest | undefined;
  try {
    const deadline = Date.now() + EXPAND_MS;
    let request: ToolRequest;
    let pause = FIRST_POLL_MS;
    while (
      (request = await ask<ToolRequest>(ctx.client.GET, "/api/tool_requests/{id}", path)).state ===
      "new"
    ) {
      if (Date.now() + pause > deadline) return { ...run, incomplete: true };
      await sleep(pause, undefined, { signal: ctx.signal });
      pause = Math.min(pause * 1.5, LONGEST_POLL_MS);
    }
    // Galaxy ends a request as submitted even when it could make none of its jobs. A run mapped over a
    // collection then has output collections marked failed; over an empty one they are fine, and empty.
    const [collection] = request.jobs.length ? [] : request.implicit_collections;
    const mapped =
      collection &&
      (await ask<{ populated_state: string; populated_state_message: string | null }>(
        ctx.client.GET,
        "/api/dataset_collections/{hdca_id}",
        { params: { path: { hdca_id: collection.id } } },
      ));
    if (request.state === "failed" || (!request.jobs.length && !mapped)) {
      failed = request;
    } else if (mapped?.populated_state === "failed") {
      failed = { ...request, state_message: mapped.populated_state_message };
    } else {
      run.jobs = request.jobs.map((job) => ({ id: job.id }));
      run.implicit_collections = listed(request.implicit_collections, "hdca");
      for (const job of run.jobs.slice(0, MAX_JOBS)) {
        const made = await ask<
          Record<"outputs" | "output_collections", Record<string, { id: string }>>
        >(ctx.client.GET, "/api/jobs/{id}", { params: { path: { id: job.id } } });
        const named = (outputs: Record<string, { id: string }> | undefined) =>
          Object.entries(outputs ?? {}).map(([name, output]) => ({
            id: output.id,
            output_name: name,
          }));
        run.outputs.push(...listed(named(made.outputs), "hda"));
        run.output_collections.push(...listed(named(made.output_collections), "hdca"));
      }
      // Each job of a run mapped over a collection names the collection they fill together.
      run.output_collections = [
        ...new Map(run.output_collections.map((made) => [made.id, made])).values(),
      ];
    }
  } catch {
    return { ...run, incomplete: true };
  }
  if (failed)
    throw new GalaxyError(`Galaxy could not start ${toolId}: ${reason(failed.state_message)}`);
  return run;
}

/** Runs the tool, then saves the purpose on its outputs. A purpose that fails never fails the run. */
async function runTool(args: RunInput, ctx: GalaxyContext): Promise<ToolRun & { noted: number }> {
  const run = await submit(await withNestedInputs(args, ctx), ctx);
  const datasetIds = run.outputs.map(({ id }) => id);
  let noted = 0;
  if (datasetIds.length)
    try {
      const saved = await updatePurpose(
        { historyId: args.history_id, datasetIds, purpose: args.purpose },
        ctx,
      );
      noted = saved.updated.length;
    } catch {
      // The run stands; the message says that no output kept the purpose.
    }
  return { ...run, noted };
}

const runToolOp: Operation<typeof runInput, ToolRun & { noted: number }> = {
  name: "run_tool",
  domain: "tools",
  summary:
    "Run a Galaxy tool, with inputs shaped as get_tool_input_template gives them. Galaxy refuses an input it does not know; where it cannot check, the reply says so. " +
    "Answers with the jobs and outputs Galaxy made, without waiting for them to finish: follow them with wait_for_datasets, or get_job_details for a failed one, and do not submit again while they run. " +
    "Give purpose, why, as briefly as makes it clear; it is saved on the outputs.",
  input: runInput,
  readOnly: false,
  run: runTool,
  project: ({ noted, ...run }, args) => ({
    data: run,
    message: run.incomplete
      ? `Galaxy accepted the run of ${args.tool_id}, but not all of its jobs and outputs could be read yet. Do not submit it again: it can still start, and would then run twice. Look for it with get_history_contents.`
      : !run.jobs.length
        ? // Galaxy 26.0 takes a collection that is not filled yet for an empty one.
          `${args.tool_id} started no job: the collection in its inputs holds no datasets. If the step that fills it is still running, call get_collection_details on it until its state is ok, then run this again: the empty collection made now stays empty.`
        : `Started ${args.tool_id} in history ${args.history_id}: ${run.jobs.length} job(s)${run.tool_request_id && run.jobs.length > MAX_JOBS ? `, with the outputs of the first ${MAX_JOBS} listed` : ""}. ${noted ? `Purpose saved on ${noted} output(s).` : "The purpose could not be saved on the outputs."}${run.inputs_unchecked ? " This Galaxy did not check the input names and runs with the default for one it does not know: compare the parameters in get_job_details with what you sent." : ""}`,
  }),
};

/** galaxy-mcp describes `server` in its listing, as it does for its own tools. */
const wireInput = z.strictObject({ ...runInput, server: z.string().optional() });

/** Registers run_tool on galaxy-mcp's server, which was built without its own. */
export function registerRunTool(
  server: McpServer,
  galaxyFor: (
    name: string | undefined,
  ) => { name: string; ctx: GalaxyContext } | { refusal: string },
): void {
  const { name, summary } = runToolOp;
  server.registerTool(
    name,
    {
      description: summary,
      inputSchema: wireInput,
      annotations: { readOnlyHint: false, destructiveHint: false },
      _meta: { ui: { visibility: ["model"] } },
    },
    async (given: Record<string, unknown>, { signal }): Promise<CallToolResult> => {
      const { server: site, ...args } = given;
      const galaxy = galaxyFor(site as string | undefined);
      const result =
        "refusal" in galaxy
          ? { success: false, message: galaxy.refusal }
          : await runWithEnvelope(runToolOp, args as RunInput, { ...galaxy.ctx, signal });
      // Worded and shaped as galaxy-mcp's own results are.
      return result.success && "name" in galaxy
        ? {
            content: [{ type: "text", text: JSON.stringify({ ...result, server: galaxy.name }) }],
          }
        : {
            content: [{ type: "text", text: `Error calling tool '${name}': ${result.message}` }],
            isError: true,
          };
    },
  );
}
