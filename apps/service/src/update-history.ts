import {
  GalaxyValidationError,
  updateHistoryOp,
  type Operation,
  type UpdatedHistory,
} from "@galaxyproject/galaxy-ops";
import { z } from "zod";

const input = {
  history_id: z.string().min(1).describe("Encoded id of the history"),
  name: z.string().trim().min(1).optional().describe("New name"),
  annotation: z.string().optional().describe("New annotation, in place of the old one"),
  tags: z.array(z.string()).optional().describe("New tags, in place of the old ones"),
  deleted: z
    .boolean()
    .optional()
    .describe("true deletes the history, false restores a deleted one"),
};

/**
 * update_history, in place of galaxy-mcp's own, which can also publish a history. Published, it is
 * open to everyone, so that is left to the user, in Galaxy.
 */
export const updateHistory: Operation<typeof input, UpdatedHistory> = {
  name: "update_history",
  domain: "histories",
  summary:
    "Rename, annotate, tag, delete or restore a history. A deleted history can be restored until Galaxy purges it. Deleting it leaves single jobs running, but cancels a workflow that has steps left to start, which a restore does not resume.",
  input,
  readOnly: false,
  destructive: true,
  run: ({ history_id: historyId, ...changes }, ctx) => {
    if (Object.keys(changes).length === 0)
      throw new GalaxyValidationError("Pass at least one of: name, annotation, tags, deleted.");
    return updateHistoryOp.run({ historyId, ...changes }, ctx);
  },
  project: (history, { name, annotation, tags, deleted }) => {
    const done = [
      name !== undefined && "renamed",
      annotation !== undefined && "annotated",
      tags !== undefined && "tagged",
      deleted !== undefined && (deleted ? "deleted" : "restored"),
    ].filter(Boolean);
    return {
      // Galaxy's own answer also lists the id of every dataset in the history.
      data: {
        id: history.id,
        name: history.name,
        deleted: history.deleted,
        annotation: history.annotation,
        tags: history.tags,
      },
      message: `Updated history '${history.name}' (${done.join(", ")})`,
    };
  },
  failure: { shape: "bioblend-write", action: "Update history" },
};
