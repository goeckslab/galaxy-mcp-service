import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect, it } from "vitest";

import { startTestService } from "../helpers/service.js";
import { otherReply } from "../helpers/galaxy-reply.js";

type Handler = (
  request: Request,
  path: string,
) => Promise<Response | undefined> | Response | undefined;

async function withService(
  baseUrl: string,
  handle: Handler,
  test: (client: Client, requests: string[]) => Promise<void>,
) {
  const requests: string[] = [];
  const service = await startTestService({
    galaxy: {
      baseUrl,
      apiKey: "user-tools-test-key",
      fetchImpl: async (input, init) => {
        const request = new Request(input, init);
        const path = new URL(request.url).pathname;
        requests.push(`${request.method} ${path}`);
        const response = await handle(request, path);
        if (response) return response;
        throw new Error(`Unexpected request: ${request.method} ${path}`);
      },
    },
  });
  const client = new Client({ name: "user-tools-test", version: "1" }, { capabilities: {} });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(`${service.baseUrl}/mcp`)));
    await test(client, requests);
  } finally {
    await client.close();
    await service.stop();
  }
}

it("reads one user-defined tool by uuid and refuses what is not a uuid without asking Galaxy", async () => {
  const uuid = "8a1c5e1b-1f3a-4f5e-9d2c-3b4a5c6d7e8f";
  await withService(
    "https://galaxy.example.test",
    (request, path) => {
      if (request.method === "GET" && path === `/api/unprivileged_tools/${uuid}`) {
        return otherReply({
          uuid,
          tool_id: "my_cat",
          active: true,
          representation: { class: "GalaxyUserTool", id: "my_cat" },
        });
      }
      return undefined;
    },
    async (client, requests) => {
      const read = await client.callTool({ name: "get_user_tool", arguments: { uuid } });
      expect(read.structuredContent).toMatchObject({
        success: true,
        data: { tool_id: "my_cat", representation: { class: "GalaxyUserTool" } },
      });
      const refused = await client.callTool({
        name: "get_user_tool",
        arguments: { uuid: "../histories" },
      });
      expect(refused).toMatchObject({ isError: true, structuredContent: { success: false } });
      expect(requests).toEqual([`GET /api/unprivileged_tools/${uuid}`]);
    },
  );
});
