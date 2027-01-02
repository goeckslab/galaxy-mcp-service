import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { expect, it } from "vitest";

import { startTestService } from "../helpers/service.js";
import { config, keys, resource, useBroker } from "./harness.js";

useBroker();

// The daily check (deploy/server/user-check.py) reads the pages by their words, so a
// changed word has to fail here, not as an alert the morning after a release.
it("shows the daily user check the broker's pages it expects", async () => {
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

// Here and not with the service's own tests: those also run in the image build, which has no Python.
const check = `
import importlib.util, sys
from types import SimpleNamespace
spec = importlib.util.spec_from_file_location("user_check", "deploy/server/user-check.py")
user_check = importlib.util.module_from_spec(spec)
spec.loader.exec_module(user_check)
user_check.check_pages(SimpleNamespace(resource=sys.argv[1], browser=user_check.Browser()))
`;

it("shows the daily user check the public pages it expects", async () => {
  const service = await startTestService();
  try {
    await promisify(execFile)("python3", ["-B", "-c", check, `${service.baseUrl}/mcp`]);
  } finally {
    await service.stop();
  }
});
