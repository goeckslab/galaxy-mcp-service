import type { GalaxyContext } from "@galaxyproject/galaxy-ops";
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import {
  createRequestGalaxyContext,
  instanceInput,
  sourceOutput,
  withGalaxy,
  type GalaxyConnection,
} from "./galaxy-connection.js";
import { readToolRequest, readToolRequestState } from "./tool-requests.js";

// Galaxy accepts no note when a run is submitted or a history is created. So the reason is
// written afterwards as an annotation, where it stays visible in Galaxy next to the result:
// on a new history at once, on a run's outputs once Galaxy has turned the request into jobs.

const purpose = (max: number, what: string) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((value) => !/\p{Cc}/u.test(value), "One paragraph, no line breaks")
    .describe(
      `${what} Saved as an annotation so the reason stays visible in Galaxy. Anyone the history is shared with can read it: state the analysis purpose only, no personal details.`,
    );
export const runPurposeInput = purpose(
  300,
  "Why this run is submitted, as briefly as makes it clear, e.g. 'Check read quality before trimming'.",
);
export const historyPurposeInput = purpose(
  1000,
  "What this history is for, as briefly as makes it clear to someone opening it in Galaxy: usually the question, the input data and the planned steps, e.g. " +
    "'Find genes differentially expressed between liver and kidney. Inputs are paired-end RNA-seq reads for three samples of each tissue. " +
    "Plan: quality control, alignment with HISAT2, counting with featureCounts, then DESeq2.'",
).optional();
const note = (text: string) => `AI assistant: ${text}`;

/** Annotate a new history with its purpose. A failure never undoes or fails the creation. */
export async function recordHistoryPurpose(
  text: string,
  historyId: string,
  ctx: GalaxyContext,
): Promise<boolean> {
  try {
    const updated = await ctx.client.PUT("/api/histories/{history_id}", {
      params: { path: { history_id: historyId } },
      body: { annotation: note(text) },
    });
    return !updated.error;
  } catch {
    return false;
  }
}

/** Mapping a tool over a collection can create hundreds of jobs; only the first ones are annotated. */
const MAX_JOBS = 20;
/** At most this many datasets are annotated for one run. */
const MAX_DATASETS = 100;
const WAIT_MS = 10_000;
const POLL_MS = 500;
const MAX_POLL_MS = 15_000;
/**
 * How long a run's note is worked on after the reply: Galaxy creating the jobs, then the datasets
 * a finished job adds to an output collection. Long enough for a long job, and for a user who left
 * to come back the next day: the wait pauses while the user has no current access and resumes
 * with their next request.
 */
export const POPULATE_MS = 24 * 60 * 60_000;
const MAX_POPULATE_POLL_MS = 60_000;

const pause = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(new Error("aborted"));
    };
    // A note is never a reason to keep the process from exiting.
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", abort, { once: true });
  });

/** The user has no access to the site now: the site was removed, or no token is current. */
class NoAccess extends Error {}

/**
 * A context for work after the reply whose every request uses the access the user has at that
 * moment, so a site removed meanwhile is not reached again. Without access a request throws NoAccess.
 */
function liveContext(
  contextFor: (signal: AbortSignal) => GalaxyContext | undefined,
  signal: AbortSignal,
): GalaxyContext {
  const current = () => {
    const ctx = contextFor(signal);
    if (ctx === undefined) throw new NoAccess();
    return ctx;
  };
  const client = new Proxy(
    {},
    {
      get:
        (_target, method: string) =>
        (...args: unknown[]) =>
          (current().client as unknown as Record<string, (...args: unknown[]) => unknown>)[method]!(
            ...args,
          ),
    },
  );
  return { client, signal } as unknown as GalaxyContext;
}

/** Galaxy could not be asked or could not answer for now, so the note is tried again later. */
class TryLater extends Error {}

/**
 * Whether a refused request may pass: Galaxy overloaded, or a key a sign-in renews (Galaxy answers
 * a bad key with 401). A 403 refuses the item itself, and stays.
 */
const retryable = (status: number) => status === 401 || passing(status);

/** Ask Galaxy. A request that could not be sent, or was refused for now, throws TryLater. */
async function ask<T extends { error?: unknown; response: Response }>(
  ctx: GalaxyContext,
  request: () => Promise<T>,
): Promise<T> {
  let result: T;
  try {
    result = await request();
  } catch (error) {
    if (ctx.signal?.aborted) throw error;
    throw new TryLater();
  }
  if (result.error && retryable(result.response.status)) throw new TryLater();
  return result;
}

/**
 * Wait for Galaxy to turn a tool request into jobs: "gone" when Galaxy reports the request missing
 * or unusable, "late" at the deadline. A `patient` wait asks again when Galaxy could not answer;
 * otherwise that throws TryLater, so the reply is not held up.
 */
async function jobsCreated(
  ctx: GalaxyContext,
  toolRequestId: string,
  deadline: number,
  patient: boolean,
): Promise<"ready" | "gone" | "late"> {
  for (
    let poll = POLL_MS;
    ;
    poll = Math.min(poll * 2, patient ? MAX_POPULATE_POLL_MS : MAX_POLL_MS)
  ) {
    let state;
    try {
      state = await ask(ctx, () => readToolRequestState(ctx, toolRequestId));
    } catch (error) {
      if (!patient || !(error instanceof TryLater)) throw error;
    }
    if (state !== undefined) {
      if (state.error || state.data == null) return "gone";
      if (String(state.data) !== "new") return "ready";
    }
    if (Date.now() + poll > deadline) return "late";
    await pause(poll, ctx.signal);
  }
}

/**
 * Items a run's note is done with: annotated, or left for good (a note already there, a refusal);
 * and those being written now, which hold their place under the cap until Galaxy answers.
 */
type Settled = { noted: Set<string>; left: Set<string>; writing: Set<string> };
/** What a run's note has reached so far, kept from the pass before the reply through those after it. */
type Progress = { datasets: Settled; collections: Settled; watching: boolean };
const settled = ({ noted, left, writing }: Settled, id: string) =>
  noted.has(id) || left.has(id) || writing.has(id);
const full = ({ noted, writing }: Settled, cap: number) => noted.size + writing.size >= cap;
const newSettled = (): Settled => ({ noted: new Set(), left: new Set(), writing: new Set() });

/** Write one item's note, holding its place in `items` while Galaxy answers, and record the outcome. */
async function settle(
  items: Settled,
  id: string,
  write: () => Promise<"noted" | "left" | "retry">,
): Promise<"noted" | "left" | "retry"> {
  items.writing.add(id);
  try {
    const result = await write();
    if (result !== "retry") items[result].add(id);
    return result;
  } finally {
    items.writing.delete(id);
  }
}

/**
 * Annotate what Galaxy has created for a request whose jobs exist, skipping what `progress` has
 * settled. With `careful`, as after the reply, a note already on an item is left, since a person
 * or update_purpose may have written it. `again` when a note could not be saved for now. Throws
 * TryLater when Galaxy could not show the request or its jobs for now.
 */
async function noteOutputs(
  text: string,
  toolRequestId: string,
  history: string | undefined,
  ctx: GalaxyContext,
  careful: boolean,
  progress: Progress,
) {
  const detail = await ask(ctx, () => readToolRequest(ctx, toolRequestId));
  if (detail.error || !detail.data) return undefined;
  const firstJob = detail.data.jobs[0]?.id;
  const historyId =
    history ??
    (firstJob === undefined
      ? undefined
      : (
          await ask(ctx, () =>
            ctx.client.GET("/api/jobs/{job_id}", { params: { path: { job_id: firstJob } } }),
          )
        ).data?.history_id);
  if (typeof historyId !== "string") return undefined;
  const datasets = new Set<string>();
  const collections = new Set(detail.data.implicit_collections.map((collection) => collection.id));
  for (const { id } of detail.data.jobs.slice(0, MAX_JOBS)) {
    const outputs = await ask(ctx, () =>
      ctx.client.GET("/api/jobs/{job_id}/outputs", { params: { path: { job_id: id } } }),
    );
    for (const output of outputs.data ?? []) {
      if ("dataset" in output && output.dataset.src === "hda") datasets.add(output.dataset.id);
      if ("dataset_collection_instance" in output)
        collections.add(output.dataset_collection_instance.id);
    }
  }
  // Collections Galaxy is still filling, or could not show for now, are watched after the reply.
  const unpopulated: string[] = [];
  for (const id of collections) {
    if (datasets.size >= MAX_DATASETS) break;
    let collection;
    try {
      collection = await ask(ctx, () =>
        ctx.client.GET("/api/dataset_collections/{hdca_id}", { params: { path: { hdca_id: id } } }),
      );
    } catch (error) {
      if (!(error instanceof TryLater)) throw error;
      unpopulated.push(id);
      continue;
    }
    const data = collection.data as Collection | undefined;
    if (filling(data)) unpopulated.push(id);
    collectDatasets(data?.elements, datasets);
  }
  let again = false;
  let annotated = 0;
  // A note that fails to save is no reason to leave the unfilled collections unwatched.
  const save = async (type: "dataset" | "dataset_collection", id: string) => {
    let result;
    try {
      result = await settle(
        type === "dataset" ? progress.datasets : progress.collections,
        id,
        () =>
          careful
            ? annotateUnnoted(ctx, historyId, type, id, text)
            : annotate(ctx, historyId, type, id, text),
      );
    } catch (error) {
      if (ctx.signal?.aborted) throw error;
      result = "retry" as const;
    }
    if (result === "retry") again = true;
    if (result === "noted") annotated += 1;
  };
  // The collection watch may be noting datasets meanwhile, so the cap is checked before each one.
  for (const id of datasets) {
    // A place held by a write that may yet fail is tried again on the next pass.
    if (full(progress.datasets, MAX_DATASETS)) {
      again ||= progress.datasets.noted.size < MAX_DATASETS;
      break;
    }
    if (!settled(progress.datasets, id)) await save("dataset", id);
  }
  for (const id of collections)
    if (!settled(progress.collections, id)) await save("dataset_collection", id);
  return { annotated, again, historyId, unpopulated };
}

/**
 * Annotate the outputs of an accepted tool request with its purpose. Waits briefly for Galaxy to
 * create them and never holds the reply longer: the analysis itself is never delayed, retried or
 * failed because of the note. Returns how many outputs were annotated, or null when none were yet
 * and some are left. With `later`, what is left goes on after the reply: the outputs Galaxy had
 * not shown or could not take a note on in time, by recordRunPurposeLater.
 * A collection counts only when Galaxy reports the annotation back: Galaxy accepts the update
 * and, up to at least 26.2, drops it. So the datasets inside each output collection are annotated too.
 *
 * Some tools, Split file among them, create an output collection empty and add its datasets
 * only when the job finishes. With `later`, those datasets are annotated after the reply, once
 * Galaxy has added them.
 *
 * Galaxy's tool request holds the tool inputs, not the history, so the history comes from the
 * caller, or from the first job when the caller has none.
 */
export async function recordRunPurpose(
  text: string,
  toolRequestId: string,
  history: string | undefined,
  ctx: GalaxyContext,
  waitMs = WAIT_MS,
  later?: (signal: AbortSignal) => GalaxyContext | undefined,
): Promise<number | null> {
  const progress = newProgress();
  const pass = await runPass(
    text,
    toolRequestId,
    history,
    ctx,
    Date.now() + waitMs,
    later,
    false,
    progress,
  );
  if (pass.again && later !== undefined)
    void recordRunPurposeLater(text, toolRequestId, history, later, POPULATE_MS, progress);
  return pass.annotated || (pass.again || progress.watching ? null : 0);
}

const newProgress = (): Progress => ({
  datasets: newSettled(),
  collections: newSettled(),
  watching: false,
});

/**
 * One pass at a run's note: how many outputs it annotated, and whether another pass is needed
 * because Galaxy could not show the run or take a note for now. Starts the watch on the output
 * collections Galaxy is still filling, once per run.
 */
async function runPass(
  text: string,
  toolRequestId: string,
  history: string | undefined,
  ctx: GalaxyContext,
  deadline: number,
  later: ((signal: AbortSignal) => GalaxyContext | undefined) | undefined,
  careful: boolean,
  progress: Progress,
): Promise<{ annotated: number; again: boolean }> {
  try {
    const created = await jobsCreated(ctx, toolRequestId, deadline, careful);
    if (created !== "ready") return { annotated: 0, again: created === "late" };
    const result = await noteOutputs(text, toolRequestId, history, ctx, careful, progress);
    if (result === undefined) return { annotated: 0, again: false };
    if (later !== undefined && result.unpopulated.length && !progress.watching) {
      progress.watching = true;
      // After the reply the watch shares the run's deadline; at submission it gets its own.
      const waitMs = careful ? Math.max(0, deadline - Date.now()) : POPULATE_MS;
      void recordPurposeOnPopulated(
        text,
        result.historyId,
        result.unpopulated,
        later,
        waitMs,
        progress.datasets,
      );
    }
    return { annotated: result.annotated, again: result.again };
  } catch (error) {
    return { annotated: 0, again: error instanceof TryLater && !ctx.signal?.aborted };
  }
}

type Collection = {
  populated?: unknown;
  populated_state?: unknown;
  elements?: unknown;
  job_state_summary?: unknown;
};

/**
 * Whether Galaxy is still adding datasets to a collection. `populated` covers nested collections,
 * so a mapped Split file counts while any job's own collection is unfilled; older Galaxies may
 * only give `populated_state`.
 */
const filling = (collection: Collection | undefined) =>
  collection?.populated_state !== "failed" &&
  (collection?.populated === false ||
    (collection?.populated === undefined && collection?.populated_state === "new"));

/** Job states Galaxy may still move on from; a paused job waits for its inputs. */
const ACTIVE_JOB_STATES = [
  "new",
  "upload",
  "waiting",
  "queued",
  "running",
  "resubmitted",
  "paused",
];

/**
 * Whether every job that fills a collection has stopped, per Galaxy's summary of them. A failed
 * job leaves its part of a mapped collection empty for good, so the collection stays unfilled.
 */
function jobsStopped(collection: Collection | undefined): boolean {
  const summary = collection?.job_state_summary as Record<string, unknown> | null | undefined;
  return (
    summary != null &&
    Number(summary.all_jobs) > 0 &&
    ACTIVE_JOB_STATES.every((state) => !Number(summary[state]))
  );
}

/**
 * Annotate one history item: "retry" when Galaxy could not take the note for now, "left" when it
 * refused it for good. A collection counts as noted only when Galaxy reports the annotation back.
 */
async function annotate(
  ctx: GalaxyContext,
  historyId: string,
  type: "dataset" | "dataset_collection",
  id: string,
  text: string,
): Promise<"noted" | "left" | "retry"> {
  const updated = await ctx.client.PUT("/api/histories/{history_id}/contents/{type}s/{id}", {
    params: { path: { history_id: historyId, type, id } },
    body: { annotation: note(text) },
  });
  if (updated.error) return outcome(updated.response.status);
  return type === "dataset" ||
    (updated.data as { annotation?: unknown } | undefined)?.annotation === note(text)
    ? "noted"
    : "left";
}

/** Galaxy answers that may pass: an overloaded or restarting server, or a rate limit. */
const passing = (status: number) => status >= 500 || status === 429 || status === 408;

/**
 * Annotate a history item that has no note yet. The job may run for hours, and by then a person or
 * update_purpose may have written a note that must not be replaced.
 */
async function annotateUnnoted(
  ctx: GalaxyContext,
  historyId: string,
  type: "dataset" | "dataset_collection",
  id: string,
  text: string,
): Promise<"noted" | "left" | "retry"> {
  const path = { history_id: historyId, type, id };
  const current = await ctx.client.GET("/api/histories/{history_id}/contents/{type}s/{id}", {
    params: { path, query: { keys: "annotation" } },
  });
  if (current.error || !current.data) return outcome(current.response.status);
  const annotation = (current.data as { annotation?: unknown }).annotation;
  if (annotation != null && annotation !== "") return "left";
  // Galaxy has no conditional update, so a note saved between this read and the write is lost; the
  // window is one request long.
  return annotate(ctx, historyId, type, id, text);
}

/**
 * What a refused request means for the watch: try later, or skip the item. A refused key is tried
 * later too: a sign-in's Galaxy token can run out minutes before the user's access does, and is
 * renewed with their next request. Removing the site or the access is what ends the watch.
 */
const outcome = (status: number) => (retryable(status) ? ("retry" as const) : ("left" as const));

/**
 * Annotate the datasets of output collections Galaxy fills only when their job finishes, as each
 * one is filled, until the run's note has reached `cap` datasets. Polls each collection on a
 * growing interval and gives up quietly at the deadline. When its jobs have stopped and it is still
 * unfilled, as after a failed job, the datasets it has are annotated. `datasets` is shared with the
 * run's other passes: what it has settled is skipped, and what this settles is added. Returns how
 * many datasets this annotated.
 *
 * `contextFor` is asked for the user's access on every request, since it can change over the
 * hours this runs; a poll without access is skipped.
 */
export async function recordPurposeOnPopulated(
  text: string,
  historyId: string,
  collectionIds: string[],
  contextFor: (signal: AbortSignal) => GalaxyContext | undefined,
  waitMs = POPULATE_MS,
  datasets = newSettled(),
  cap = MAX_DATASETS,
): Promise<number> {
  let annotated = 0;
  const signal = AbortSignal.timeout(waitMs + 60_000);
  const ctx = liveContext(contextFor, signal);
  try {
    const deadline = Date.now() + waitMs;
    const waiting = new Set(collectionIds);
    // Galaxy may report the jobs stopped a moment before it adds their datasets, so an unfilled
    // collection is given up on only when its jobs are seen stopped twice in a row.
    const stopped = new Set<string>();
    for (
      let poll = POLL_MS;
      waiting.size && datasets.noted.size < cap;
      poll = Math.min(poll * 2, MAX_POPULATE_POLL_MS)
    ) {
      if (Date.now() + poll > deadline) break;
      await pause(poll, signal);
      if (contextFor(signal) === undefined) continue;
      for (const id of waiting) {
        try {
          const collection = await ctx.client.GET("/api/dataset_collections/{hdca_id}", {
            params: { path: { hdca_id: id } },
          });
          if (collection.error || !collection.data) {
            if (outcome(collection.response.status) === "left") waiting.delete(id);
            continue;
          }
          const data = collection.data as Collection;
          if (filling(data)) {
            if (!jobsStopped(data) || !stopped.has(id)) {
              if (jobsStopped(data)) stopped.add(id);
              else stopped.delete(id);
              continue;
            }
          }
          const held = new Set<string>();
          collectDatasets(data.elements, held);
          let retry = false;
          for (const dataset of held) {
            if (full(datasets, cap)) {
              retry = true;
              break;
            }
            if (settled(datasets, dataset)) continue;
            const result = await settle(datasets, dataset, () =>
              annotateUnnoted(ctx, historyId, "dataset", dataset, text),
            );
            if (result === "retry") retry = true;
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
  } catch {
    /* the note is never worth failing over */
  }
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
 * Finish recordRunPurpose after the reply, from where `progress` left it. Runs on its own
 * deadline, since the request that submitted the run has ended, and tries again while the user
 * has no access or Galaxy cannot answer. Returns how many outputs the run's note reached, or null
 * at the deadline. Never rejects.
 */
export async function recordRunPurposeLater(
  text: string,
  toolRequestId: string,
  history: string | undefined,
  contextFor: (signal: AbortSignal) => GalaxyContext | undefined,
  waitMs = POPULATE_MS,
  progress = newProgress(),
): Promise<number | null> {
  const signal = AbortSignal.timeout(waitMs + 60_000);
  const ctx = liveContext(contextFor, signal);
  const deadline = Date.now() + waitMs;
  try {
    for (let poll = POLL_MS; ; poll = Math.min(poll * 2, MAX_POPULATE_POLL_MS)) {
      const pass = await runPass(
        text,
        toolRequestId,
        history,
        ctx,
        deadline,
        contextFor,
        true,
        progress,
      );
      if (!pass.again) return progress.datasets.noted.size + progress.collections.noted.size;
      if (Date.now() + poll > deadline) return null;
      await pause(poll, signal);
    }
  } catch {
    return 0;
  }
}

// The assistant can rewrite its own notes as the analysis moves on, e.g. to add what was found.
// A note anyone else wrote is never replaced.

const updateInput = z
  .object({
    historyId: z
      .string()
      .trim()
      .min(1)
      .max(256)
      .describe("Encoded history id. Without datasetIds, the history's own note is updated."),
    datasetIds: z
      .array(z.string().trim().min(1).max(256))
      .min(1)
      .max(100)
      .optional()
      .describe("Encoded ids of datasets in that history whose notes are updated instead"),
    purpose: purpose(
      1000,
      "The new note, replacing the one the assistant wrote before, as briefly as makes it clear: e.g. what the history or dataset is for and, once known, what was found.",
    ),
  })
  .strict();
const updateOutput = z.object({
  success: z.boolean(),
  data: z
    .object({
      updated: z.array(z.string()),
      unchanged: z.array(z.object({ id: z.string(), reason: z.string() })),
    })
    .optional(),
  message: z.string(),
});

/** Whether an existing annotation may be replaced: empty, or written by the assistant. */
const replaceable = (annotation: unknown) =>
  annotation == null ||
  annotation === "" ||
  (typeof annotation === "string" && annotation.startsWith(note("")));

export async function updatePurpose(
  args: z.infer<typeof updateInput>,
  ctx: GalaxyContext,
): Promise<z.infer<typeof updateOutput>> {
  const { historyId, datasetIds, purpose: text } = args;
  const updated: string[] = [];
  const unchanged: { id: string; reason: string }[] = [];
  if (datasetIds === undefined) {
    const current = await ctx.client.GET("/api/histories/{history_id}", {
      params: { path: { history_id: historyId }, query: { keys: "annotation" } },
    });
    if (current.error || !current.data)
      unchanged.push({ id: historyId, reason: "Galaxy did not return the history." });
    else if (!replaceable((current.data as { annotation?: unknown }).annotation))
      unchanged.push({ id: historyId, reason: "Its note was not written by the assistant." });
    else if (
      (
        await ctx.client.PUT("/api/histories/{history_id}", {
          params: { path: { history_id: historyId } },
          body: { annotation: note(text) },
        })
      ).error
    ) {
      unchanged.push({ id: historyId, reason: "Galaxy did not save the note." });
    } else updated.push(historyId);
  } else {
    for (const id of new Set(datasetIds)) {
      const path = { history_id: historyId, type: "dataset" as const, id };
      const current = await ctx.client.GET("/api/histories/{history_id}/contents/{type}s/{id}", {
        params: { path, query: { keys: "annotation" } },
      });
      if (current.error || !current.data)
        unchanged.push({ id, reason: "Galaxy did not return the dataset in this history." });
      else if (!replaceable((current.data as { annotation?: unknown }).annotation))
        unchanged.push({ id, reason: "Its note was not written by the assistant." });
      else if (
        (
          await ctx.client.PUT("/api/histories/{history_id}/contents/{type}s/{id}", {
            params: { path },
            body: { annotation: note(text) },
          })
        ).error
      ) {
        unchanged.push({ id, reason: "Galaxy did not save the note." });
      } else updated.push(id);
    }
  }
  const message = `Updated ${updated.length} note(s).${unchanged.length ? ` Left ${unchanged.length} unchanged; see data.unchanged.` : ""}`;
  return { success: updated.length > 0, data: { updated, unchanged }, message };
}

export function registerUpdatePurpose(server: McpServer, connections: GalaxyConnection[]) {
  server.registerTool(
    "update_purpose",
    {
      description:
        "Rewrite the note the assistant saved on a history or on datasets, when the plan changes or the analysis ends, e.g. to add what was found. " +
        "Notes a person wrote are left unchanged. Anyone the history is shared with can read the note: no personal details.",
      inputSchema: updateInput.extend(instanceInput),
      outputSchema: updateOutput.extend(sourceOutput),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    ({ instance, ...args }, ctx) =>
      withGalaxy(instance, connections, async (connection) => {
        if (connection === undefined)
          return result({
            success: false,
            message: "Connect a Galaxy account before using this tool.",
          });
        try {
          return result(
            await updatePurpose(args, createRequestGalaxyContext(connection, ctx.mcpReq.signal)),
          );
        } catch {
          return result({
            success: false,
            message: "Galaxy could not be reached; no note was confirmed as updated.",
          });
        }
      }),
  );
}

function result(value: z.infer<typeof updateOutput>): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(value) }],
    structuredContent: value,
    ...(!value.success && { isError: true }),
  };
}
