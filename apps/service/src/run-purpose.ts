import type { GalaxyContext } from "@galaxyproject/galaxy-ops";
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import { createRequestGalaxyContext, instanceInput, sourceOutput, withGalaxy, type GalaxyConnection } from "./galaxy-connection.js";

// Galaxy accepts no note when a run is submitted or a history is created. So the reason is
// written afterwards as an annotation, where it stays visible in Galaxy next to the result:
// on a new history at once, on a run's outputs once Galaxy has turned the request into jobs.

const purpose = (max: number, what: string) => z.string().trim().min(1).max(max).refine(value => !/\p{Cc}/u.test(value), "One paragraph, no line breaks")
  .describe(`${what} Saved as an annotation so the reason stays visible in Galaxy. Anyone the history is shared with can read it: state the analysis purpose only, no personal details.`);
export const runPurposeInput = purpose(300, "Why this run is submitted, as briefly as makes it clear, e.g. 'Check read quality before trimming'.");
export const historyPurposeInput = purpose(1000, "What this history is for, as briefly as makes it clear to someone opening it in Galaxy: usually the question, the input data and the planned steps, e.g. "
  + "'Find genes differentially expressed between liver and kidney. Inputs are paired-end RNA-seq reads for three samples of each tissue. "
  + "Plan: quality control, alignment with HISAT2, counting with featureCounts, then DESeq2.'").optional();
const note = (text: string) => `AI assistant: ${text}`;

/** Annotate a new history with its purpose. A failure never undoes or fails the creation. */
export async function recordHistoryPurpose(text: string, historyId: string, ctx: GalaxyContext): Promise<boolean> {
  try {
    const updated = await ctx.client.PUT("/api/histories/{history_id}", { params: { path: { history_id: historyId } }, body: { annotation: note(text) } });
    return !updated.error;
  } catch { return false; }
}

/** Mapping a tool over a collection can create hundreds of jobs; only the first ones are annotated. */
const MAX_JOBS = 20;
/** At most this many datasets are annotated for one run. */
const MAX_DATASETS = 100;
const WAIT_MS = 10_000;
/** A busy Galaxy can take minutes to turn a request into jobs; after that the note is dropped. */
export const LATER_MS = 15 * 60_000;
const POLL_MS = 500;
const MAX_POLL_MS = 15_000;
/**
 * How long the datasets a finished job adds to an output collection are waited for. Long enough
 * for a long job, and for a user who left to come back the next day: the wait pauses while the
 * user has no current access and resumes with their next request.
 */
export const POPULATE_MS = 24 * 60 * 60_000;
const MAX_POPULATE_POLL_MS = 60_000;

const pause = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  const abort = () => { clearTimeout(timer); reject(new Error("aborted")); };
  // A note is never a reason to keep the process from exiting.
  const timer = setTimeout(() => { signal?.removeEventListener("abort", abort); resolve(); }, ms);
  timer.unref?.();
  signal?.addEventListener("abort", abort, { once: true });
});

/** The user has no access to the site now: the site was removed, or no token is current. */
class NoAccess extends Error {}

/**
 * A context for work after the reply whose every request uses the access the user has at that
 * moment, so a site removed meanwhile is not reached again. Without access a request throws NoAccess.
 */
function liveContext(contextFor: (signal: AbortSignal) => GalaxyContext | undefined, signal: AbortSignal): GalaxyContext {
  const current = () => {
    const ctx = contextFor(signal);
    if (ctx === undefined) throw new NoAccess();
    return ctx;
  };
  const client = new Proxy({}, { get: (_target, method: string) => (...args: unknown[]) =>
    (current().client as unknown as Record<string, (...args: unknown[]) => unknown>)[method]!(...args) });
  return { client, signal } as unknown as GalaxyContext;
}

/**
 * Annotate the outputs of an accepted tool request with its purpose. Waits briefly for Galaxy to
 * create them and gives up quietly: the analysis itself is never delayed further, retried or
 * failed because of the note. Returns how many outputs were annotated, or null when Galaxy had
 * not created them in time. A collection counts only when Galaxy reports the annotation back:
 * Galaxy accepts the update and, up to at least 26.2, drops it. So the datasets inside each
 * output collection are annotated too.
 *
 * Some tools, Split file among them, create an output collection empty and add its datasets
 * only when the job finishes. With `later`, those datasets are annotated after the reply, once
 * Galaxy has added them.
 *
 * Galaxy's tool request holds the tool inputs, not the history, so the history comes from the
 * caller, or from the first job when the caller has none.
 */
export async function recordRunPurpose(text: string, toolRequestId: string, history: string | undefined, ctx: GalaxyContext, waitMs = WAIT_MS,
  later?: (signal: AbortSignal) => GalaxyContext | undefined): Promise<number | null> {
  try {
    const deadline = Date.now() + waitMs;
    for (let poll = POLL_MS; ; poll = Math.min(poll * 2, MAX_POLL_MS)) {
      let state;
      // After the reply the user may be without access for a while; such a poll is skipped.
      try { state = await ctx.client.GET("/api/tool_requests/{id}/state", { params: { path: { id: toolRequestId } } }); }
      catch (error) { if (!(error instanceof NoAccess)) throw error; }
      if (state !== undefined) {
        if (state.error || state.data == null) return 0;
        if (String(state.data) !== "new") break;
      }
      if (Date.now() + poll > deadline) return null;
      await pause(poll, ctx.signal);
    }
    const detail = await ctx.client.GET("/api/tool_requests/{id}", { params: { path: { id: toolRequestId } } });
    if (detail.error || !detail.data) return 0;
    const firstJob = detail.data.jobs[0]?.id;
    const historyId = history ?? (firstJob === undefined ? undefined
      : (await ctx.client.GET("/api/jobs/{job_id}", { params: { path: { job_id: firstJob } } })).data?.history_id);
    if (typeof historyId !== "string") return 0;
    const datasets = new Set<string>();
    const collections = new Set(detail.data.implicit_collections.map(collection => collection.id));
    for (const { id } of detail.data.jobs.slice(0, MAX_JOBS)) {
      const outputs = await ctx.client.GET("/api/jobs/{job_id}/outputs", { params: { path: { job_id: id } } });
      for (const output of outputs.data ?? []) {
        if ("dataset" in output && output.dataset.src === "hda") datasets.add(output.dataset.id);
        if ("dataset_collection_instance" in output) collections.add(output.dataset_collection_instance.id);
      }
    }
    // Collections Galaxy is still filling, or could not show for now, are watched after the reply.
    const unpopulated: string[] = [];
    for (const id of collections) {
      if (datasets.size >= MAX_DATASETS) break;
      let collection;
      try { collection = await ctx.client.GET("/api/dataset_collections/{hdca_id}", { params: { path: { hdca_id: id } } }); }
      catch (error) { if (ctx.signal?.aborted) throw error; unpopulated.push(id); continue; }
      const data = collection.data as Collection | undefined;
      if (filling(data) || (collection.error && passing(collection.response.status))) unpopulated.push(id);
      collectDatasets(data?.elements, datasets);
    }
    let annotated = 0;
    const noted = new Set<string>();
    // A note that fails to save is no reason to leave the unfilled collections unwatched.
    const saved = async (type: "dataset" | "dataset_collection", id: string) => {
      try { return await annotate(ctx, historyId, type, id, text); }
      catch (error) { if (ctx.signal?.aborted) throw error; return false; }
    };
    for (const id of [...datasets].slice(0, MAX_DATASETS)) if (await saved("dataset", id)) { annotated += 1; noted.add(id); }
    for (const id of collections) if (await saved("dataset_collection", id)) annotated += 1;
    if (later !== undefined && unpopulated.length) {
      void recordPurposeOnPopulated(text, historyId, unpopulated, later, POPULATE_MS, MAX_DATASETS - noted.size, noted);
    }
    return annotated;
  } catch { return 0; }
}

type Collection = { populated?: unknown; populated_state?: unknown; elements?: unknown; job_state_summary?: unknown };

/**
 * Whether Galaxy is still adding datasets to a collection. `populated` covers nested collections,
 * so a mapped Split file counts while any job's own collection is unfilled; older Galaxies may
 * only give `populated_state`.
 */
const filling = (collection: Collection | undefined) => collection?.populated_state !== "failed"
  && (collection?.populated === false || (collection?.populated === undefined && collection?.populated_state === "new"));

/** Job states Galaxy may still move on from; a paused job waits for its inputs. */
const ACTIVE_JOB_STATES = ["new", "upload", "waiting", "queued", "running", "resubmitted", "paused"];

/**
 * Whether every job that fills a collection has stopped, per Galaxy's summary of them. A failed
 * job leaves its part of a mapped collection empty for good, so the collection stays unfilled.
 */
function jobsStopped(collection: Collection | undefined): boolean {
  const summary = collection?.job_state_summary as Record<string, unknown> | null | undefined;
  return summary != null && Number(summary.all_jobs) > 0 && ACTIVE_JOB_STATES.every(state => !Number(summary[state]));
}

/** Annotate one history item. A collection counts only when Galaxy reports the annotation back. */
async function annotate(ctx: GalaxyContext, historyId: string, type: "dataset" | "dataset_collection", id: string, text: string): Promise<boolean> {
  const updated = await ctx.client.PUT("/api/histories/{history_id}/contents/{type}s/{id}", {
    params: { path: { history_id: historyId, type, id } }, body: { annotation: note(text) },
  });
  if (updated.error) return false;
  return type === "dataset" || (updated.data as { annotation?: unknown } | undefined)?.annotation === note(text);
}

/** Galaxy answers that may pass: an overloaded or restarting server, or a rate limit. */
const passing = (status: number) => status >= 500 || status === 429 || status === 408;

/**
 * Annotate a dataset that has no note yet. The job may run for hours, and by then a person or
 * update_purpose may have written a note that must not be replaced. "retry" when Galaxy could not
 * answer for now.
 */
async function annotateUnnoted(ctx: GalaxyContext, historyId: string, id: string, text: string): Promise<"noted" | "left" | "retry" | "denied"> {
  const path = { history_id: historyId, type: "dataset" as const, id };
  const current = await ctx.client.GET("/api/histories/{history_id}/contents/{type}s/{id}", { params: { path, query: { keys: "annotation" } } });
  if (current.error || !current.data) return outcome(current.response.status);
  const annotation = (current.data as { annotation?: unknown }).annotation;
  if (annotation != null && annotation !== "") return "left";
  // Galaxy has no conditional update, so a note saved between this read and the write is lost; the
  // window is one request long.
  const updated = await ctx.client.PUT("/api/histories/{history_id}/contents/{type}s/{id}", { params: { path }, body: { annotation: note(text) } });
  return updated.error ? outcome(updated.response.status) : "noted";
}

/** What a refused request means for the watch: the key stopped working, try later, or skip the item. */
const outcome = (status: number) => status === 401 || status === 403 ? "denied" as const : passing(status) ? "retry" as const : "left" as const;

/**
 * Annotate the datasets of output collections Galaxy fills only when their job finishes, as each
 * one is filled, up to `limit` datasets. Polls each collection on a growing interval and gives up
 * quietly at the deadline. When its jobs have stopped and it is still unfilled, as after a failed
 * job, the datasets it has are annotated. Datasets in `seen` were already annotated and are
 * skipped. Returns how many datasets were annotated.
 *
 * `contextFor` is asked for the user's access on every request, since it can change over the
 * hours this runs; a poll without access is skipped.
 */
export async function recordPurposeOnPopulated(text: string, historyId: string, collectionIds: string[],
  contextFor: (signal: AbortSignal) => GalaxyContext | undefined, waitMs = POPULATE_MS, limit = MAX_DATASETS,
  seen: ReadonlySet<string> = new Set()): Promise<number> {
  let annotated = 0;
  const done = new Set(seen);
  const signal = AbortSignal.timeout(waitMs + 60_000);
  const ctx = liveContext(contextFor, signal);
  try {
    const deadline = Date.now() + waitMs;
    const waiting = new Set(collectionIds);
    // Galaxy may report the jobs stopped a moment before it adds their datasets, so an unfilled
    // collection is given up on only when its jobs are seen stopped twice in a row.
    const stopped = new Set<string>();
    for (let poll = POLL_MS; waiting.size && annotated < limit; poll = Math.min(poll * 2, MAX_POPULATE_POLL_MS)) {
      if (Date.now() + poll > deadline) break;
      await pause(poll, signal);
      if (contextFor(signal) === undefined) continue;
      for (const id of waiting) {
        try {
          const collection = await ctx.client.GET("/api/dataset_collections/{hdca_id}", { params: { path: { hdca_id: id } } });
          if (collection.error || !collection.data) {
            const status = outcome(collection.response.status);
            // The key no longer works: nothing more can be noted with it.
            if (status === "denied") return annotated;
            if (status === "left") waiting.delete(id);
            continue;
          }
          const data = collection.data as Collection;
          if (filling(data)) {
            if (!jobsStopped(data) || !stopped.has(id)) {
              if (jobsStopped(data)) stopped.add(id); else stopped.delete(id);
              continue;
            }
          }
          const datasets = new Set<string>();
          collectDatasets(data.elements, datasets);
          let retry = false;
          for (const dataset of datasets) {
            if (annotated >= limit) break;
            if (done.has(dataset)) continue;
            const result = await annotateUnnoted(ctx, historyId, dataset, text);
            if (result === "denied") return annotated;
            if (result === "retry") { retry = true; continue; }
            done.add(dataset);
            if (result === "noted") annotated += 1;
          }
          if (!retry) waiting.delete(id);
        } catch (error) {
          // A dropped connection is tried again on the next poll, as is a poll the access ended
          // during; only the deadline ends the wait.
          if (signal.aborted) throw error;
          if (error instanceof NoAccess) break;
        }
      }
    }
  } catch { /* the note is never worth failing over */ }
  return annotated;
}

type Element = { element_type?: string; object?: { id?: unknown; elements?: unknown } | null };

/** Add the history datasets of a collection's elements, nested ones included, up to MAX_DATASETS. */
function collectDatasets(elements: unknown, datasets: Set<string>): void {
  if (!Array.isArray(elements)) return;
  for (const { element_type: type, object } of elements as Element[]) {
    if (datasets.size >= MAX_DATASETS) return;
    if (type === "hda" && typeof object?.id === "string") datasets.add(object.id);
    else if (type === "dataset_collection") collectDatasets(object?.elements, datasets);
  }
}

/**
 * Finish recordRunPurpose after the reply, for a run Galaxy had not turned into jobs in time.
 * Runs on its own deadline, since the request that submitted the run has ended. Never rejects.
 */
export async function recordRunPurposeLater(text: string, toolRequestId: string, history: string | undefined,
  contextFor: (signal: AbortSignal) => GalaxyContext | undefined, waitMs = LATER_MS): Promise<number | null> {
  const signal = AbortSignal.timeout(waitMs + 60_000);
  if (contextFor(signal) === undefined) return 0;
  return recordRunPurpose(text, toolRequestId, history, liveContext(contextFor, signal), waitMs, contextFor);
}

// The assistant can rewrite its own notes as the analysis moves on, e.g. to add what was found.
// A note anyone else wrote is never replaced.

const updateInput = z.object({
  historyId: z.string().trim().min(1).max(256).describe("Encoded history id. Without datasetIds, the history's own note is updated."),
  datasetIds: z.array(z.string().trim().min(1).max(256)).min(1).max(100).optional().describe("Encoded ids of datasets in that history whose notes are updated instead"),
  purpose: purpose(1000, "The new note, replacing the one the assistant wrote before, as briefly as makes it clear: e.g. what the history or dataset is for and, once known, what was found."),
}).strict();
const updateOutput = z.object({
  success: z.boolean(),
  data: z.object({ updated: z.array(z.string()), unchanged: z.array(z.object({ id: z.string(), reason: z.string() })) }).optional(),
  message: z.string(),
});

/** Whether an existing annotation may be replaced: empty, or written by the assistant. */
const replaceable = (annotation: unknown) => annotation == null || annotation === "" || (typeof annotation === "string" && annotation.startsWith(note("")));

export async function updatePurpose(args: z.infer<typeof updateInput>, ctx: GalaxyContext): Promise<z.infer<typeof updateOutput>> {
  const { historyId, datasetIds, purpose: text } = args;
  const updated: string[] = [];
  const unchanged: { id: string; reason: string }[] = [];
  if (datasetIds === undefined) {
    const current = await ctx.client.GET("/api/histories/{history_id}", { params: { path: { history_id: historyId }, query: { keys: "annotation" } } });
    if (current.error || !current.data) unchanged.push({ id: historyId, reason: "Galaxy did not return the history." });
    else if (!replaceable((current.data as { annotation?: unknown }).annotation)) unchanged.push({ id: historyId, reason: "Its note was not written by the assistant." });
    else if ((await ctx.client.PUT("/api/histories/{history_id}", { params: { path: { history_id: historyId } }, body: { annotation: note(text) } })).error) {
      unchanged.push({ id: historyId, reason: "Galaxy did not save the note." });
    } else updated.push(historyId);
  } else {
    for (const id of new Set(datasetIds)) {
      const path = { history_id: historyId, type: "dataset" as const, id };
      const current = await ctx.client.GET("/api/histories/{history_id}/contents/{type}s/{id}", { params: { path, query: { keys: "annotation" } } });
      if (current.error || !current.data) unchanged.push({ id, reason: "Galaxy did not return the dataset in this history." });
      else if (!replaceable((current.data as { annotation?: unknown }).annotation)) unchanged.push({ id, reason: "Its note was not written by the assistant." });
      else if ((await ctx.client.PUT("/api/histories/{history_id}/contents/{type}s/{id}", { params: { path }, body: { annotation: note(text) } })).error) {
        unchanged.push({ id, reason: "Galaxy did not save the note." });
      } else updated.push(id);
    }
  }
  const message = `Updated ${updated.length} note(s).${unchanged.length ? ` Left ${unchanged.length} unchanged; see data.unchanged.` : ""}`;
  return { success: updated.length > 0, data: { updated, unchanged }, message };
}

export function registerUpdatePurpose(server: McpServer, connections: GalaxyConnection[]) {
  server.registerTool("update_purpose", {
    description: "Rewrite the note the assistant saved on a history or on datasets, when the plan changes or the analysis ends, e.g. to add what was found. "
      + "Notes a person wrote are left unchanged. Anyone the history is shared with can read the note: no personal details.",
    inputSchema: updateInput.extend(instanceInput), outputSchema: updateOutput.extend(sourceOutput),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, ({ instance, ...args }, ctx) => withGalaxy(instance, connections, async connection => {
    if (connection === undefined) return result({ success: false, message: "Connect a Galaxy account before using this tool." });
    try { return result(await updatePurpose(args, createRequestGalaxyContext(connection, ctx.mcpReq.signal))); }
    catch { return result({ success: false, message: "Galaxy could not be reached; no note was confirmed as updated." }); }
  }));
}

function result(value: z.infer<typeof updateOutput>): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value, ...(!value.success && { isError: true }) };
}
