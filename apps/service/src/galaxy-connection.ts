import { createGalaxyContext } from "@galaxyproject/galaxy-ops";
import type { AuthInfo, CallToolResult } from "@modelcontextprotocol/server";
import { z } from "zod";

export interface GalaxyConnection {
  instance?: string;
  baseUrl: string;
  /** The API key, or with tokenType bearer the access token of the user's sign-in to this site. */
  apiKey: string;
  tokenType?: "bearer" | undefined;
  fetchImpl?: typeof fetch;
}

export const instanceInput = {
  instance: z
    .string()
    .min(1)
    .max(256)
    .optional()
    .describe(
      "Authorized instance alias from get_galaxy_connections. Required when more than one site is connected; keep it with every history, dataset and run handle.",
    ),
};
export const galaxySource = z.object({ instance: z.string(), url: z.string().url() });
export const sourceOutput = { galaxy: galaxySource.optional() };
export const connectionSource = (connection: GalaxyConnection) => ({
  instance: connection.instance ?? new URL(connection.baseUrl).host,
  url: connection.baseUrl,
});

/**
 * Sites of the authenticated connection whose sign-in has ended, keyed by the connection list every tool
 * receives, so a call to such a site can say how to renew it instead of calling it unauthorized.
 */
const signInsNeeded = new WeakMap<GalaxyConnection[], { instance: string; url: string }[]>();
export const signInNeeded = (connections: GalaxyConnection[]) =>
  signInsNeeded.get(connections) ?? [];

export function authenticatedGalaxies(authInfo: AuthInfo): GalaxyConnection[] {
  const connections = usableGalaxies(authInfo);
  const needed = z
    .array(galaxySource)
    .max(10)
    .safeParse(authInfo.extra?.signInNeeded ?? []);
  if (needed.success && needed.data.length) signInsNeeded.set(connections, needed.data);
  rememberSignIn(authInfo, connections);
  return connections;
}

/**
 * The sites in each identity's latest verified access token, so work that outlives the request
 * that started it uses the access the user has now, not the access they had then.
 */
const latestSignIns = new Map<
  string,
  { connections: GalaxyConnection[]; expiresAt: number; timer: ReturnType<typeof setTimeout> }
>();
const signInOf = new WeakMap<GalaxyConnection, string>();

function rememberSignIn(authInfo: AuthInfo, connections: GalaxyConnection[]): void {
  const subject = authInfo.extra?.subject;
  if (typeof subject !== "string" || authInfo.expiresAt === undefined) return;
  const key = `${authInfo.clientId}\n${subject}`;
  const previous = latestSignIns.get(key);
  // The broker hands out the current credentials on every check, whichever token is checked, so
  // the latest check wins; access lasts while any checked token does.
  const expiresAt = Math.max(authInfo.expiresAt * 1000, previous?.expiresAt ?? 0);
  clearTimeout(previous?.timer);
  // Credentials are not kept past their expiry for a user who has gone quiet.
  const timer = setTimeout(() => latestSignIns.delete(key), Math.max(0, expiresAt - Date.now()));
  timer.unref?.();
  latestSignIns.set(key, { connections, expiresAt, timer });
  for (const connection of connections) signInOf.set(connection, key);
}

/**
 * The connection to use now for work begun under `connection`: the same site in its identity's
 * latest unexpired access token. Undefined when the user has removed the site, or no token has
 * been verified since the last one expired; so removing access stops such work within a token's
 * lifetime. The operator's own Galaxy, which no sign-in grants, is returned as it is.
 */
export function currentConnection(connection: GalaxyConnection): GalaxyConnection | undefined {
  const key = signInOf.get(connection);
  if (key === undefined) return connection;
  const latest = latestSignIns.get(key);
  if (latest === undefined || latest.expiresAt <= Date.now()) return undefined;
  const instance = connectionSource(connection).instance;
  return latest.connections.find((value) => connectionSource(value).instance === instance);
}

function usableGalaxies(authInfo: AuthInfo): GalaxyConnection[] {
  const values = authInfo.extra?.galaxies;
  if (!Array.isArray(values) || !values.length || values.length > 10) return [];
  const parsed = z
    .array(
      z.object({
        instance: z.string().min(1).optional(),
        baseUrl: z.string().url(),
        apiKey: z.string().min(1),
        tokenType: z.literal("bearer").optional(),
        fetchImpl: z.custom<typeof fetch>((value) => typeof value === "function").optional(),
      }),
    )
    .safeParse(values);
  if (!parsed.success) return [];
  const connections = parsed.data.map((value) => ({
    baseUrl: value.baseUrl,
    apiKey: value.apiKey,
    ...(value.instance !== undefined && { instance: value.instance }),
    ...(value.tokenType !== undefined && { tokenType: value.tokenType }),
    ...(value.fetchImpl !== undefined && { fetchImpl: value.fetchImpl }),
  }));
  return new Set(connections.map((value) => connectionSource(value).instance)).size ===
    connections.length
    ? connections
    : [];
}

export async function withGalaxy(
  instance: string | undefined,
  connections: GalaxyConnection[],
  run: (connection: GalaxyConnection | undefined) => CallToolResult | Promise<CallToolResult>,
): Promise<CallToolResult> {
  const connection =
    instance === undefined
      ? connections.length === 1
        ? connections[0]
        : undefined
      : connections.find((value) => connectionSource(value).instance === instance);
  const needed = signInNeeded(connections);
  const expired =
    needed.find((value) => value.instance === instance) ??
    (!connection && !connections.length ? needed[0] : undefined);
  if (!connection && expired) {
    const others = needed.filter((value) => value !== expired).map((value) => value.instance);
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `The sign-in for ${expired.instance} (${expired.url}) has expired${others.length ? `, as have ${others.join(", ")}` : ""}. Tell the user, and offer get_connection_management_link so they can choose "Sign in again" there; the other sites keep working. No Galaxy request was sent.`,
        },
      ],
    };
  }
  if (
    (!connection && instance !== undefined) ||
    (instance === undefined && connections.length > 1)
  ) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `${instance === undefined ? "Choose an instance" : "That instance is not authorized"}. Use get_galaxy_connections, then pass instance explicitly. Authorized aliases: ${connections.map((value) => connectionSource(value).instance).join(", ") || "none"}. No Galaxy request was sent.`,
        },
      ],
    };
  }
  const result = await run(connection);
  if (!connection) return result;
  const galaxy = connectionSource(connection);
  if (!result.structuredContent)
    return {
      ...result,
      content: [
        ...result.content,
        { type: "text", text: `Galaxy source: ${galaxy.instance} (${galaxy.url})` },
      ],
    };
  const structuredContent = { ...result.structuredContent, galaxy };
  return {
    ...result,
    structuredContent,
    content: result.content.map((item, index) =>
      index === 0 && item.type === "text"
        ? { ...item, text: JSON.stringify(structuredContent) }
        : item,
    ),
  };
}

/**
 * The connection's fetch with this request's cancellation, a deadline per exchange, and no redirects.
 * A sign-in's access token goes to Galaxy as a bearer token where the API key header would have.
 */
export function requestFetch(
  connection: { fetchImpl?: typeof fetch; tokenType?: "bearer" | undefined },
  signal: AbortSignal,
): typeof fetch {
  const fetchImpl = connection.fetchImpl ?? fetch;
  return async (input, init) => {
    const requestSignal = AbortSignal.any([
      signal,
      ...(input instanceof Request ? [input.signal] : []),
      ...(init?.signal ? [init.signal] : []),
      // Each HTTP exchange has a deadline; a job may still be polled for longer.
      AbortSignal.timeout(60_000),
    ]);
    requestSignal.throwIfAborted();
    // Once the headers are in, garbage collection can cut Node's own link from the signal to the
    // body (nodejs/node#55428), and a reply that stops half way would hang. The pipe keeps it.
    const send = async (options?: RequestInit) => {
      const reply = await fetchImpl(input, {
        ...options,
        redirect: "error",
        signal: requestSignal,
      });
      return new Response(
        reply.body && reply.body.pipeThrough(new TransformStream(), { signal: requestSignal }),
        reply,
      );
    };
    if (connection.tokenType !== "bearer") return send(init);
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    const token = headers.get("x-api-key");
    headers.delete("x-api-key");
    if (token) headers.set("authorization", `Bearer ${token}`);
    return send({ ...init, headers });
  };
}

export function createRequestGalaxyContext(
  connection: {
    baseUrl: string;
    apiKey: string;
    tokenType?: "bearer" | undefined;
    fetchImpl?: typeof fetch;
  },
  signal: AbortSignal,
) {
  return createGalaxyContext({
    baseUrl: connection.baseUrl,
    apiKey: connection.apiKey,
    signal,
    fetchImpl: requestFetch(connection, signal),
  });
}
