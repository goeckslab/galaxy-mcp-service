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

  it("answers a body over the limit with 413", async () => {
    const response = await post(JSON.stringify({ padding: "x".repeat(8 * 1024 * 1024) }));
    expect(response.status).toBe(413);
    expect((await response.json()).error.message).toBe("Request body too large");
  });
});
