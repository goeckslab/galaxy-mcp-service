import { runWithEnvelope, type GalaxyContext, type Operation } from "@galaxyproject/galaxy-ops";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

/** The Galaxy a call goes to, or why there is none. */
export type GalaxyFor = (
  name: string | undefined,
) => { name: string; ctx: GalaxyContext } | { refusal: string };

/** Registers an operation of this service's own, which answers as galaxy-mcp's tools do. */
export function registerOperation<Shape extends z.ZodRawShape, O>(
  server: McpServer,
  operation: Operation<Shape, O>,
  serverParameter: { server: z.ZodType },
  galaxyFor: GalaxyFor,
): void {
  const { name, summary, input, destructive = false } = operation;
  server.registerTool(
    name,
    {
      description: summary,
      inputSchema: z.object({ ...input, ...serverParameter }).strict(),
      annotations: { readOnlyHint: false, destructiveHint: destructive },
      _meta: { ui: { visibility: ["model"] } },
    },
    async (given: Record<string, unknown>, { signal }): Promise<CallToolResult> => {
      const { server: site, ...args } = given;
      const galaxy = galaxyFor(site as string | undefined);
      const result =
        "refusal" in galaxy
          ? { success: false, message: galaxy.refusal }
          : await runWithEnvelope(operation, args as z.infer<z.ZodObject<Shape>>, {
              ...galaxy.ctx,
              signal,
            });
      return result.success && "name" in galaxy
        ? {
            content: [{ type: "text", text: JSON.stringify({ ...result, server: galaxy.name }) }],
          }
        : {
            content: [{ type: "text", text: `Error calling tool '${name}': ${result.message}` }],
            isError: true,
          };
    },
  );
}
