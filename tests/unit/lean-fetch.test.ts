import { once } from "node:events";
import { createServer, type RequestListener } from "node:http";
import { createServer as createTcpServer, type AddressInfo } from "node:net";
import { text } from "node:stream/consumers";
import { gzipSync } from "node:zlib";

import { expect, it } from "vitest";

import { leanFetch } from "../../apps/service/src/lean-fetch.js";

const signal = new AbortController().signal;

async function withServer(answer: RequestListener, use: (url: string) => Promise<void>) {
  const server = createServer(answer).listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    await use(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

const send = (url: string, init: RequestInit = {}) =>
  leanFetch(url, { ...init, redirect: "error", signal });

it("answers as fetch does, for every kind of reply", async () => {
  const large = JSON.stringify(Array.from({ length: 50_000 }, (_, i) => `row ${i * 7919}`));
  const replies: Record<string, [number, string | string[], string, boolean]> = {
    "/plain": [200, "a", "héllo", false],
    "/packed": [200, ["a", "b"], "héllo", true],
    "/large": [200, "a", large, true],
    "/refused": [404, "a", '{"err_msg":"no"}', true],
    "/empty": [200, "a", "", false],
    "/nothing": [204, "a", "", false],
    "/unmoved": [300, "a", "choose", false],
  };
  await withServer(
    (req, res) => {
      const [status, vary, body, packed] = replies[req.url!]!;
      res.setHeader("vary", vary);
      if (packed) res.setHeader("content-encoding", "gzip");
      res.statusCode = status;
      res.end(packed ? gzipSync(body) : body);
    },
    async (url) => {
      for (const path of Object.keys(replies)) {
        const [ours, theirs] = await Promise.all([
          send(url + path.slice(1)),
          fetch(url + path.slice(1)),
        ]);
        expect([ours.status, ours.statusText, ours.headers.get("vary")]).toEqual([
          theirs.status,
          theirs.statusText,
          theirs.headers.get("vary"),
        ]);
        expect(await ours.text()).toBe(await theirs.text());
      }
    },
  );
});

it("reads a compressed reply whose end is missing, as fetch does", async () => {
  for (const size of [10, 200_000]) {
    const body = Array.from({ length: size }, (_, i) => `row ${i * 7919}`).join();
    await withServer(
      (_req, res) =>
        res.writeHead(200, { "content-encoding": "gzip" }).end(gzipSync(body).subarray(0, -8)),
      async (url) => expect(await (await send(url)).text()).toBe(body),
    );
  }
});

it("reads on after a start that unpacks to nothing", async () => {
  const empty = gzipSync("").subarray(0, 10); // The header alone.
  const nothing = Buffer.from([0, 0, 0, 0xff, 0xff]); // A stored block of no bytes.
  const packed = Buffer.concat([empty, ...Array(9_000).fill(nothing), gzipSync("hi").subarray(10)]);
  await withServer(
    (_req, res) => res.writeHead(200, { "content-encoding": "gzip" }).end(packed),
    async (url) => expect(await (await send(url)).text()).toBe("hi"),
  );
});

it("offers only HTTP/1.1, where a request is never sent again", async () => {
  const offered = new Promise<Buffer>((resolve) => {
    const server = createTcpServer((socket) =>
      socket.once("data", (hello) => {
        resolve(hello);
        socket.destroy();
        server.close();
      }),
    ).listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      send(`https://127.0.0.1:${port}/`).catch(() => undefined);
    });
  });
  const hello = (await offered).toString("latin1");
  expect(hello).toContain("http/1.1");
  expect(hello).not.toContain("\u0002h2");
});

it("unpacks only the start of a large reply for a reader that stops there", async () => {
  const rows = JSON.stringify(Array.from({ length: 100_000 }, (_, i) => `row ${i * 7919}`));
  await withServer(
    (_req, res) => res.writeHead(200, { "content-encoding": "gzip" }).end(gzipSync(rows)),
    async (url) => {
      const reader = (await send(url)).body!.getReader();
      const { value } = await reader.read();
      await reader.cancel();
      expect(value!.length).toBeLessThan(rows.length / 4);
      expect(rows.startsWith(new TextDecoder().decode(value))).toBe(true);
    },
  );
});

it("sends the method, the headers and the body it is given", async () => {
  await withServer(
    async (req, res) => {
      const { method, headers } = req;
      res.end(JSON.stringify([method, headers["content-type"], headers.accept, await text(req)]));
    },
    async (url) => {
      const form = { method: "POST", body: new URLSearchParams({ token: "a b" }) };
      expect(await (await send(url, form)).json()).toEqual([
        "POST",
        "application/x-www-form-urlencoded;charset=UTF-8",
        "*/*",
        "token=a+b",
      ]);
    },
  );
});

it("fails as fetch does: on a redirect, a refused connection and a broken reply", async () => {
  await withServer(
    (req, res) => {
      if (req.url === "/moved") res.writeHead(302, { location: "/elsewhere" }).end();
      else if (req.url === "/torn")
        res.writeHead(200, { "content-length": 9 }).write("half", () => res.destroy());
      else res.writeHead(200, { "content-encoding": "gzip" }).end("not gzip");
    },
    async (url) => {
      for (const path of ["moved", "torn", "garbled"])
        await expect(send(url + path)).rejects.toThrow(new TypeError("fetch failed"));
    },
  );
  await expect(send("http://127.0.0.1:1/")).rejects.toThrow(new TypeError("fetch failed"));
});
