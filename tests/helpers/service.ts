import type { AddressInfo } from "node:net";
import { once } from "node:events";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

import { createApp, type AppOptions } from "../../apps/service/src/app.js";
import { loadUniversalAuth } from "../../apps/service/src/auth.js";

export async function startTestService(options: AppOptions = {}) {
  const logs: string[] = [];
  const service = createApp({ ...options, log: (line) => logs.push(line) });
  const server = service.app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    logs,
    async stop(): Promise<void> {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error === undefined ? resolve() : reject(error))),
      );
      service.close();
    },
  };
}

/** Runs `test` with an MCP client connected to the service, and closes the client after it. */
export async function withClient<T>(
  baseUrl: string,
  token: string | undefined,
  test: (client: Client) => Promise<T>,
): Promise<T> {
  const client = new Client({ name: "service-test", version: "1" }, { capabilities: {} });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      ...(token && { requestInit: { headers: { authorization: `Bearer ${token}` } } }),
    }),
  );
  try {
    return await test(client);
  } finally {
    await client.close();
  }
}

export interface ToolAnswer {
  isError: boolean;
  text: string;
  /** A successful reply's JSON. */
  value: Record<string, unknown> & { data?: unknown; server?: string; message?: string };
}

/** Calls one tool as a fresh client would. */
export const callTool = (
  baseUrl: string,
  name: string,
  args: Record<string, unknown> = {},
  token?: string,
): Promise<ToolAnswer> =>
  withClient(baseUrl, token, async (client) => {
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as { text: string }[])[0]!.text;
    const isError = result.isError === true;
    return { isError, text, value: isError ? {} : JSON.parse(text) };
  });

export const issuer = "https://auth.example.test";
const resource = "http://127.0.0.1/mcp";

/**
 * Sign-in against a fictional broker. `tokens` says what each token's introspection answers beyond
 * the usual claims, and `galaxy` answers every request that is not the broker's.
 */
export const testAuth = (
  instances: Record<string, string>,
  tokens: (token: string) => object | Response | Promise<object>,
  galaxy: (request: Request, url: URL) => Response | Promise<Response>,
) =>
  loadUniversalAuth({
    metadataUrl: `${issuer}/.well-known/oauth-authorization-server`,
    resourceServerUrl: resource,
    introspectionClientId: "resource",
    introspectionClientSecret: "fixture-secret",
    instancesJson: JSON.stringify(instances),
    fetchImpl: async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (request.redirect !== "error") throw new Error("A redirect could carry a credential away");
      if (url.origin !== issuer) return galaxy(request, url);
      if (request.method === "GET")
        return Response.json({
          issuer,
          authorization_endpoint: `${issuer}/auth`,
          token_endpoint: `${issuer}/token`,
          introspection_endpoint: `${issuer}/introspect`,
          introspection_endpoint_auth_methods_supported: ["client_secret_basic"],
          code_challenge_methods_supported: ["S256"],
          response_types_supported: ["code"],
          scopes_supported: ["galaxy:full"],
          token_endpoint_auth_methods_supported: ["none"],
        });
      if (
        request.headers.get("authorization") !==
        `Basic ${Buffer.from("resource:fixture-secret").toString("base64")}`
      )
        return Response.json({}, { status: 401 });
      if (url.pathname === "/management/ticket")
        return Response.json({ url: `${issuer}/connections/${"t".repeat(43)}`, expires_in: 300 });
      const answer = await tokens(new URLSearchParams(await request.text()).get("token")!);
      if (answer instanceof Response) return answer;
      return Response.json({
        active: true,
        iss: issuer,
        aud: resource,
        sub: "account-1",
        client_id: "client",
        exp: Math.floor(Date.now() / 1000) + 600,
        scope: "galaxy:full",
        ...answer,
      });
    },
  });
