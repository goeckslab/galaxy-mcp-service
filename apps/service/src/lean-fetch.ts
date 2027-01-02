import { promisify } from "node:util";
import { constants, gunzip, gunzipSync } from "node:zlib";
import { Agent, request } from "undici";

/**
 * HTTP/1.1, as Node's fetch: over HTTP/2 undici sends a request again when the server turns it away.
 * An AI's calls come seconds apart, so a connection is kept longer than undici's 4 s, though less
 * than the 60 to 75 s after which web servers close it: most calls then need no new TLS handshake.
 */
const dispatcher = new Agent({ allowH2: false, keepAliveTimeout: 50_000 });

const gunzipApart = promisify(gunzip);

/** As Node's fetch does, takes what is there of a reply whose compressed end is missing. */
const finishFlush = constants.Z_SYNC_FLUSH;

/** A reply up to this many compressed bytes is unpacked at once. */
const UNPACK_AT_ONCE = 32_768;
/** How much of a larger one is unpacked first: a reader that needs only its start stops there. */
const UNPACK_FIRST = 8192;

function unpackAsRead(packed: Uint8Array<ArrayBuffer>): ReadableStream<Uint8Array<ArrayBuffer>> {
  let given: number | undefined;
  return new ReadableStream(
    {
      async pull(reader) {
        if (given === undefined) {
          const start = gunzipSync(packed.subarray(0, UNPACK_FIRST), { finishFlush });
          given = start.length;
          return reader.enqueue(start);
        }
        // On another thread: unpacking a large reply would hold up every other call.
        const whole = await gunzipApart(packed, { finishFlush, chunkSize: 1_048_576 });
        reader.enqueue(whole.subarray(given));
        reader.close();
      },
    },
    { highWaterMark: 0 },
  );
}

/** Statuses whose Response may not have a body. */
const WITHOUT_BODY = new Set([204, 205, 304]);
/** Statuses fetch takes for a redirect. */
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/**
 * `fetch` with `redirect: "error"`, which hands back a reply once all of it is here.
 *
 * Node's own moves every body through web streams and a decompression stream, which costs several
 * times more than the exchange itself. A failure, also of the body, is "fetch failed" with the cause,
 * or the signal's reason.
 */
export async function leanFetch(
  input: string | URL | Request,
  init: RequestInit & { redirect: "error"; signal: AbortSignal },
): Promise<Response> {
  const message = input instanceof Request ? input : new Request(input, init);
  const { signal } = init;
  const body = message.body && new Uint8Array(await message.arrayBuffer());
  try {
    const reply = await request(message.url, {
      method: message.method,
      headers: {
        accept: "*/*",
        "user-agent": "node",
        ...Object.fromEntries(message.headers),
        "accept-encoding": "gzip",
      },
      body,
      signal,
      dispatcher,
    });
    const { statusCode: status, statusText } = reply;
    const packed = new Uint8Array(await reply.body.arrayBuffer());
    if (REDIRECTS.has(status)) throw new Error("unexpected redirect");
    // A header sent more than once comes as a list.
    const headers = Object.entries(reply.headers).flatMap(([name, value]) =>
      [value ?? []].flat().map((one): [string, string] => [name, one]),
    );
    if (!packed.length || WITHOUT_BODY.has(status))
      return new Response(null, { status, statusText, headers });
    if (!/^(x-)?gzip$/i.test(String(reply.headers["content-encoding"])))
      return new Response(packed, { status, statusText, headers });
    const whole =
      packed.length > UNPACK_AT_ONCE ? unpackAsRead(packed) : gunzipSync(packed, { finishFlush });
    return new Response(whole, { status, statusText, headers });
  } catch (error) {
    signal.throwIfAborted();
    throw new TypeError("fetch failed", { cause: error });
  }
}
