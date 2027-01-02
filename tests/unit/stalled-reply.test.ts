import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as pause } from "node:timers/promises";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

import { expect, it } from "vitest";

import { requestFetch } from "../../apps/service/src/galaxy-connection.js";

it("still ends a reply that stopped half way after garbage collection", async () => {
  const galaxy = createServer((_req, res) => {
    res.writeHead(200, { "content-length": 100 });
    res.write("half");
  }).listen(0, "127.0.0.1");
  await once(galaxy, "listening");
  const url = `http://127.0.0.1:${(galaxy.address() as AddressInfo).port}/`;
  setFlagsFromString("--expose-gc");
  const collectGarbage = runInNewContext("gc") as () => void;
  const caller = new AbortController();
  try {
    // Only the text is kept, as in a tool: nothing else refers to the request or its reply.
    const text = requestFetch({}, caller.signal)(new Request(url)).then((reply) => reply.text());
    const ended = text.then(
      () => "answered",
      () => "ended",
    );
    for (let round = 0; round < 5; round++) {
      await pause(50);
      collectGarbage();
    }
    caller.abort();
    expect(await Promise.race([ended, pause(2000, "still waiting")])).toBe("ended");
  } finally {
    galaxy.closeAllConnections();
    galaxy.close();
  }
});
