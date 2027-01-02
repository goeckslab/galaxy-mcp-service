import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { it } from "vitest";

import { startTestService } from "../helpers/service.js";

// The daily check (deploy/server/user-check.py) reads the pages by their words, so a changed word
// has to fail here, not as an alert the morning after a release.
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
