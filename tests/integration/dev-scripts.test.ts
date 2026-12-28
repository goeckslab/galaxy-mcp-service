import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it.each([
  ["service", { GALAXY_URL: "http://127.0.0.1:1" }, "must be set together"],
  ["broker", { BROKER_ISSUER: "" }, "Required broker configuration is missing"],
])(
  "starts the %s with its dev script",
  async (app, settings, answer) => {
    // Settings the app refuses, so that it says so instead of listening; they win over a local .env.
    const child = spawn("pnpm", ["run", "dev"], {
      cwd: fileURLToPath(new URL(`../../apps/${app}`, import.meta.url)),
      env: { ...process.env, GALAXY_API_KEY: "", ...settings },
      detached: true,
    });
    let output = "";
    const answered = new Promise<void>((resolve) => {
      for (const stream of [child.stdout, child.stderr])
        stream.on("data", (chunk: Buffer) => {
          output += chunk.toString();
          if (output.includes(answer)) resolve();
        });
    });
    const exited = once(child, "exit");
    await Promise.race([answered, exited]);
    expect(output).toContain(answer);
    process.kill(-child.pid!, "SIGKILL");
    await exited;
  },
  30_000,
);
