// Starts one disposable PostgreSQL for all broker test files, unless BROKER_TEST_DATABASE_URL
// names a dedicated loopback database. The tests reset data in it: never point it at production.

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { promisify } from "node:util";

import type { TestProject } from "vitest/node";

declare module "vitest" {
  export interface ProvidedContext {
    brokerDatabaseUrl: string;
  }
}

const exec = promisify(execFile);

export default async function setup(project: TestProject) {
  let databaseUrl = process.env.BROKER_TEST_DATABASE_URL || "";
  let container: string | undefined;
  if (!databaseUrl) {
    container = `galaxy-broker-test-${randomBytes(6).toString("hex")}`;
    await exec("docker", [
      "run",
      "--detach",
      "--rm",
      "--name",
      container,
      "--publish",
      "127.0.0.1::5432",
      "--env",
      "POSTGRES_PASSWORD=fixture-only-password",
      "--env",
      "POSTGRES_DB=galaxy_broker_test",
      "postgres:17-alpine",
    ]);
    try {
      const port = (await exec("docker", ["port", container, "5432/tcp"])).stdout
        .trim()
        .split(":")
        .at(-1);
      databaseUrl = `postgres://postgres:fixture-only-password@127.0.0.1:${port}/galaxy_broker_test`;
      for (let attempt = 0; ; attempt++) {
        try {
          await exec("docker", [
            "exec",
            container,
            "pg_isready",
            "-h",
            "127.0.0.1",
            "-U",
            "postgres",
          ]);
          break;
        } catch {
          if (attempt === 49) throw new Error("Disposable PostgreSQL did not start.");
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      }
    } catch (error) {
      // --rm removes it once stopped.
      await exec("docker", ["stop", container]);
      throw error;
    }
  }
  const target = new URL(databaseUrl);
  if (
    !["127.0.0.1", "localhost", "[::1]"].includes(target.hostname) ||
    target.pathname !== "/galaxy_broker_test"
  ) {
    throw new Error("Broker tests require a dedicated loopback galaxy_broker_test database.");
  }
  project.provide("brokerDatabaseUrl", databaseUrl);
  return async () => {
    if (container) await exec("docker", ["stop", container]);
  };
}
