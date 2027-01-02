import { setTimeout as sleep } from "node:timers/promises";
import { createGalaxyContext } from "@galaxyproject/galaxy-ops";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { z } from "zod";

export interface GalaxyConnection {
  instance?: string;
  baseUrl: string;
  /** The API key, or with tokenType bearer the access token of the user's sign-in to this site. */
  apiKey: string;
  tokenType?: "bearer" | undefined;
  fetchImpl?: typeof fetch;
}

/** The name a tool call gives as `server`. */
export const connectionName = (connection: GalaxyConnection) =>
  connection.instance ?? new URL(connection.baseUrl).host;

/** Sites of the authenticated connection whose sign-in has ended. */
export function signInNeeded(authInfo: AuthInfo): { instance: string; url: string }[] {
  const needed = z
    .array(z.object({ instance: z.string(), url: z.string().url() }))
    .max(10)
    .safeParse(authInfo.extra?.signInNeeded ?? []);
  return needed.success ? needed.data : [];
}

export function authenticatedGalaxies(authInfo: AuthInfo): GalaxyConnection[] {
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
  return new Set(connections.map((value) => connectionName(value))).size === connections.length
    ? connections
    : [];
}

/**
 * The connection's fetch with this request's cancellation, a deadline per exchange, and no redirects.
 * A sign-in's access token goes to Galaxy as a bearer token where the API key header would have.
 *
 * A 429 is a server's refusal to take the request, so even a submission can be sent again. All
 * requests of one tool call together wait 20 seconds at most, so that it answers before the AI
 * client gives it up: a run that Galaxy has accepted must be reported, or it is submitted again.
 */
function requestFetch(
  connection: { fetchImpl?: typeof fetch; tokenType?: "bearer" | undefined },
  signal: AbortSignal,
): typeof fetch {
  const fetchImpl = connection.fetchImpl ?? fetch;
  let waitLeft = 20_000;
  return async (input, init) => {
    const requestSignal = AbortSignal.any([
      signal,
      ...(input instanceof Request ? [input.signal] : []),
      ...(init?.signal ? [init.signal] : []),
      // Each HTTP exchange, with its waits, has a deadline; a job may still be polled for longer.
      AbortSignal.timeout(60_000),
    ]);
    requestSignal.throwIfAborted();
    // Once the headers are in, garbage collection can cut Node's own link from the signal to the
    // body (nodejs/node#55428), and a reply that stops half way would hang. The pipe keeps it.
    const send = async (options?: RequestInit) => {
      const ask = () =>
        fetchImpl(input instanceof Request ? input.clone() : input, {
          ...options,
          redirect: "error",
          signal: requestSignal,
        });
      let reply = await ask();
      for (let wait = 1000; reply.status === 429; wait *= 2) {
        const asked = Number(reply.headers.get("retry-after")) * 1000;
        // Spread out, so that the calls refused together do not come back together.
        const pause = (asked || wait) * (1 + Math.random() / 2);
        if (pause > waitLeft) break;
        waitLeft -= pause;
        await reply.body?.cancel();
        await sleep(pause, undefined, { signal: requestSignal });
        reply = await ask();
      }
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
