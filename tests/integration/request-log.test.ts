import { expect, it, vi } from "vitest";

import { modernRequest, postModern, startTestService } from "../helpers/service.js";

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
    await (await postModern(service.baseUrl, "server/discover")).text();
    await vi.waitFor(() => expect(lines()).toHaveLength(1));
    expect(lines()[0]).toMatchObject({ http_status: 200, duration_ms: expect.any(Number) });

    const { headers, body } = modernRequest("tools/call", { name: "get_histories", arguments: {} });
    const client = new AbortController();
    const call = fetch(`${service.baseUrl}/mcp`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: client.signal,
    });
    await vi.waitFor(() => expect(asked).toHaveBeenCalled());
    client.abort();
    await expect(call).rejects.toThrow();
    await vi.waitFor(() => expect(lines()).toHaveLength(2));
    expect(lines()[1]).toMatchObject({ mcp_name: "get_histories", client_left: true });
    expect(lines()[1]).not.toHaveProperty("http_status");
  } finally {
    await service.stop();
  }
});
