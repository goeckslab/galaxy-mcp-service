import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";

import { expect, it } from "vitest";

import { config, keys, resource, useBroker } from "./harness.js";

useBroker();

// The daily check (deploy/server/user-check.py) reads the broker's pages by their words, so a
// changed word has to fail here, not as an alert the morning after a release.
it("shows the daily user check the pages it expects", async () => {
  const script = fileURLToPath(new URL("./user_check_pages.py", import.meta.url));
  const run = spawn("python3", ["-B", script], { stdio: ["pipe", "ignore", "pipe"] });
  let errors = "";
  run.stderr.on("data", (chunk: Buffer) => (errors += chunk.toString()));
  run.stdin.end(
    JSON.stringify({
      issuer: config.issuer,
      resource,
      key: keys.us,
      resource_client: `${config.resourceClientId}:${config.resourceClientSecret}`,
    }),
  );
  const [code] = (await once(run, "close")) as [number];
  expect(code, errors).toBe(0);
});
