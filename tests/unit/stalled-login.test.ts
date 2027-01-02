import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as pause } from "node:timers/promises";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

import { expect, it } from "vitest";

import { ask } from "../../apps/broker/src/web.js";

it("gives another server ten seconds, also when its reply stops half way", async () => {
  const provider = createServer((_req, res) => {
    res.writeHead(200, { "content-length": 100 });
    res.write("half");
  }).listen(0, "127.0.0.1");
  await once(provider, "listening");
  setFlagsFromString("--expose-gc");
  const collectGarbage = runInNewContext("gc") as () => void;
  try {
    const url = `http://127.0.0.1:${(provider.address() as AddressInfo).port}/`;
    const ended = ask(url, {})
      .then((reply) => reply.text())
      .then(
        () => "answered",
        () => "ended",
      );
    for (let round = 0; round < 5; round++) {
      await pause(50);
      collectGarbage();
    }
    expect(await Promise.race([ended, pause(12_000, "still waiting")])).toBe("ended");
  } finally {
    provider.closeAllConnections();
    provider.close();
  }
}, 15_000);
