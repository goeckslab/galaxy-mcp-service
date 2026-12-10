import { classifyHttp, GalaxyNotFoundError, type AnyOperation, type Operation } from "@galaxyproject/galaxy-ops";
import { z } from "zod";

/**
 * get_user_tool, which galaxy-ops 0.1.0 lacks while it has the other user-defined tool operations.
 * It reads one tool with its full representation, so an agent can fix and recreate it. Galaxy
 * answers a malformed uuid with a 400 or 500 rather than a 404, so one is refused here first.
 */
const input = {
  uuid: z.string().describe("The tool's uuid, as list_user_tools or create_user_tool reports it"),
};

const isUuid = (value: string) => /^[0-9a-f]{32}$/i.test(value.replace(/^urn:uuid:|[{}-]/gi, ""));

export const getUserToolOp: Operation<typeof input, Record<string, unknown>> = {
  name: "get_user_tool",
  domain: "userTools",
  summary: "Get one user-defined tool by its uuid, with its full representation.",
  input,
  async run({ uuid }, ctx) {
    if (!isUuid(uuid)) throw new GalaxyNotFoundError(`No user-defined tool found with UUID '${uuid}': that is not a UUID. Nothing was sent to Galaxy.`);
    // Not in galaxy-ops 0.1.0's typed client, so read untyped.
    const get = ctx.client.GET as unknown as (path: string, init: unknown) => Promise<{ data?: Record<string, unknown>; error?: unknown; response: Response }>;
    const { data, error, response } = await get("/api/unprivileged_tools/{uuid}", { params: { path: { uuid } } });
    if (error || data == null) throw classifyHttp(response.status, error);
    return data;
  },
  project: (out, { uuid }) => ({ message: `Retrieved user-defined tool '${typeof out.tool_id === "string" && out.tool_id ? out.tool_id : uuid}' (UUID: ${uuid})` }),
};

export const userToolOperations: AnyOperation[] = [getUserToolOp] as unknown as AnyOperation[];
