import type { GalaxyContext } from "@galaxyproject/galaxy-ops";
import { z } from "zod";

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

const pause = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => { clearTimeout(timer); reject(new Error("aborted")); }, { once: true });
});

/**
 * Annotate the outputs of an accepted tool request with its purpose. Waits briefly for Galaxy to
 * create them and gives up quietly: the analysis itself is never delayed further, retried or
 * failed because of the note. Returns how many outputs were annotated, or null when Galaxy had
 * not created them in time. A collection counts only when Galaxy reports the annotation back:
 * Galaxy accepts the update and, up to at least 26.2, drops it. So the datasets inside each
 * output collection are annotated too.
 *
 * Galaxy's tool request holds the tool inputs, not the history, so the history comes from the
 * caller, or from the first job when the caller has none.
 */
export async function recordRunPurpose(text: string, toolRequestId: string, history: string | undefined, ctx: GalaxyContext, waitMs = WAIT_MS): Promise<number | null> {
  try {
    const deadline = Date.now() + waitMs;
    for (let poll = POLL_MS; ; poll = Math.min(poll * 2, MAX_POLL_MS)) {
      const state = await ctx.client.GET("/api/tool_requests/{id}/state", { params: { path: { id: toolRequestId } } });
      if (state.error || state.data == null) return 0;
      if (String(state.data) !== "new") break;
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
    for (const id of collections) {
      if (datasets.size >= MAX_DATASETS) break;
      const collection = await ctx.client.GET("/api/dataset_collections/{hdca_id}", { params: { path: { hdca_id: id } } });
      collectDatasets((collection.data as { elements?: unknown } | undefined)?.elements, datasets);
    }
    const annotate = (type: "dataset" | "dataset_collection", id: string) => ctx.client.PUT("/api/histories/{history_id}/contents/{type}s/{id}", {
      params: { path: { history_id: historyId, type, id } }, body: { annotation: note(text) },
    });
    let annotated = 0;
    for (const id of [...datasets].slice(0, MAX_DATASETS)) if (!(await annotate("dataset", id)).error) annotated += 1;
    for (const id of collections) {
      const updated = await annotate("dataset_collection", id);
      if ((updated.data as { annotation?: unknown } | undefined)?.annotation === note(text)) annotated += 1;
    }
    return annotated;
  } catch { return 0; }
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
export function recordRunPurposeLater(text: string, toolRequestId: string, history: string | undefined,
  contextFor: (signal: AbortSignal) => GalaxyContext, waitMs = LATER_MS): Promise<number | null> {
  return recordRunPurpose(text, toolRequestId, history, contextFor(AbortSignal.timeout(waitMs + 60_000)), waitMs);
}
