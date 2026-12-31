import { buildServer, checkToolFilter, TOOL_TAGS } from "@galaxyproject/galaxy-mcp";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage, RequestId } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import {
  authenticatedGalaxies,
  connectionName,
  createRequestGalaxyContext,
  signInNeeded,
  type GalaxyConnection,
} from "./galaxy-connection.js";
import { registerRunTool } from "./run-tool.js";
import { openWorldTools, toolTitles } from "./tools.js";
import type { Usage } from "./usage.js";

/**
 * The Galaxy tools and cards are galaxy-mcp's, built for the caller of one request. This adds what
 * only a hosted service has: the caller's connected sites, the connection-management link, the
 * strict run_tool, and the names, hints and usage counts of each tool.
 */

const MANAGEMENT_TOOL = "get_connection_management_link";
/** galaxy-mcp's version of the tool run-tool.ts registers. */
const REPLACED = "run_tool";
const galaxyTools = {
  apps: true,
  excludeTools: Object.keys(TOOL_TAGS).filter(
    (name) => !Object.hasOwn(toolTitles, name) || name === REPLACED,
  ),
};
// A tool a card needs, or a name galaxy-mcp no longer has, stops the service at startup.
checkToolFilter(galaxyTools);

/**
 * How to use this service, sent to every client that connects. The first four lines matter most:
 * OpenAI asks for the key points within 512 characters, Codex keeps 1,000 bytes for a plugin's
 * server, and some Claude Code versions keep 2,048 characters.
 */
const instructions = [
  "Galaxy runs bioinformatics tools on data kept in histories. Most tasks: pick or create a history, upload data, run a tool, then read its results.",
  "- Submit a run once, then call `wait_for_datasets` until it finishes, fails or pauses.",
  "- Read results from text or tabular outputs, and ask for one when a tool offers it as an option. HTML and PDF reports are for the user to open: `show_datasets` links to them.",
  "- For a chart, plot those data yourself. If they are too large, summarize them with a Galaxy tool.",
  "- With several Galaxy sites connected, name one in `server` whenever a tool takes it. An id belongs to the site it came from, so pass the same `server` with it. Never move data between sites without the user's consent.",
  "- Confirm destructive actions. Never expose credentials. Give a management link only on request.",
  "- Use names, disclose gaps. Everything works without UI: show a card only where it helps, at most one per reply.",
  "- Find a Galaxy tool (FastQC, Bowtie2, ...) with `search_tools_by_name`, take its input names from `get_tool_input_template`, then run it with `run_tool`. A tool made with `create_user_tool` runs with `run_user_tool`, by its UUID.",
  "- `get_dataset_details` reads the start of a text output. Raise `preview_lines` to read more, up to 30,000 bytes.",
  "- For a multi-step analysis, first look for a vetted workflow from the Intergalactic Workflow Commission (IWC) with `recommend_iwc_workflows`, then use `import_workflow_from_iwc` and `invoke_workflow`.",
].join("\n");

const SIGN_IN_AGAIN = `Its sign-in has expired: tell the user, and offer ${MANAGEMENT_TOOL} so they can choose "Sign in again" there; the other sites keep working.`;

export interface McpOptions {
  /** The operator's own Galaxy, used when the service runs without sign-in. */
  galaxy?: GalaxyConnection;
  /** This service's https origin, for the icon and the cards' own origin in ChatGPT. */
  origin?: string;
  /** The OAuth broker's origin, where connection-management links open. */
  authOrigin?: string;
  createManagementLink?: (
    token: string,
    signal?: AbortSignal,
  ) => Promise<{ url: string; expiresIn: number }>;
  usage?: Usage;
}

/** The MCP server for one request, already answering on `transport`. `signal` ends its Galaxy requests. */
export async function connectServer(
  transport: Transport,
  options: McpOptions,
  authInfo: AuthInfo | undefined,
  signal: AbortSignal,
): Promise<McpServer> {
  const connections = authInfo
    ? authenticatedGalaxies(authInfo)
    : options.galaxy
      ? [options.galaxy]
      : [];
  const contexts = Object.fromEntries(
    connections.map((site) => [connectionName(site), createRequestGalaxyContext(site, signal)]),
  );
  const expired = authInfo ? signInNeeded(authInfo) : [];
  const notConnected = Object.fromEntries(
    connections.length || expired.length
      ? expired.map(({ instance, url }) => [instance, { url, hint: SIGN_IN_AGAIN }])
      : [["galaxy", { url: "", hint: "No Galaxy is configured on this server." }]],
  );
  const managed = authInfo !== undefined && options.createManagementLink !== undefined;
  const server = buildServer(contexts, {
    ...galaxyTools,
    allowLocalFiles: false,
    serverParameter: "always",
    notConnected,
    ...(managed && { cardLink: { label: "Manage connections", tool: MANAGEMENT_TOOL } }),
  });

  const names = Object.keys(contexts);
  registerRunTool(
    server,
    {
      server: z
        .string()
        .optional()
        .describe(
          `Which Galaxy to use. Connected: ${names.join(", ") || "none"}. Required when more than one is connected.`,
        ),
    },
    (given) => {
      const name = given ?? (names.length === 1 && !expired.length ? names[0] : undefined);
      const ctx = name !== undefined && Object.hasOwn(contexts, name) ? contexts[name] : undefined;
      if (name !== undefined && ctx) return { name, ctx };
      const lost =
        name !== undefined && Object.hasOwn(notConnected, name) ? notConnected[name] : undefined;
      return {
        refusal: lost
          ? `Not connected to Galaxy. ${lost.hint}`
          : `${name === undefined ? "Pass server to choose a Galaxy" : `Unknown server "${name}"`}. Connected: ${names.join(", ") || "none"}. Nothing was sent to Galaxy.`,
      };
    },
  );
  if (managed) registerManagementLink(server, authInfo.token, options.createManagementLink!);

  followMessages(transport, {
    describe: (method, result) => described(method, result, options),
    ...(options.usage && authInfo && { called: usageCounter(options.usage, authInfo, names) }),
  });
  await server.connect(transport);
  return server;
}

function registerManagementLink(
  server: McpServer,
  token: string,
  createLink: NonNullable<McpOptions["createManagementLink"]>,
): void {
  server.registerTool(
    MANAGEMENT_TOOL,
    {
      description:
        "Create a one-time link, valid for five minutes, where the user can add a Galaxy site, switch a site to another account or API key, sign in again, remove a site, or disconnect this plugin identity. Use only when the user asks for one of these. Creating the link changes no Galaxy access by itself.",
      inputSchema: z.object({}).strict(),
      outputSchema: z.object({
        url: z.string().url(),
        expires_in: z.number().int().positive(),
        message: z.string(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false },
    },
    async (_input, { signal }) => {
      try {
        const { url, expiresIn } = await createLink(token, signal);
        const link = {
          url,
          expires_in: expiresIn,
          message:
            "Open this private link within five minutes. It requires confirmation and does not use a browser login cookie.",
        };
        return {
          content: [{ type: "text", text: JSON.stringify(link) }],
          structuredContent: link,
        };
      } catch {
        return {
          content: [
            {
              type: "text",
              text: "Connection management is temporarily unavailable. No authorization was changed.",
            },
          ],
          isError: true,
        };
      }
    },
  );
}

type Fields = Record<string, unknown>;

/**
 * update_history as this service offers it: without `published`, which would make a history public
 * to everyone. The user can share a history in Galaxy.
 */
function withoutPublishing(tool: Tool): Tool {
  const properties = { ...tool.inputSchema.properties };
  delete properties.published;
  return {
    ...tool,
    description:
      "Rename, annotate, tag, delete or restore a history. A deleted history can be restored until Galaxy purges it. Its unfinished jobs keep running.",
    inputSchema: { ...tool.inputSchema, properties },
  };
}

interface Tool {
  name: string;
  description?: string;
  inputSchema: { properties: Fields };
  annotations?: Fields;
}

/**
 * Watches a transport's messages: `describe` may complete the result of a request before it is
 * sent, and `called` hears how each tool call ended. galaxy-mcp builds and connects the server, so
 * the messages are the one place that covers its tools and the service's alike.
 */
function followMessages(
  transport: Transport,
  hooks: {
    describe: (method: string, result: Fields) => Fields;
    called?: (params: Fields, ok: boolean) => void;
  },
): void {
  const pending = new Map<RequestId, { method: string; params: Fields }>();
  transport.onmessage = (message: JSONRPCMessage) => {
    if ("method" in message && "id" in message)
      pending.set(message.id, { method: message.method, params: message.params ?? {} });
  };
  const send = transport.send.bind(transport);
  transport.send = (message, options) => {
    if (!("result" in message) && !("error" in message)) return send(message, options);
    const request = message.id === undefined ? undefined : pending.get(message.id);
    if (!request) return send(message, options);
    pending.delete(message.id!);
    const { method, params } = request;
    if (method === "tools/call")
      hooks.called?.(params, "result" in message && message.result.isError !== true);
    return send(
      "result" in message
        ? { ...message, result: hooks.describe(method, message.result) }
        : message,
      options,
    );
  };
}

/** What this service says about itself, its tools and its cards beyond what galaxy-mcp does. */
function described(method: string, result: Fields, { origin, authOrigin }: McpOptions): Fields {
  if (method === "initialize")
    return {
      ...result,
      instructions,
      serverInfo: {
        name: "galaxy-mcp-service",
        version: "0.4.0",
        // The same mark as the cards, so clients don't fall back to another site's favicon.
        ...(origin && {
          icons: [{ src: `${origin}/favicon.png`, mimeType: "image/png", sizes: ["256x256"] }],
        }),
      },
    };
  if (method === "tools/list")
    return {
      ...result,
      tools: (result.tools as Tool[]).map((listed) => {
        const tool = listed.name === "update_history" ? withoutPublishing(listed) : listed;
        const title = toolTitles[tool.name];
        return {
          ...tool,
          title,
          annotations: {
            idempotentHint: tool.annotations?.readOnlyHint === true,
            ...tool.annotations,
            // The Claude directory reads the title here.
            title,
            openWorldHint: openWorldTools.has(tool.name),
          },
        };
      }),
    };
  const list = { "resources/list": "resources", "resources/read": "contents" }[method];
  if (!list) return result;
  return {
    ...result,
    [list]: (result[list] as { _meta?: { ui?: { csp?: { connectDomains?: string[] } } } }[]).map(
      (card) => ({
        ...card,
        // ChatGPT's names for a card's own origin, where it may connect, and where its links lead.
        _meta: {
          ...card._meta,
          ...(origin && { "openai/widgetDomain": origin }),
          "openai/widgetCSP": {
            connect_domains: card._meta?.ui?.csp?.connectDomains ?? [],
            resource_domains: [],
            redirect_domains: authOrigin ? [authOrigin] : [],
          },
        },
      }),
    ),
  };
}

/** Counts each tool call by the site it went to: one the user has connected. Never free text. */
function usageCounter(usage: Usage, authInfo: AuthInfo, names: string[]) {
  const subject = authInfo.extra?.subject;
  return ({ name: tool, arguments: args }: Fields, ok: boolean) => {
    if (typeof subject !== "string" || typeof tool !== "string" || !Object.hasOwn(toolTitles, tool))
      return;
    const given = (args as Fields | undefined)?.server;
    const site = given ?? (names.length === 1 ? names[0] : "");
    usage.record({
      subject,
      client: authInfo.clientId,
      tool,
      ok,
      site: typeof site === "string" && names.includes(site) ? site : "",
    });
  };
}
