import { expect, it } from "vitest";

import { galaxyReply } from "../helpers/galaxy-reply.js";
import { callTool, startTestService } from "../helpers/service.js";

const history = { id: "h1", name: "Yeast", deleted: false, annotation: null, tags: ["rna"] };
/** As Galaxy answers: with the datasets in the history. */
const answered = { ...history, state_ids: { ok: ["d1", "d2"] } };

/** Changes one history on a fictional Galaxy, and says what Galaxy was sent. */
async function update(changes: Record<string, unknown>) {
  const sent: { route: string; body: unknown }[] = [];
  const service = await startTestService({
    galaxy: {
      baseUrl: "https://galaxy.example.test",
      apiKey: "key",
      fetchImpl: async (input, init) => {
        const request = new Request(input, init);
        const body: unknown = await request.json();
        sent.push({ route: `${request.method} ${new URL(request.url).pathname}`, body });
        return galaxyReply("/api/histories/{history_id}", answered, "put");
      },
    },
  });
  try {
    const answer = await callTool(service.baseUrl, "update_history", {
      history_id: "h1",
      ...changes,
    });
    return { sent, answer };
  } finally {
    await service.stop();
  }
}

it("changes only what it is given, and tells a restore from a delete", async () => {
  const restored = await update({ name: " Yeast ", deleted: false });
  expect(restored.sent).toEqual([
    { route: "PUT /api/histories/h1", body: { name: "Yeast", deleted: false } },
  ]);
  expect(restored.answer.value.data).toEqual(history);
  expect(restored.answer.value.message).toBe("Updated history 'Yeast' (renamed, restored)");
  expect((await update({ deleted: true })).answer.value.message).toBe(
    "Updated history 'Yeast' (deleted)",
  );
});

it("refuses to publish, a blank name and an empty change, and sends Galaxy nothing", async () => {
  for (const changes of [{ published: true }, { name: "x", published: true }, { name: " " }, {}]) {
    const { sent, answer } = await update(changes);
    expect(sent, JSON.stringify(changes)).toEqual([]);
    expect(answer.isError, JSON.stringify(changes)).toBe(true);
  }
});
