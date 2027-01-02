import { setTimeout as sleep } from "node:timers/promises";
import { createGalaxyContext } from "@galaxyproject/galaxy-ops";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { z } from "zod";

import { leanFetch } from "./lean-fetch.js";

export interface GalaxyConnection {
  instance?: string;
  baseUrl: string;
  /** The API key, or with tokenType bearer the access token of the user's sign-in to this site. */
  apiKey: string;
  tokenType?: "bearer" | undefined;
  fetchImpl?: typeof fetch;
}

const signInNeededSchema = z
  .array(z.object({ instance: z.string(), url: z.string().url() }))
  .max(10);

const galaxiesSchema = z.array(
  z.object({
    instance: z.string().min(1).optional(),
    baseUrl: z.string().url(),
    apiKey: z.string().min(1),
    tokenType: z.literal("bearer").optional(),
    fetchImpl: z.custom<typeof fetch>((value) => typeof value === "function").optional(),
  }),
);

/** The name a tool call gives as `server`. */
export const connectionName = (connection: GalaxyConnection) =>
  connection.instance ?? new URL(connection.baseUrl).host;

/** Sites of the authenticated connection whose sign-in has ended. */
export function signInNeeded(authInfo: AuthInfo): { instance: string; url: string }[] {
  const needed = signInNeededSchema.safeParse(authInfo.extra?.signInNeeded ?? []);
  return needed.success ? needed.data : [];
}

export function authenticatedGalaxies(authInfo: AuthInfo): GalaxyConnection[] {
  const values = authInfo.extra?.galaxies;
  if (!Array.isArray(values) || !values.length || values.length > 10) return [];
  const parsed = galaxiesSchema.safeParse(values);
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
 * A 429 is a server's refusal to take the request, so even a submission can be sent again. A
 * request refused for 20 seconds is given up, well before an AI client gives up the tool call.
 */
function requestFetch(
  connection: { fetchImpl?: typeof fetch; tokenType?: "bearer" | undefined },
  signal: AbortSignal,
): typeof fetch {
  const { fetchImpl = leanFetch, tokenType } = connection;
  return async (input, init) => {
    const request = input instanceof Request && !init ? input : new Request(input, init);
    const requestSignal = AbortSignal.any([
      signal,
      request.signal,
      // Each HTTP exchange has a deadline; a job may still be polled for longer.
      AbortSignal.timeout(60_000),
    ]);
    requestSignal.throwIfAborted();
    const token = request.headers.get("x-api-key");
    if (tokenType === "bearer" && token) {
      request.headers.delete("x-api-key");
      request.headers.set("authorization", `Bearer ${token}`);
    }
    const ask = () => {
      // A body can be read once, and a refused request is sent again.
      const message = request.body ? request.clone() : request;
      return fetchImpl(message, { redirect: "error", signal: requestSignal });
    };
    const giveUpAt = Date.now() + 20_000;
    let reply = await ask();
    for (let wait = 1000; reply.status === 429; wait *= 2) {
      const asked = Number(reply.headers.get("retry-after")) * 1000;
      // Spread out, so that the calls refused together do not come back together.
      const pause = (asked || wait) * (1 + Math.random() / 2);
      if (Date.now() + pause > giveUpAt) break;
      await sleep(pause, undefined, { signal: requestSignal });
      reply = await ask();
    }
    return reply;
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
