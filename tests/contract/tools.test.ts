import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { toolTitles } from "../../apps/service/src/tools.js";
import { galaxyReply } from "../helpers/galaxy-reply.js";
import { startTestService, testAuth, withClient } from "../helpers/service.js";

const site = "https://galaxy.example.test";
let service: Awaited<ReturnType<typeof startTestService>>;
let tools: {
  name: string;
  title?: string;
  description?: string;
  annotations?: Record<string, unknown>;
  inputSchema: { properties?: Record<string, unknown>; additionalProperties?: unknown };
}[];

beforeAll(async () => {
  const auth = await testAuth(
    { site },
    () => ({ galaxy_connections: [{ instance: "site", url: site, api_key: "key" }] }),
    () => galaxyReply("/api/histories", []),
  );
  service = await startTestService({ auth });
  tools = await withClient(service.baseUrl, "token", async (client) => {
    return (await client.listTools()).tools as typeof tools;
  });
});
afterAll(() => service.stop());

describe("Galaxy tool contract", () => {
  it("offers exactly the tools it has a title for, at most the 50 some clients take", () => {
    expect(tools.map(({ name }) => name).sort()).toEqual(Object.keys(toolTitles).sort());
    expect(tools.length).toBeLessThanOrEqual(50);
    for (const { name, title, annotations } of tools) {
      expect([title, annotations?.title]).toEqual([toolTitles[name], toolTitles[name]]);
    }
  });

  it("takes server on every tool that reaches Galaxy, and refuses unknown arguments", () => {
    const without = tools.filter(({ inputSchema }) => !inputSchema.properties?.server);
    expect(without.map(({ name }) => name).sort()).toEqual([
      "get_connection_management_link",
      "get_galaxy_connections",
      "get_iwc_workflow_details",
      "recommend_biocontainer",
      "recommend_iwc_workflows",
      "search_iwc_workflows",
    ]);
    for (const { inputSchema } of tools) expect(inputSchema.additionalProperties).toBe(false);
  });

  it("says which tools change Galaxy, which are destructive and which reach further", () => {
    const having = (hint: string, value: boolean) =>
      tools
        .filter(({ annotations }) => annotations?.[hint] === value)
        .map(({ name }) => name)
        .sort();
    expect(having("readOnlyHint", false)).toEqual([
      "cancel_job",
      "cancel_workflow_invocation",
      "create_collection",
      "create_history",
      "create_user_tool",
      "delete_user_tool",
      "finish_file_upload",
      "import_workflow_from_iwc",
      "invoke_workflow",
      "run_tool",
      "run_user_tool",
      "start_file_upload",
      "update_dataset",
      "update_history",
      "update_purpose",
      "upload_file_from_url",
    ]);
    expect(having("destructiveHint", true)).toEqual([
      "cancel_job",
      "cancel_workflow_invocation",
      "delete_user_tool",
      "update_dataset",
      "update_history",
    ]);
    expect(having("openWorldHint", true)).toContain("run_tool");
    expect(having("openWorldHint", false)).toContain("get_histories");
  });

  it("does not offer to make a history public", () => {
    const { description, inputSchema } = tools.find(({ name }) => name === "update_history")!;
    expect(Object.keys(inputSchema.properties!).sort()).toEqual([
      "annotation",
      "deleted",
      "history_id",
      "name",
      "server",
      "tags",
    ]);
    expect(description).not.toMatch(/publish/i);
  });

  it("never offers a tool that reads or writes this server's own files", () => {
    const names = tools.map(({ name }) => name);
    expect(names).not.toContain("upload_file");
    expect(names).not.toContain("download_dataset");
  });
});
