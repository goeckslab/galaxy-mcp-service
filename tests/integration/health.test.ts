import { request } from "node:http";
import { expect, it } from "vitest";

import { startTestService } from "../helpers/service.js";

function otherHostRequest(baseUrl: string, path: string, method = "GET") {
  return new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
    const req = request(
      new URL(path, baseUrl),
      {
        method,
        headers: { host: "other.example" },
      },
      (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => {
          body += chunk;
        });
        response.on("end", () => resolve({ status: response.statusCode, body }));
        response.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end();
  });
}

it("answers only GET /readyz to any Host while retaining MCP Host validation", async () => {
  const service = await startTestService();
  try {
    expect(await otherHostRequest(service.baseUrl, "/readyz")).toEqual({
      status: 200,
      body: '{"status":"ready"}',
    });
    for (const [path, method] of [
      ["/mcp", "GET"],
      ["/readyz/", "GET"],
      ["/readyz", "POST"],
      ["/readyz", "HEAD"],
    ] as const) {
      expect(await otherHostRequest(service.baseUrl, path, method)).toMatchObject({ status: 403 });
    }
  } finally {
    await service.stop();
  }
});
