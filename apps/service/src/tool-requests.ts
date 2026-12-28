import {
  classifyHttp,
  GalaxyError,
  isJobSuccess,
  isJobTerminal,
  type AnyOperation,
  type GalaxyContext,
  type ImplicitCollectionRef,
  type JobDetail,
  type Operation,
} from "@galaxyproject/galaxy-ops";
import { z } from "zod";

/**
 * Tool runs through Galaxy's tool request API (POST /api/jobs, strict), answered as soon as Galaxy
 * accepts the request, plus the read of a request's progress and a template in the nested shape
 * that API takes. galaxy-ops' own run_tool posts to the legacy /api/tools (still so in 0.5), and
 * its tool request path waits for the jobs to finish, so these live here, in place of the patch
 * this service used to apply to galaxy-ops, until galaxy-ops offers them.
 *
 * Where the tool request API is broken, runs go through the legacy /api/tools instead: always on
 * the Galaxies in legacySubmissionHosts, and elsewhere when /api/jobs answers 500. That route starts
 * jobs at once and makes no tool request, so a run's handle is then "jobs:" and its job ids, and
 * the reads below take it in place of a tool request id.
 */

/**
 * Galaxies whose tool request API accepts a request and never starts it. usegalaxy.eu, December
 * 2026: requests stay "new" with no jobs, and some tools answer 500, while /api/tools runs them.
 */
const legacySubmissionHosts = new Set(["usegalaxy.eu"]);
const LEGACY_RUN = "jobs:";

/** The job ids a legacy run's handle names, or undefined for a tool request id. */
export function legacyRunJobs(id: string): string[] | undefined {
  if (!id.startsWith(LEGACY_RUN)) return undefined;
  const jobs = id.slice(LEGACY_RUN.length).split(",");
  return jobs.length > 0 && jobs.every((job) => /^[A-Za-z0-9]+$/.test(job)) ? jobs : undefined;
}

type Read<T> = { data?: T; error?: unknown; response: Response };
const answered = <T>(data: T): Read<T> => ({ data, response: new Response(null, { status: 200 }) });

/** Galaxy's record of a tool request; for a legacy run, what its handle says: submitted, with its jobs. */
export async function readToolRequest(
  ctx: GalaxyContext,
  id: string,
): Promise<Read<ToolRequestDetail>> {
  const jobs = legacyRunJobs(id);
  if (jobs)
    return answered({
      state: "submitted",
      jobs: jobs.map((job) => ({ id: job })),
      implicit_collections: [],
    });
  return (await ctx.client.GET("/api/tool_requests/{id}", {
    params: { path: { id } },
  })) as Read<ToolRequestDetail>;
}

/** A tool request's state; a legacy run's jobs exist from the start, so it is "submitted". */
export async function readToolRequestState(ctx: GalaxyContext, id: string): Promise<Read<unknown>> {
  if (legacyRunJobs(id)) return answered("submitted");
  return (await ctx.client.GET("/api/tool_requests/{id}/state", {
    params: { path: { id } },
  })) as Read<unknown>;
}

/** A request Galaxy accepted and will expand into jobs; resume it rather than submitting again. */
export interface ToolRequestRecovery {
  toolRequestId: string;
  toolId?: string;
  historyId?: string;
  jobIds: string[];
}

interface ToolSubmission {
  toolRequestId: string;
  toolId: string;
  historyId: string;
  state: "accepted";
}

interface ToolRequestStatus {
  toolRequestId: string;
  requestState: string;
  state: "pending" | "ok" | "error" | "empty";
  stateMessage?: unknown;
  jobs: JobDetail[];
  implicitCollections: ImplicitCollectionRef[];
}

interface ToolRequestDetail {
  state?: unknown;
  state_message?: unknown;
  jobs: { id: string }[];
  implicit_collections: ImplicitCollectionRef[];
  request?: { tool_id?: unknown; history_id?: unknown };
}

/** A failure that still names the request, so a caller resumes it instead of submitting again. */
function tracked(
  error: unknown,
  recovery: ToolRequestRecovery,
): GalaxyError & { recovery: ToolRequestRecovery } {
  const result = (
    error instanceof GalaxyError
      ? error
      : new GalaxyError(error instanceof Error ? error.message : String(error), { cause: error })
  ) as GalaxyError & { recovery: ToolRequestRecovery };
  result.recovery = recovery;
  return result;
}

const runInput = {
  toolId: z.string().describe("Tool id, e.g. 'fastqc/0.74'"),
  historyId: z.string().describe("Encoded history id to run in"),
  inputs: z
    .record(z.string(), z.unknown())
    .describe(
      "Nested tool inputs: data refs as {src:'hda',id}, batches as {__class__:'Batch',values:[...]}",
    ),
  toolVersion: z.string().optional().describe("Optional explicit tool version"),
};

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

async function submitLegacy(
  args: z.infer<z.ZodObject<typeof runInput>>,
  ctx: GalaxyContext,
): Promise<ToolSubmission> {
  // The nested "21.01" input format is the one Galaxy's tool form sends.
  const post = ctx.client.POST as unknown as (
    path: string,
    init: unknown,
  ) => Promise<Read<{ jobs?: { id?: unknown }[] }>>;
  const { data, error, response } = await post("/api/tools", {
    body: {
      tool_id: args.toolId,
      ...(args.toolVersion !== undefined && { tool_version: args.toolVersion }),
      history_id: args.historyId,
      inputs: legacyInputs(args.inputs),
      input_format: "21.01",
    },
  });
  if (error || !data) throw classifyHttp(response.status, error);
  const jobs = (data.jobs ?? []).map((job) => job.id);
  if (
    jobs.length === 0 ||
    !jobs.every((job): job is string => typeof job === "string" && /^[A-Za-z0-9]+$/.test(job))
  ) {
    throw new GalaxyError(
      `Galaxy reported no usable jobs for tool ${args.toolId} in history ${args.historyId}; check the history before submitting again.`,
    );
  }
  return {
    toolRequestId: LEGACY_RUN + jobs.join(","),
    toolId: args.toolId,
    historyId: args.historyId,
    state: "accepted",
  };
}

function usesLegacySubmission(ctx: GalaxyContext): boolean {
  try {
    return ctx.baseUrl !== undefined && legacySubmissionHosts.has(new URL(ctx.baseUrl).hostname);
  } catch {
    return false;
  }
}

async function submitToolRequest(
  args: z.infer<z.ZodObject<typeof runInput>>,
  ctx: GalaxyContext,
): Promise<ToolSubmission> {
  if (usesLegacySubmission(ctx)) return submitLegacy(args, ctx);
  const submit = await ctx.client.POST("/api/jobs", {
    body: {
      tool_id: args.toolId,
      ...(args.toolVersion !== undefined && { tool_version: args.toolVersion }),
      history_id: args.historyId,
      inputs: args.inputs,
      strict: true,
      send_email_notification: false,
    },
  });
  // A 500 from Galaxy itself leaves no request that will run, so the legacy route can take the run.
  // A gateway's 502-504 may hide a request Galaxy accepted, so those are not retried.
  if (submit.response.status === 500) return submitLegacy(args, ctx);
  if (submit.error || !submit.data) throw classifyHttp(submit.response.status, submit.error);
  const toolRequestId: unknown = submit.data.tool_request_id;
  if (typeof toolRequestId !== "string" || !toolRequestId.trim()) {
    throw new GalaxyError(
      `Galaxy returned no tool request id for tool ${args.toolId} in history ${args.historyId}; submission outcome unknown; do not resubmit automatically.`,
    );
  }
  return { toolRequestId, toolId: args.toolId, historyId: args.historyId, state: "accepted" };
}

const submitToolOp: Operation<typeof runInput, ToolSubmission> = {
  name: "run_tool",
  domain: "tools",
  summary:
    "Submit nested tool inputs and return an accepted request handle immediately. Pass the returned toolRequestId as runId to get_run_status for progress and outputs; do not submit again while that run is pending.",
  input: runInput,
  readOnly: false,
  run: submitToolRequest,
  project: (o) => ({
    message: legacyRunJobs(o.toolRequestId)
      ? `Galaxy started job(s) for ${o.toolId}; run handle ${o.toolRequestId}; execution is not yet complete.`
      : `Tool request ${o.toolRequestId} accepted; execution is not yet complete.`,
  }),
};

/** One read of a request and its jobs; never submits or waits. */
export async function getToolRequestStatus(
  { toolRequestId: id }: { toolRequestId: string },
  ctx: GalaxyContext,
): Promise<ToolRequestStatus> {
  const recovery: ToolRequestRecovery = { toolRequestId: id, jobIds: [] };
  try {
    const { data: detail, error, response } = await readToolRequest(ctx, id);
    if (error || !detail) throw classifyHttp(response.status, error);
    const refs = detail.jobs ?? [];
    recovery.jobIds = refs.map((ref) => ref.id);
    if (typeof detail.request?.tool_id === "string") recovery.toolId = detail.request.tool_id;
    if (typeof detail.request?.history_id === "string")
      recovery.historyId = detail.request.history_id;
    const jobs: JobDetail[] = [];
    for (const ref of refs) {
      const job = await ctx.client.GET("/api/jobs/{job_id}", {
        params: { path: { job_id: ref.id } },
      });
      if (job.error || !job.data) throw classifyHttp(job.response.status, job.error);
      jobs.push(job.data as JobDetail);
    }
    const requestState = String(detail.state);
    const failed =
      requestState === "failed" ||
      jobs.some((job) => isJobTerminal(job.state ?? "") && !isJobSuccess(job.state ?? ""));
    const complete =
      requestState === "submitted" &&
      jobs.length > 0 &&
      jobs.every((job) => isJobSuccess(job.state ?? ""));
    const empty = requestState === "submitted" && jobs.length === 0;
    return {
      toolRequestId: id,
      requestState,
      state: failed ? "error" : empty ? "empty" : complete ? "ok" : "pending",
      stateMessage: detail.state_message,
      jobs,
      implicitCollections: detail.implicit_collections ?? [],
    };
  } catch (error) {
    throw tracked(error, recovery);
  }
}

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

const templateInput = { toolId: z.string().describe("tool id") };

const getToolInputTemplateOp: Operation<
  typeof templateInput,
  { tool_id: string; inputs_template: Record<string, unknown>; parameters: Param[] }
> = {
  name: "get_tool_input_template",
  domain: "tools",
  summary:
    "Return a ready-to-fill inputs skeleton for a Galaxy tool, plus a compact parameter summary. Call before run_tool when unsure how to shape inputs.",
  input: templateInput,
  async run(i, ctx) {
    // The tool record is not in Galaxy's OpenAPI description, so read it untyped.
    const get = ctx.client.GET as unknown as (
      path: string,
      init: unknown,
    ) => Promise<{ data?: Param; error?: unknown; response: Response }>;
    const { data, error, response } = await get("/api/tools/{tool_id}", {
      params: { path: { tool_id: i.toolId }, query: { io_details: true, link_details: false } },
    });
    if (error || data == null) throw classifyHttp(response.status, error);
    const inputs = params(data.inputs);
    return {
      tool_id: i.toolId,
      inputs_template: buildInputTemplate(inputs),
      parameters: inputs.map(summarizeParam),
    };
  },
  project: (out, i) => ({
    message: `Input template for ${i.toolId} (${out.parameters.length} top-level param(s))`,
  }),
};

/** The operations above, standing in for galaxy-ops' own run_tool and get_tool_input_template. */
export const toolRequestOperations: AnyOperation[] = [
  submitToolOp,
  getToolInputTemplateOp,
] as unknown as AnyOperation[];
