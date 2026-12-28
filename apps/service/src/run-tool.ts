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
 * run_tool and get_tool_input_template, in place of galaxy-mcp's own.
 *
 * galaxy-mcp submits to Galaxy's legacy /api/tools, which drops an input it does not know and runs
 * with that parameter's default. These submit to /api/jobs in strict mode, where Galaxy refuses
 * such an input by name, and give a template in the nested shape that endpoint takes. The reply
 * has the fields galaxy-mcp's does: the jobs and the outputs to wait for.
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
const POLL_MS = 500;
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
  state_message?: unknown;
  jobs: { id: string }[];
  implicit_collections: { id: string; output_name: string }[];
}

const runInput = {
  tool_id: z.string().min(1).describe("Tool id, e.g. 'fastqc/0.74'"),
  history_id: z.string().min(1).describe("Encoded history id to run in"),
  inputs: z
    .record(z.string(), z.unknown())
    .describe(
      "Nested tool inputs, shaped as get_tool_input_template gives them: data refs as {src:'hda',id}, batches as {__class__:'Batch',values:[...]}",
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

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Galaxy's reason for a request it could not turn into jobs: a string in 26.0, an object from 26.1 on. */
const reason = (message: unknown): string =>
  typeof message === "string" && message
    ? message
    : String((message as { err_msg?: unknown } | null)?.err_msg ?? "it gave no reason");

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
    let state = "new";
    while (
      (state = String(await ask(ctx.client.GET, "/api/tool_requests/{id}/state", path))) === "new"
    ) {
      if (Date.now() + POLL_MS > deadline) return { ...run, incomplete: true };
      await pause(POLL_MS);
    }
    const request = await ask<ToolRequest>(ctx.client.GET, "/api/tool_requests/{id}", path);
    // Galaxy ends a request as submitted even when it could make none of its jobs.
    if (state === "failed" || (!request.jobs.length && !request.implicit_collections.length)) {
      failed = request;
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
  const run = await submit(args, ctx);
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
      : `Started ${args.tool_id} in history ${args.history_id}: ${run.jobs.length} job(s)${run.tool_request_id && run.jobs.length > MAX_JOBS ? `, with the outputs of the first ${MAX_JOBS} listed` : ""}. ${noted ? `Purpose saved on ${noted} output(s).` : "The purpose could not be saved on the outputs."}${run.inputs_unchecked ? " This Galaxy did not check the input names and runs with the default for one it does not know: compare the parameters in get_job_details with what you sent." : ""}`,
  }),
};

// The template in the tool request API's nested shape: a section is an object, a conditional an
// object holding its test parameter, a repeat an array, with each parameter's declared default.
type Param = Record<string, unknown>;
const MAX_OPTIONS = 25;
const params = (value: unknown): Param[] =>
  (Array.isArray(value) ? value : []).filter((p): p is Param => p != null && typeof p === "object");

function optionValues(p: Param): unknown[] {
  return (Array.isArray(p.options) ? p.options : [])
    .slice(0, MAX_OPTIONS)
    .map((o) => (Array.isArray(o) && o.length > 1 ? o[1] : o));
}

const optionsTruncated = (p: Param) => Array.isArray(p.options) && p.options.length > MAX_OPTIONS;

function numericValue(value: unknown): number | undefined {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return undefined;
  const number = Number(value);
  return Number.isFinite(number) ? number : undefined;
}

/** Whether a flag is set; Galaxy gives those of a group tag parameter as the tool's XML has them, as text. */
const isSet = (flag: unknown) => String(flag).toLowerCase() === "true";

/**
 * A parameter's default as the tool request API takes it. Galaxy describes some defaults as its
 * form takes them instead: one choice of a multiple select without its list, column numbers as
 * text ("1,2"), and the single choice of a tree as a list.
 */
function placeholder(p: Param): unknown {
  const value = describedDefault(p);
  if (value === null || p.type === "data" || p.type === "data_collection") return value;
  const isColumn = p.type === "data_column";
  const item = (one: unknown) => (isColumn ? (numericValue(one) ?? one) : one);
  if (!isSet(p.multiple)) return item(Array.isArray(value) ? value[0] : value);
  const values = isColumn && typeof value === "string" ? value.split(",") : value;
  return (Array.isArray(values) ? values : [values]).map(item);
}

/** Types whose empty default means none; the tool request API refuses "" for them. */
const typesWithoutEmptyValue = new Set<unknown>(["data_column", "color", "directory_uri"]);

function describedDefault(p: Param): unknown {
  const ptype = p.type;
  if (ptype === "data") {
    const ref = { src: "hda", id: "<dataset_id>" };
    return p.multiple === true ? [ref] : ref;
  }
  if (ptype === "data_collection") return { src: "hdca", id: "<collection_id>" };
  const given = p.value === "" && typesWithoutEmptyValue.has(ptype) ? null : p.value;
  if (isSet(p.optional) && given === null) return null;
  const value = given ?? p.default;
  if (ptype === "integer" || ptype === "float") {
    const min = numericValue(p.min) ?? -Infinity;
    const max = numericValue(p.max) ?? Infinity;
    const declared = numericValue(value);
    const valid = (n: number) =>
      n >= min && n <= max && (ptype !== "integer" || Number.isInteger(n));
    if (declared !== undefined && valid(declared)) return declared;
    const fallback = Math.max(min, Math.min(max, 0));
    return Number.isFinite(fallback) && valid(fallback) ? fallback : "<value>";
  }
  if (value !== undefined) return value;
  if (ptype === "select") {
    const selected = (Array.isArray(p.options) ? p.options : [])
      .filter((o) => Array.isArray(o) && o[2] === true)
      .map((o) => (o as unknown[])[1]);
    if (p.multiple === true) return selected;
    if (selected.length) return selected[0];
    const choices = optionValues(p);
    return choices.length > 0 ? choices[0] : "<choice>";
  }
  if (ptype === "boolean") return false;
  return "<value>";
}

function fillParam(p: Param): unknown {
  const ptype = p.type;
  if (ptype === "repeat") {
    const count = Math.min(
      numericValue(p.max) ?? Infinity,
      Math.max(numericValue(p.min) ?? 0, numericValue(p.default) ?? 1),
    );
    return Array.from({ length: count }, () => buildInputTemplate(params(p.inputs)));
  }
  if (ptype === "section") return buildInputTemplate(params(p.inputs));
  if (ptype === "conditional") {
    const tp = (p.test_param ?? {}) as Param;
    const tpName = tp.name;
    const cases = params(p.cases);
    const selected = placeholder(tp);
    const trueValue = tp.truevalue ?? "true";
    const falseValue = tp.falsevalue ?? "false";
    const caseValue =
      tp.type === "boolean" ? (selected === true ? trueValue : falseValue) : selected;
    const active = cases.find((c) => String(c.value) === String(caseValue)) ?? cases[0];
    let selector = active?.value ?? selected;
    if (tp.type === "boolean")
      selector = active ? String(active.value) === String(trueValue) : selected;
    return {
      ...buildInputTemplate(params(active?.inputs)),
      ...(typeof tpName === "string" && tpName ? { [tpName]: selector } : {}),
    };
  }
  return placeholder(p);
}

function buildInputTemplate(inputs: Param[]): Record<string, unknown> {
  return Object.fromEntries(
    inputs.filter((p) => typeof p.name === "string").map((p) => [p.name as string, fillParam(p)]),
  );
}

function summarizeParam(p: Param): Param {
  const ptype = p.type ?? p.model_class;
  const out: Param = { name: p.name, type: ptype };
  if (p.optional != null) out.optional = p.optional;
  for (const key of [
    "label",
    "value",
    "default",
    "min",
    "max",
    "multiple",
    "truevalue",
    "falsevalue",
  ]) {
    if (p[key] !== undefined) out[key] = p[key];
  }
  if (ptype === "repeat") {
    out.repeat_key_hint = `${String(p.name)}[0].<param>`;
    out.children = params(p.inputs).map(summarizeParam);
  } else if (ptype === "section") {
    out.section_key_hint = `${String(p.name)}.<param>`;
    out.children = params(p.inputs).map(summarizeParam);
  } else if (ptype === "conditional") {
    const tp = (p.test_param ?? {}) as Param;
    const selector: Param = {
      ...summarizeParam(tp),
      choices: optionValues(tp),
      key_hint: `${String(p.name)}.${String(tp.name)}`,
    };
    if (optionsTruncated(tp)) selector.choices_truncated = true;
    out.selector = selector;
    out.cases = params(p.cases).map((c) => ({
      when: c.value,
      params: params(c.inputs).map(summarizeParam),
    }));
  } else if (ptype === "select") {
    out.choices = optionValues(p);
    if (optionsTruncated(p)) out.choices_truncated = true;
  }
  return out;
}

const templateInput = { tool_id: z.string().min(1).describe("Tool id, e.g. 'fastqc/0.74'") };

const getToolInputTemplateOp: Operation<
  typeof templateInput,
  { tool_id: string; inputs_template: Record<string, unknown>; parameters: Param[] }
> = {
  name: "get_tool_input_template",
  domain: "tools",
  summary:
    "Return a ready-to-fill inputs skeleton for a Galaxy tool, plus a compact parameter summary. Call before run_tool when unsure how to shape inputs.",
  input: templateInput,
  async run({ tool_id: id }, ctx) {
    const tool = await ask<Param>(ctx.client.GET, "/api/tools/{tool_id}", {
      params: { path: { tool_id: id }, query: { io_details: true, link_details: false } },
    });
    const inputs = params(tool.inputs);
    return {
      tool_id: id,
      inputs_template: buildInputTemplate(inputs),
      parameters: inputs.map(summarizeParam),
    };
  },
  project: (out) => ({
    message: `Input template for ${out.tool_id} (${out.parameters.length} top-level param(s))`,
  }),
};

/** Registers both tools on galaxy-mcp's server, which was built without its own. */
export function registerRunTool(
  server: McpServer,
  serverParameter: { server: z.ZodType },
  galaxyFor: (
    name: string | undefined,
  ) => { name: string; ctx: GalaxyContext } | { refusal: string },
): void {
  for (const operation of [runToolOp, getToolInputTemplateOp]) {
    const { name, summary, input } = operation;
    server.registerTool(
      name,
      {
        description: summary,
        inputSchema: z.object({ ...input, ...serverParameter }).strict(),
        annotations: { readOnlyHint: operation.readOnly !== false, destructiveHint: false },
        _meta: { ui: { visibility: ["model"] } },
      },
      async (given: Record<string, unknown>, { signal }): Promise<CallToolResult> => {
        const { server: site, ...args } = given;
        const galaxy = galaxyFor(site as string | undefined);
        const result =
          "refusal" in galaxy
            ? { success: false, message: galaxy.refusal }
            : await runWithEnvelope(operation as never, args as never, { ...galaxy.ctx, signal });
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
}
