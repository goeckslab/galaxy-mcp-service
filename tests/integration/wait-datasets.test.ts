import { afterEach, describe, expect, it } from "vitest";

import { postModern, startTestService } from "../helpers/service.js";
import { galaxyReply } from "../helpers/galaxy-reply.js";

const galaxy = { instance: "galaxy.example.test", url: "https://galaxy.example.test" };
let stop: () => Promise<void> = async () => undefined;
afterEach(async () => {
  await stop();
  stop = async () => undefined;
});

type Dataset = { id: string; hid: number; name: string; state: string };

/** A dataset id the way Galaxy encodes one: 16 hex digits. */
const id = (n: number) => `f2db41e1fa${String(n).padStart(6, "0")}`;

/** A Galaxy whose history returns each listed page in turn, then keeps returning the last one. */
async function service(pages: Dataset[][]) {
  const queries: URLSearchParams[] = [];
  const started = await startTestService({
    galaxy: {
      baseUrl: galaxy.url,
      apiKey: "wait-fixture-key",
      fetchImpl: async (input, init) => {
        const request = input instanceof Request ? input : new Request(input, init);
        const url = new URL(request.url);
        if (request.method === "GET" && url.pathname === "/api/histories/h1/contents") {
          queries.push(url.searchParams);
          const page = pages[Math.min(queries.length - 1, pages.length - 1)]!;
          // Like Galaxy, return only the datasets a type_id-in filter names.
          const named = url.searchParams.getAll("q").indexOf("type_id-in");
          if (named < 0) return galaxyReply("/api/histories/{history_id}/contents", page);
          const wanted = url.searchParams.getAll("qv")[named]!.split(",");
          return galaxyReply(
            "/api/histories/{history_id}/contents",
            page.filter((dataset) => wanted.includes(`dataset-${dataset.id}`)),
          );
        }
        return Response.json({ err_msg: "Unexpected request" }, { status: 404 });
      },
    },
  });
  stop = started.stop;
  const call = async (args: Record<string, unknown>) =>
    (
      await (
        await postModern(started.baseUrl, "tools/call", {
          name: "wait_for_datasets",
          arguments: args,
        })
      ).json()
    ).result as { isError?: boolean; structuredContent: Record<string, unknown> };
  return { queries, call };
}

const cycle = (n: number, state: string): Dataset => ({
  id: id(n),
  hid: n,
  name: `cycle-${n}.tif`,
  state,
});

describe("waiting for datasets", () => {
  it("returns as soon as the requested datasets are ready, reading only non-deleted datasets", async () => {
    const { queries, call } = await service([
      [cycle(2, "running"), cycle(1, "ok")],
      [cycle(2, "ok"), cycle(1, "ok")],
    ]);
    const waited = await call({ historyId: "h1", datasetIds: [id(1), id(2)], timeoutSeconds: 10 });
    expect(waited.structuredContent).toEqual({
      success: true,
      galaxy,
      message: "All 2 dataset(s) are ready.",
      data: {
        done: true,
        ready: 2,
        processing: 0,
        failed: 0,
        missing: [],
        waited_seconds: expect.any(Number),
        items: [],
      },
    });
    expect(queries).toHaveLength(2);
    expect(queries[0]!.get("v")).toBe("dev");
    // Galaxy filters by id, so a dataset far back in a long history is found too.
    expect([queries[0]!.getAll("q"), queries[0]!.getAll("qv")]).toEqual([
      ["deleted", "history_content_type", "type_id-in"],
      ["false", "dataset", `dataset-${id(1)},dataset-${id(2)}`],
    ]);
  }, 15_000);

  it("reports what is still processing when the wait ends, and tells the assistant to keep waiting", async () => {
    const { queries, call } = await service([
      [cycle(3, "queued"), cycle(2, "upload"), cycle(1, "ok")],
    ]);
    const waited = await call({ historyId: "h1", timeoutSeconds: 1 });
    // Without ids, Galaxy returns only what is still processing.
    expect(queries[0]!.getAll("q").at(-1)).toBe("state-in");
    expect(queries[0]!.getAll("qv").at(-1)?.split(",")).toContain("running");
    expect(waited.structuredContent.data).toMatchObject({
      done: false,
      ready: 0,
      processing: 2,
      failed: 0,
      items: [
        { id: id(3), hid: 3, name: "cycle-3.tif", state: "queued" },
        { id: id(2), hid: 2, name: "cycle-2.tif", state: "upload" },
      ],
    });
    expect(waited.structuredContent.message).toContain("Call wait_for_datasets again");
    expect(waited.structuredContent.message).toContain("call show_run_status once now");
  });

  it("stops waiting on a failure and names missing ids", async () => {
    const { call } = await service([[cycle(2, "error"), cycle(1, "ok")]]);
    const waited = await call({
      history_id: "h1",
      dataset_ids: [id(1), id(2), "gone"],
      timeout_seconds: 5,
    });
    expect(waited.structuredContent.data).toMatchObject({
      done: true,
      ready: 1,
      processing: 0,
      failed: 1,
      missing: ["gone"],
      items: [{ id: id(2), state: "error" }],
    });
    expect(waited.structuredContent.message).toContain("failed or are paused");
  });

  it("says a history Galaxy does not hold is the wrong id, rather than asking to retry", async () => {
    const { call } = await service([[cycle(1, "ok")]]);
    const waited = await call({ historyId: "h2", timeoutSeconds: 5 });
    expect(waited.isError).toBe(true);
    expect(waited.structuredContent.message).toContain("Galaxy has no history with this id");
    expect(waited.structuredContent.message).not.toContain("retry");
  });

  it("points out ids that look like history item numbers", async () => {
    const { queries, call } = await service([[cycle(1, "ok")]]);
    const waited = await call({
      historyId: "h1",
      datasetIds: [id(1), "3", "f9cad7b0"],
      timeoutSeconds: 5,
    });
    expect(waited.structuredContent.data).toMatchObject({ missing: ["3", "f9cad7b0"] });
    // Not sent: Galaxy would refuse the whole request for an id it cannot decode.
    expect(queries[0]!.getAll("qv").at(-1)).toBe(`dataset-${id(1)}`);
    expect(waited.structuredContent.message).toContain("history item numbers (hid)");
  });

  it("asks for many ids in groups Galaxy accepts", async () => {
    const all = Array.from({ length: 150 }, (_, n) => cycle(n + 1, "ok"));
    const { queries, call } = await service([all]);
    const waited = await call({
      historyId: "h1",
      datasetIds: all.map((dataset) => dataset.id),
      timeoutSeconds: 5,
    });
    expect(waited.structuredContent.data).toMatchObject({ done: true, ready: 150, missing: [] });
    expect(queries.map((query) => query.getAll("qv").at(-1)!.split(",").length)).toEqual([100, 50]);
  });
});
