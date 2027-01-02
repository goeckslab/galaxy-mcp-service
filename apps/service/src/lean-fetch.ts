import { promisify } from "node:util";
import { constants, gunzip, gunzipSync } from "node:zlib";
import { request } from "undici";

const gunzipApart = promisify(gunzip);

/** A reply up to this many compressed bytes is unpacked at once. */
const UNPACK_AT_ONCE = 32_768;
/** How much of a larger one is unpacked first: a reader that needs only its start stops there. */
const UNPACK_FIRST = 8192;

function unpackAsRead(packed: Uint8Array<ArrayBuffer>): ReadableStream<Uint8Array<ArrayBuffer>> {
  let given = 0;
  return new ReadableStream(
    {
      async pull(reader) {
        if (given === 0) {
          const start = gunzipSync(packed.subarray(0, UNPACK_FIRST), {
            finishFlush: constants.Z_SYNC_FLUSH,
          });
          given = start.length;
          return reader.enqueue(start);
        }
        // On another thread: unpacking a large reply would hold up every other call.
        const whole = await gunzipApart(packed, { chunkSize: 1_048_576 });
        reader.enqueue(whole.subarray(given));
        reader.close();
      },
    },
    { highWaterMark: 0 },
  );
}

/** Statuses whose Response may not have a body. */
const WITHOUT_BODY = new Set([204, 205, 304]);

/**
 * `fetch` with `redirect: "error"`, which hands back a reply once all of it is here.
 *
 * Node's own moves every body through web streams and a decompression stream, which costs several
 * times more than the exchange itself. Its failures are kept: "fetch failed" with the cause, or the
 * signal's reason.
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
    });
    const { statusCode: status, statusText } = reply;
    const packed = new Uint8Array(await reply.body.arrayBuffer());
    if (reply.headers.location && status >= 300 && status < 400)
      throw new Error("unexpected redirect");
    // A header sent more than once comes as a list.
    const headers = Object.entries(reply.headers).flatMap(([name, value]) =>
      [value ?? []].flat().map((one): [string, string] => [name, one]),
    );
    if (!packed.length || WITHOUT_BODY.has(status))
      return new Response(null, { status, statusText, headers });
    const unpack = packed.length > UNPACK_AT_ONCE ? unpackAsRead : gunzipSync;
    const whole = reply.headers["content-encoding"] === "gzip" ? unpack(packed) : packed;
    return new Response(whole, { status, statusText, headers });
  } catch (error) {
    signal.throwIfAborted();
    throw new TypeError("fetch failed", { cause: error });
  }
}
