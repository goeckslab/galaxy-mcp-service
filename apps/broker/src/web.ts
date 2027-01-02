// URL and HTTP helpers shared by the broker and its sign-in client.
import { BrokerError } from "./faults.js";

export const isLoopback = (host: string) => ["localhost", "127.0.0.1", "[::1]"].includes(host);

/**
 * An HTTPS URL without credentials or a fragment; plain HTTP only for loopback in development.
 * Provider endpoints may carry a query; the broker's own URLs may not.
 */
export function secureUrl(value: string, allowLoopback: boolean, { query = false } = {}) {
  const url = new URL(value);
  if (
    (url.protocol !== "https:" &&
      !(allowLoopback && isLoopback(url.hostname) && url.protocol === "http:")) ||
    url.username ||
    url.password ||
    (url.search && !query) ||
    url.hash
  ) {
    throw new BrokerError(
      query
        ? "A provider endpoint is not HTTPS, or has credentials or a fragment."
        : "A configured URL is not HTTPS, or has credentials, a query or a fragment.",
    );
  }
  return url;
}

/** HTTP Basic credentials for an OAuth client, form-encoded first as RFC 6749 §2.3.1 asks. */
export function basicAuthorization(id: string, secret: string) {
  const encode = (value: string) =>
    new URLSearchParams({ value }).toString().slice("value=".length);
  return `Basic ${Buffer.from(`${encode(id)}:${encode(secret)}`).toString("base64")}`;
}

const REPLY_MS = 10000;
/**
 * Asks another server, which has ten seconds to answer in full. Once the headers are in, garbage
 * collection can cut Node's own link from the signal to the body (nodejs/node#55428), and a reply
 * that stops half way would hang for minutes. The pipe keeps it.
 */
export async function ask(url: string, init: RequestInit, fetchImpl = fetch) {
  const signal = AbortSignal.timeout(REPLY_MS);
  const reply = await fetchImpl(url, { ...init, redirect: "error", signal });
  return new Response(
    reply.body && reply.body.pipeThrough(new TransformStream(), { signal }),
    reply,
  );
}
