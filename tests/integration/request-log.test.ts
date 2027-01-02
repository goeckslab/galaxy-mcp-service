import { expect, it, vi } from "vitest";

import { startTestService } from "../helpers/service.js";

it("records how long a request took, and the requests whose client left before the answer", async () => {
  const asked = vi.fn<() => void>();
  const service = await startTestService({
    galaxy: {
      baseUrl: "https://galaxy.example.test",
      apiKey: "test-key",
      fetchImpl: () => {
        asked();
        return new Promise<Response>(() => undefined);
      },
    },
  });
  const lines = () => service.logs.map((line) => JSON.parse(line) as Record<string, unknown>);
  try {
    const post = (method: string, params = {}, signal: AbortSignal | null = null) =>
      fetch(`${service.baseUrl}/mcp`, {
        method: "POST",
        headers: {
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal,
      });
    await (await post("tools/list")).text();
    await vi.waitFor(() => expect(lines()).toHaveLength(1));
    expect(lines()[0]).toMatchObject({ http_status: 200, duration_ms: expect.any(Number) });

    const client = new AbortController();
    const call = post("tools/call", { name: "get_histories", arguments: {} }, client.signal);
    await vi.waitFor(() => expect(asked).toHaveBeenCalled());
    client.abort();
    await expect(call.then((answer) => answer.text())).rejects.toThrow();
    await vi.waitFor(() => expect(lines()).toHaveLength(2));
    expect(lines()[1]).toMatchObject({ body_name_or_task_id: "get_histories", client_left: true });
    expect(lines()[1]).not.toHaveProperty("http_status");
  } finally {
    await service.stop();
  }
});
