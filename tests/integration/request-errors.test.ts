import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { startTestService } from "../helpers/service.js";

describe("Requests the MCP endpoint cannot read", () => {
  let service: Awaited<ReturnType<typeof startTestService>>;
  beforeAll(async () => {
    service = await startTestService();
  });
  afterAll(async () => {
    await service.stop();
  });

  const post = (body: string, contentType = "application/json") =>
    fetch(`${service.baseUrl}/mcp`, {
      method: "POST",
      headers: { "content-type": contentType, accept: "application/json, text/event-stream" },
      body,
    });

  it("answers malformed JSON with a parse error", async () => {
    const response = await post("{");
    expect(response.status).toBe(400);
    expect((await response.json()).error).toEqual({ code: -32700, message: "Parse error" });
  });

  it("keeps the client error's status for a body it cannot decode", async () => {
    const response = await post("{}", "application/json; charset=klingon");
    expect(response.status).toBe(415);
    expect((await response.json()).error).toEqual({ code: -32600, message: "Invalid request" });
  });

  it("refuses a batch, which could start many calls at once", async () => {
    const ping = { jsonrpc: "2.0", method: "ping" };
    const response = await post(JSON.stringify([1, 2].map((id) => ({ ...ping, id }))));
    expect(response.status).toBe(400);
    expect((await response.json()).error.message).toBe("Send one message per request.");
  });

  it("takes a 2 MB image in upload_file_from_url", async () => {
    const url = `data:image/png;base64,${Buffer.alloc(2_000_000).toString("base64")}`;
    const response = await post(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "upload_file_from_url",
          arguments: { history_id: "h1", file_name: "plot", file_type: "png", url },
        },
      }),
    );
    expect(response.status).toBe(200);
    // Read, and refused only because this service has no Galaxy.
    expect(await response.text()).toContain("No Galaxy is configured");
  });

  it("answers a body over the limit with 413", async () => {
    const response = await post(JSON.stringify({ padding: "x".repeat(8 * 1024 * 1024) }));
    expect(response.status).toBe(413);
    expect((await response.json()).error.message).toBe("Request body too large");
  });
});
